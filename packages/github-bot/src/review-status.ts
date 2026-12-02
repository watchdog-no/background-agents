/**
 * The `open-inspect/review` commit status of a review request or auto-review.
 *
 * The bot writes it `pending` on the pull request's head once the review's session exists, and
 * hands the control plane a `github_review` callback context naming that commit with the review
 * prompt. The control plane replaces the status when the prompt ends: `success` when the turn
 * completed, `failure` when it did not. A prompt that is never delivered has no completion, so the
 * bot closes out its own status then.
 *
 * Both are best-effort: an App without the Commit statuses permission gets one refused write per
 * review, and the review runs without a status.
 */

import {
  GITHUB_REVIEW_STATUS_CONTEXT,
  githubReviewCallbackContextSchema,
  githubReviewStatusTargetUrl,
  isGitHubReviewStatusOf,
  type GitHubReviewCallbackContext,
} from "@open-inspect/shared/types/session-api";
import { postCommitStatus, readLatestCommitStatus } from "./github-auth";
import type { Logger } from "./logger";
import type { Env } from "./types";

export const REVIEW_PENDING_DESCRIPTION = "Review in progress";
export const REVIEW_NOT_STARTED_DESCRIPTION = "Review did not start";

interface ReviewStatusTarget {
  ghToken: string;
  userAgent: string;
  repositoryId: number;
  repoOwner: string;
  repoName: string;
  /** The owner and name, encoded as API path segments. */
  repositoryPath: string;
  headSha: string;
  sessionId: string;
}

/**
 * Write the review's `pending` status. Returns the callback context for its prompt, or undefined
 * when no status was written, so the control plane has none to replace.
 */
export async function startReviewStatus(
  env: Pick<Env, "WEB_APP_URL">,
  log: Logger,
  target: ReviewStatusTarget,
  meta: Record<string, unknown>
): Promise<GitHubReviewCallbackContext | undefined> {
  if (!env.WEB_APP_URL) {
    log.debug("review_status.skipped", { ...meta, skip_reason: "no_web_app_url" });
    return undefined;
  }
  // The control plane refuses a prompt whose context does not parse, so check it before writing.
  const context = githubReviewCallbackContextSchema.safeParse({
    source: "github_review",
    repositoryId: target.repositoryId,
    repoOwner: target.repoOwner,
    repoName: target.repoName,
    headSha: target.headSha,
  });
  if (!context.success) {
    log.warn("review_status.skipped", { ...meta, skip_reason: "invalid_target" });
    return undefined;
  }
  const status = await postCommitStatus(
    target.ghToken,
    {
      repositoryPath: target.repositoryPath,
      sha: target.headSha,
      state: "pending",
      context: GITHUB_REVIEW_STATUS_CONTEXT,
      description: REVIEW_PENDING_DESCRIPTION,
      targetUrl: githubReviewStatusTargetUrl(env.WEB_APP_URL, target.sessionId),
    },
    target.userAgent
  );
  if (status === null || status < 200 || status >= 300) {
    log.warn("review_status.pending_failed", {
      ...meta,
      session_id: target.sessionId,
      http_status: status,
    });
    return undefined;
  }
  log.info("review_status.pending", { ...meta, session_id: target.sessionId });
  return context.data;
}

/**
 * Close out the `pending` status of a review whose prompt may never have been delivered. It is
 * replaced only while it is still this review's and still pending: a newer review may have
 * written its own status on the same commit, and a prompt the control plane did accept may
 * already have completed.
 */
export async function failReviewStart(
  env: Pick<Env, "WEB_APP_URL">,
  log: Logger,
  target: ReviewStatusTarget,
  meta: Record<string, unknown>
): Promise<void> {
  if (!env.WEB_APP_URL) return;
  const latest = await readLatestCommitStatus(
    target.ghToken,
    {
      repositoryPath: target.repositoryPath,
      sha: target.headSha,
      context: GITHUB_REVIEW_STATUS_CONTEXT,
    },
    target.userAgent
  );
  const skipReason =
    latest === undefined
      ? "read_failed"
      : latest === null || !isGitHubReviewStatusOf(latest.targetUrl, target.sessionId)
        ? "not_latest"
        : latest.state !== "pending"
          ? "already_terminal"
          : null;
  if (skipReason) {
    log.info("review_status.start_failure_skipped", {
      ...meta,
      session_id: target.sessionId,
      skip_reason: skipReason,
    });
    return;
  }
  const status = await postCommitStatus(
    target.ghToken,
    {
      repositoryPath: target.repositoryPath,
      sha: target.headSha,
      state: "failure",
      context: GITHUB_REVIEW_STATUS_CONTEXT,
      description: REVIEW_NOT_STARTED_DESCRIPTION,
      targetUrl: githubReviewStatusTargetUrl(env.WEB_APP_URL, target.sessionId),
    },
    target.userAgent
  );
  log.info("review_status.start_failure", {
    ...meta,
    session_id: target.sessionId,
    http_status: status,
  });
}
