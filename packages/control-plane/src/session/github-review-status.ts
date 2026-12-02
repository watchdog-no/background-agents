/**
 * The terminal commit status of a GitHub bot review.
 *
 * The github-bot writes the review's `pending` status on the pull request's head before it sends
 * the review prompt, and attaches a `github_review` callback context naming that commit. When the
 * prompt ends, the control plane replaces the status with the main GitHub App's token: `success`
 * when the turn completed (whatever the review's verdict), `failure` when it did not (the sandbox
 * was lost, the turn timed out or was cancelled, the prompt failed before it started).
 *
 * GitHub statuses have no compare-and-swap, so a writer leaves a newer review's status alone: it
 * writes over a status that links to another session only while it is still its pull request's
 * current review. Writing is best-effort: a failure is logged and never retried, so an
 * installation without the Commit statuses permission costs one refused request per review.
 */

import { resolveAppName } from "@open-inspect/shared/app-name";
import { encodeRepositoryPathSegments } from "@open-inspect/shared/types/repositories";
import {
  GITHUB_REVIEW_STATUS_CONTEXT,
  githubReviewStatusTargetUrl,
  isGitHubReviewStatusOf,
  type GitHubReviewCallbackContext,
} from "@open-inspect/shared/types/session-api";
import { z } from "zod";
import {
  fetchWithTimeout,
  getCachedInstallationToken,
  getGitHubAppConfig,
} from "../auth/github-app";
import { GitHubPrReviewStore } from "../db/github-pr-review-store";
import { SessionIndexStore } from "../db/session-index";
import { SessionRepositoryStore } from "../db/session-repositories";
import type { Logger } from "../logger";
import type { SqlDatabase } from "../db/sql-database";
import { repositoryCredentialScope } from "../source-control/credential-scope";
import type { Env } from "../types";

/** The only permission reading and writing a commit status needs. */
export const REVIEW_STATUS_TOKEN_PERMISSIONS = { statuses: "write" } as const;

export const REVIEW_COMPLETED_DESCRIPTION = "Review completed";
export const REVIEW_DID_NOT_FINISH_PREFIX = "Review did not finish";

/** GitHub rejects a status description longer than this. */
const STATUS_DESCRIPTION_MAX_CHARS = 140;

/** Statuses of one commit read per page when looking for the review's latest: newest first. */
const STATUS_READ_PAGE_SIZE = 100;

/**
 * Pages read before giving up on finding the review's status: GitHub caps a commit at 1000
 * statuses, so this reaches every one of them.
 */
const STATUS_READ_MAX_PAGES = 10;

const commitStatusesSchema = z.array(
  z.object({
    context: z.string(),
    state: z.string(),
    target_url: z.string().nullable(),
  })
);

export type GitHubReviewStatusEnv = Pick<
  Env,
  | "REPOS_CACHE"
  | "APP_NAME"
  | "WEB_APP_URL"
  | "GITHUB_APP_ID"
  | "GITHUB_APP_PRIVATE_KEY"
  | "GITHUB_APP_INSTALLATION_ID"
>;

function githubHeaders(token: string, userAgent: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": userAgent,
  };
}

function sameRepository(
  a: { repoOwner: string; repoName: string },
  b: { repoOwner: string; repoName: string }
): boolean {
  return (
    a.repoOwner.toLowerCase() === b.repoOwner.toLowerCase() &&
    a.repoName.toLowerCase() === b.repoName.toLowerCase()
  );
}

/**
 * Whether the github-bot may attach `context` to a prompt of `sessionId`: the session is one the
 * bot created to submit a review, and the context names one of its repositories. The status token
 * is scoped to `context.repositoryId`, so a known member id must match it.
 */
export async function isGitHubReviewCallbackTarget(
  db: SqlDatabase,
  sessionId: string,
  context: GitHubReviewCallbackContext
): Promise<boolean> {
  const sessions = new SessionIndexStore(db);
  const session = await sessions.get(sessionId);
  if (session?.spawnSource !== "github-bot" || !(await sessions.isGitHubReview(sessionId))) {
    return false;
  }
  const members = await new SessionRepositoryStore(db).listRepositoryIds(sessionId);
  const repositories = members.length
    ? members
    : session.repoOwner && session.repoName
      ? [{ repoOwner: session.repoOwner, repoName: session.repoName, repoId: null }]
      : [];
  return repositories.some(
    (repository) =>
      sameRepository(repository, context) &&
      (repository.repoId === null || repository.repoId === context.repositoryId)
  );
}

export function reviewStatusDescription(success: boolean, error: string | undefined): string {
  const description = success
    ? REVIEW_COMPLETED_DESCRIPTION
    : error
      ? `${REVIEW_DID_NOT_FINISH_PREFIX}: ${error}`
      : REVIEW_DID_NOT_FINISH_PREFIX;
  return description.length > STATUS_DESCRIPTION_MAX_CHARS
    ? `${description.slice(0, STATUS_DESCRIPTION_MAX_CHARS - 1)}…`
    : description;
}

export type ReviewStatusOutcome =
  | "written"
  | "no_github_app"
  | "no_review_status"
  | "owned_by_newer_review"
  | "read_failed"
  | "write_failed";

/** Replace the review's `pending` status once its prompt has ended. Never throws. */
export async function completeGitHubReviewStatus(
  env: GitHubReviewStatusEnv,
  db: SqlDatabase,
  log: Logger,
  params: {
    sessionId: string;
    messageId: string;
    context: GitHubReviewCallbackContext;
    success: boolean;
    error?: string;
  }
): Promise<ReviewStatusOutcome> {
  const { sessionId, messageId, context, success } = params;
  const fields = {
    session_id: sessionId,
    message_id: messageId,
    repository_id: context.repositoryId,
    head_sha: context.headSha,
    success,
  };
  let outcome: ReviewStatusOutcome;
  try {
    outcome = await writeReviewStatus(env, db, params);
  } catch (error) {
    log.warn("github_review_status.complete", {
      ...fields,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return "write_failed";
  }
  const logFields = { ...fields, outcome };
  if (outcome === "read_failed" || outcome === "write_failed") {
    log.warn("github_review_status.complete", logFields);
  } else {
    log.info("github_review_status.complete", logFields);
  }
  return outcome;
}

async function writeReviewStatus(
  env: GitHubReviewStatusEnv,
  db: SqlDatabase,
  params: {
    sessionId: string;
    context: GitHubReviewCallbackContext;
    success: boolean;
    error?: string;
  }
): Promise<ReviewStatusOutcome> {
  const { sessionId, context } = params;
  const appConfig = getGitHubAppConfig(env);
  if (!appConfig) return "no_github_app";

  const userAgent = resolveAppName(env);
  const token = await getCachedInstallationToken(
    appConfig,
    { cacheStore: env.REPOS_CACHE, userAgent },
    {
      scope: repositoryCredentialScope([context.repositoryId]),
      permissions: REVIEW_STATUS_TOKEN_PERMISSIONS,
    }
  );
  const repositoryPath = encodeRepositoryPathSegments(context);
  const commitPath = `https://api.github.com/repos/${repositoryPath}/commits/${context.headSha}`;

  const latest = await readLatestReviewStatus(token, userAgent, commitPath);
  if (latest === undefined) return "read_failed";
  // The bot attaches the context only after writing `pending`; with none in sight there is
  // nothing of this review's to replace.
  if (latest === null) return "no_review_status";
  if (
    !isGitHubReviewStatusOf(latest.target_url, sessionId) &&
    (await new GitHubPrReviewStore(db).isSuperseded(sessionId))
  ) {
    return "owned_by_newer_review";
  }

  const targetUrl = env.WEB_APP_URL
    ? githubReviewStatusTargetUrl(env.WEB_APP_URL, sessionId)
    : undefined;
  const writeResponse = await fetchWithTimeout(
    `https://api.github.com/repos/${repositoryPath}/statuses/${context.headSha}`,
    {
      method: "POST",
      headers: { ...githubHeaders(token, userAgent), "Content-Type": "application/json" },
      body: JSON.stringify({
        state: params.success ? "success" : "failure",
        context: GITHUB_REVIEW_STATUS_CONTEXT,
        description: reviewStatusDescription(params.success, params.error),
        ...(targetUrl ? { target_url: targetUrl } : {}),
      }),
    }
  );
  await writeResponse.body?.cancel();
  return writeResponse.ok ? "written" : "write_failed";
}

/**
 * The newest status the review context has on a commit: null when it has none, undefined when a
 * page could not be read. Other contexts' statuses written since the review's `pending` push it
 * down the newest-first listing, so later pages are read until it is found.
 */
async function readLatestReviewStatus(
  token: string,
  userAgent: string,
  commitPath: string
): Promise<z.infer<typeof commitStatusesSchema>[number] | null | undefined> {
  for (let page = 1; page <= STATUS_READ_MAX_PAGES; page++) {
    const response = await fetchWithTimeout(
      `${commitPath}/statuses?per_page=${STATUS_READ_PAGE_SIZE}&page=${page}`,
      { headers: githubHeaders(token, userAgent) }
    );
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const statuses = commitStatusesSchema.safeParse(await response.json());
    if (!statuses.success) return undefined;
    const latest = statuses.data.find((status) => status.context === GITHUB_REVIEW_STATUS_CONTEXT);
    if (latest) return latest;
    if (statuses.data.length < STATUS_READ_PAGE_SIZE) return null;
  }
  return null;
}
