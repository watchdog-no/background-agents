import { encodeRepositoryPathSegments } from "@open-inspect/shared/types/repositories";
import { resolveAppName } from "@open-inspect/shared/app-name";
import { z } from "zod";
import { signedControlPlaneFetch } from "./internal-auth";
import type { Env, ReviewRequestedPayload } from "./types";
import type { Logger } from "./logger";
import {
  generateInstallationToken,
  postReaction,
  postIssueComment,
  checkSenderPermission,
} from "./github-auth";
import { resolveSessionTarget } from "./session-target";
import { supersedeInFlightReview } from "./review-supersession";
import { failReviewStart, startReviewStatus } from "./review-status";
import { createSession, PromptDeliveryError, sendPrompt } from "./session-client";
import { getGitHubConfig, type ResolvedGitHubConfig } from "./utils/integration-config";
import { isAdditionalTriggerUser } from "./utils/trigger-users";
import { resolveModelSelection } from "./model-selection";
import type { ParseInlinePromptFlagsResult } from "@open-inspect/shared/inline-prompt-flags";
import { REVIEW_SUPERSEDED_CODE } from "@open-inspect/shared/types/session-api";

export type HandlerResult =
  | { outcome: "processed"; session_id: string; message_id: string; handler_action: string }
  | { outcome: "skipped"; skip_reason: string };

/**
 * Prompt refusals that mean a newer review of the same pull request displaced this one: the
 * control plane's fence for a displaced review, or the session already cancelled.
 */
const SUPERSEDED_PROMPT_CODES: ReadonlySet<string> = new Set([
  REVIEW_SUPERSEDED_CODE,
  "SESSION_NOT_PROMPTABLE",
]);

const githubRouteResponseSchema = z.discriminatedUnion("via", [
  z.object({ via: z.literal("workspace"), teamId: z.null() }),
  z.object({ via: z.literal("sender_membership"), teamId: z.string().min(1) }),
  z.object({ via: z.literal("pull_request_session"), teamId: z.string().min(1).nullable() }),
]);

async function resolveGitHubRoute(
  env: Env,
  log: Logger,
  traceId: string,
  params: { repositoryId: number; pullNumber: number; senderId: number }
): Promise<z.infer<typeof githubRouteResponseSchema>> {
  const query = new URLSearchParams({
    repositoryId: String(params.repositoryId),
    pullNumber: String(params.pullNumber),
    sender: `github:${params.senderId}`,
  });
  try {
    const url = `https://internal/github/route?${query}`;
    const response = await signedControlPlaneFetch(env, { method: "GET", url, traceId });
    if (!response.ok) {
      throw new Error(`GitHub routing lookup failed: ${response.status}`);
    }
    const parsed = githubRouteResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new Error("GitHub routing lookup failed: invalid response");
    }
    return parsed.data;
  } catch (err) {
    log.warn("route.lookup_failed", {
      trace_id: traceId,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    throw err;
  }
}

async function withReaction<T>(
  log: Logger,
  token: string,
  url: string,
  userAgent: string,
  meta: Record<string, unknown>,
  action: () => Promise<T>
): Promise<T> {
  const reaction = postReaction(token, url, "eyes", userAgent).then(
    (ok) => {
      if (ok) log.debug("acknowledgment.posted", meta);
      else log.warn("acknowledgment.failed", meta);
    },
    () => log.warn("acknowledgment.failed", meta)
  );
  try {
    return await action();
  } finally {
    await reaction;
  }
}

type CallerGatingResult =
  | { allowed: true; ghToken: string }
  | {
      allowed: false;
      reason: "sender_not_allowed" | "sender_insufficient_permission" | "permission_check_failed";
    };

async function resolveCallerGating(
  env: Env,
  config: ResolvedGitHubConfig,
  senderLogin: string,
  owner: string,
  repoName: string,
  log: Logger,
  traceId: string,
  repoFullName: string
): Promise<CallerGatingResult> {
  // The allowlist gates first; routed-team membership is rechecked on session creation.
  if (config.allowedTriggerUsers !== null) {
    if (!config.allowedTriggerUsers.some((u) => u.toLowerCase() === senderLogin.toLowerCase())) {
      log.info("handler.sender_not_allowed", { trace_id: traceId, sender: senderLogin });
      return { allowed: false, reason: "sender_not_allowed" };
    }
  }

  const userAgent = resolveAppName(env);
  const ghToken = await generateInstallationToken({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    installationId: env.GITHUB_APP_INSTALLATION_ID,
    userAgent,
  });

  // A listed additional trigger user skips the permission lookup, which can never pass for a
  // GitHub App's bot login: GitHub reports an App's collaborator permission as `none`.
  if (config.allowedTriggerUsers === null && !isAdditionalTriggerUser(config, senderLogin)) {
    const { hasPermission, error } = await checkSenderPermission(
      ghToken,
      owner,
      repoName,
      senderLogin,
      userAgent
    );
    if (!hasPermission) {
      const reason = error ? "permission_check_failed" : "sender_insufficient_permission";
      log.info(
        error ? "handler.permission_check_failed" : "handler.sender_insufficient_permission",
        {
          trace_id: traceId,
          sender: senderLogin,
          repo: repoFullName,
        }
      );
      return { allowed: false, reason };
    }
  }

  return { allowed: true, ghToken };
}

export async function startSession(
  env: Env,
  log: Logger,
  traceId: string,
  params: {
    repository: ReviewRequestedPayload["repository"];
    sender: ReviewRequestedPayload["sender"];
    pullNumber: number;
    title: string;
    action: "review" | "auto_review" | "comment" | "review_comment";
    reactionPath: string;
    /** `!model` / `!reasoning` flags parsed from the triggering comment, if any. */
    inlineFlags?: ParseInlinePromptFlagsResult;
    /** A review's pull request head: the commit its `open-inspect/review` status is written on. */
    headSha?: string;
    buildPrompt: (config: ResolvedGitHubConfig) => string;
  }
): Promise<HandlerResult> {
  const { repository: repo, sender, pullNumber, action } = params;
  const owner = repo.owner.login;
  const repoName = repo.name;
  const repoFullName = `${owner}/${repoName}`.toLowerCase();
  const config = await getGitHubConfig(env, repoFullName, log);

  if (config.enabledRepos !== null && !config.enabledRepos.includes(repoFullName)) {
    log.debug("handler.repo_not_enabled", { trace_id: traceId, repo: repoFullName });
    return { outcome: "skipped", skip_reason: "repo_not_enabled" };
  }
  if (action === "auto_review" && !config.autoReviewOnOpen) {
    log.debug("handler.auto_review_disabled", { trace_id: traceId, repo: repoFullName });
    return { outcome: "skipped", skip_reason: "auto_review_disabled" };
  }

  const gating = await resolveCallerGating(
    env,
    config,
    sender.login,
    owner,
    repoName,
    log,
    traceId,
    repoFullName
  );
  if (!gating.allowed) return { outcome: "skipped", skip_reason: gating.reason };
  const { ghToken } = gating;
  const repositoryPath = encodeRepositoryPathSegments({ repoOwner: owner, repoName });
  const userAgent = resolveAppName(env);
  const meta = { trace_id: traceId, repo: repoFullName, pull_number: pullNumber };

  const modelSelection = await resolveModelSelection(
    env,
    log,
    traceId,
    { model: config.model, harness: config.harness, reasoningEffort: config.reasoningEffort },
    params.inlineFlags
  );
  if (!modelSelection.ok) {
    const posted = await postIssueComment(
      ghToken,
      `https://api.github.com/repos/${repositoryPath}/issues/${pullNumber}/comments`,
      modelSelection.message,
      userAgent
    );
    if (!posted) {
      log.warn("session.refusal_comment_failed", { ...meta, code: modelSelection.reason });
      throw new Error(`Session refusal comment failed: ${modelSelection.reason}`);
    }
    log.info("handler.inline_flags_rejected", { ...meta, reason: modelSelection.reason });
    return { outcome: "skipped", skip_reason: modelSelection.reason };
  }
  const { selection } = modelSelection;

  return withReaction(
    log,
    ghToken,
    `https://api.github.com/repos/${repositoryPath}/${params.reactionPath}/reactions`,
    userAgent,
    meta,
    async () => {
      // Deprecated auto-review is always workspace-level and never needs a route lookup.
      const teamId =
        action === "auto_review"
          ? null
          : (
              await resolveGitHubRoute(env, log, traceId, {
                repositoryId: repo.id,
                pullNumber,
                senderId: sender.id,
              })
            ).teamId;
      const target = await resolveSessionTarget(env, log, {
        owner,
        repoName,
        teamId,
        senderId: sender.id,
        senderLogin: sender.login,
        config,
        ghToken,
        traceId,
      });
      const creation = await createSession(env, traceId, {
        target,
        teamId,
        title: params.title,
        model: selection.model,
        harness: selection.harness,
        reasoningEffort: selection.reasoningEffort,
        scmLogin: sender.login,
        scmUserId: String(sender.id),
        scmAvatarUrl: sender.avatar_url,
        // Comment and review-thread sessions answer a mention; only these submit a review.
        githubReview: action === "review" || action === "auto_review",
      });
      if (!creation.ok) {
        const { status, code, body } = creation;
        if (
          (status === 403 && code === "not_member") ||
          (status === 409 && (code === "target_team_missing_grant" || code === "team_archived")) ||
          // Auto-review is always workspace-level, so this refusal is not the PR author's to fix.
          (status === 400 && code === "team_required" && action !== "auto_review")
        ) {
          // A PR comment must not disclose secondary repositories from the environment.
          const triggerRepo = `${owner}/${repoName}`;
          const comment = {
            team_required: `I couldn't start a session because this workspace requires every session to belong to a team, and I couldn't choose one of your teams for \`${triggerRepo}\`. Ask a team lead or workspace administrator to add you to a team with access to this repository. If you already belong to more than one, start a session for this repository from the team you want to use, then try again.`,
            not_member:
              "I couldn't start a session because you are not a member of the target team. Ask a team lead to add you, then try again.",
            target_team_missing_grant: `I couldn't start a session because the target team is missing a required repository grant to work on \`${triggerRepo}\`. Ask a team lead or workspace administrator to review the team's repository and environment grants, then try again.`,
            team_archived:
              "I couldn't start a session because the target team is archived. Ask a workspace administrator to restore the team, then try again.",
          }[code];
          const posted = await postIssueComment(
            ghToken,
            `https://api.github.com/repos/${repositoryPath}/issues/${pullNumber}/comments`,
            comment,
            userAgent
          );
          if (!posted) {
            log.warn("session.refusal_comment_failed", {
              trace_id: traceId,
              repo: triggerRepo,
              code,
            });
            throw new Error(`Session refusal comment failed: ${code}`);
          }
          return { outcome: "skipped", skip_reason: code };
        }
        if (
          (code === "provider_not_connected" || code === "provider_selection_unavailable") &&
          creation.message
        ) {
          // The control plane names the provider or connection and where to fix it.
          const posted = await postIssueComment(
            ghToken,
            `https://api.github.com/repos/${repositoryPath}/issues/${pullNumber}/comments`,
            `I couldn't start a session. ${creation.message}`,
            userAgent
          );
          if (!posted) {
            log.warn("session.refusal_comment_failed", { ...meta, code });
            throw new Error(`Session refusal comment failed: ${code}`);
          }
          return { outcome: "skipped", skip_reason: code };
        }
        throw new Error(`Session creation failed: ${status} ${body}`);
      }
      const { sessionId } = creation;
      log.info("session.created", {
        ...meta,
        session_id: sessionId,
        action,
        model: selection.model,
        reasoning_effort: selection.reasoningEffort,
        inline_model_override: modelSelection.overridden,
      });

      const isReview = action === "review" || action === "auto_review";
      // Written before supersession cancels the previous review, so that review's completion
      // finds this one's status on a shared head and leaves it alone.
      const statusTarget =
        isReview && params.headSha
          ? {
              ghToken,
              userAgent,
              repositoryId: repo.id,
              repoOwner: owner,
              repoName,
              repositoryPath,
              headSha: params.headSha,
              sessionId,
            }
          : undefined;
      const callbackContext = statusTarget
        ? await startReviewStatus(env, log, statusTarget, meta)
        : undefined;
      if (isReview) {
        // Best effort: a review must still run when the previous one cannot be
        // cancelled, or when supersession itself is unavailable.
        try {
          const supersession = await supersedeInFlightReview(env, traceId, {
            sessionId,
            repositoryId: repo.id,
            pullNumber,
          });
          log.info("review.superseded_previous", {
            ...meta,
            session_id: sessionId,
            cancelled_session_ids: supersession.cancelledSessionIds,
            cancel_pending_session_ids: supersession.cancelPendingSessionIds,
          });
        } catch (err) {
          log.warn("review.supersession_failed", {
            ...meta,
            session_id: sessionId,
            error: err instanceof Error ? err : new Error(String(err)),
          });
        }
      }

      const prompt = params.buildPrompt(config);
      let messageId: string;
      try {
        messageId = await sendPrompt(env, traceId, sessionId, {
          content: prompt,
          authorId: `github:${sender.id}`,
          callbackContext,
        });
      } catch (err) {
        // A prompt that never arrived has no completion to replace its pending status, so close
        // it out here. failReviewStart leaves a newer review's status on a shared head alone, and
        // a status this prompt's own completion already replaced. When the error hid a prompt the
        // control plane did accept, its completion replaces this failure in turn.
        if (statusTarget && callbackContext) {
          await failReviewStart(env, log, statusTarget, meta);
        }
        if (
          isReview &&
          err instanceof PromptDeliveryError &&
          err.status === 409 &&
          err.code !== undefined &&
          SUPERSEDED_PROMPT_CODES.has(err.code)
        ) {
          log.info("review.superseded", { ...meta, session_id: sessionId, code: err.code });
          return { outcome: "skipped", skip_reason: "review_superseded" };
        }
        if (
          err instanceof PromptDeliveryError &&
          err.code === "provider_not_connected" &&
          err.refusal
        ) {
          // The control plane names the provider and where to connect it.
          const posted = await postIssueComment(
            ghToken,
            `https://api.github.com/repos/${repositoryPath}/issues/${pullNumber}/comments`,
            `I couldn't start a session. ${err.refusal}`,
            userAgent
          );
          if (!posted) {
            log.warn("session.refusal_comment_failed", { ...meta, code: err.code });
            throw new Error(`Session refusal comment failed: ${err.code}`);
          }
          return { outcome: "skipped", skip_reason: err.code };
        }
        throw err;
      }
      log.info("prompt.sent", {
        ...meta,
        session_id: sessionId,
        message_id: messageId,
        source: "github",
        content_length: prompt.length,
      });
      return {
        outcome: "processed",
        session_id: sessionId,
        message_id: messageId,
        handler_action: action,
      };
    }
  );
}
