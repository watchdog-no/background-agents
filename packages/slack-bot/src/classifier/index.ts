/**
 * Target classifier for the Slack bot.
 *
 * Uses an LLM to classify which target — a repository or a saved environment —
 * a Slack message refers to, based on message content, thread context, and
 * channel information.
 */

import type { Env, ThreadContext, ClassificationResult } from "../types";
import { loadTargetCatalog, type TargetCatalog } from "./catalog";
import { matchTargetId, resolveChannelTargets, resolveRoutingRuleTargets } from "./routing";
import { requestSlackClassification, type ClassifyRouteOutcome } from "./classify-route";
import { buildClassificationPrompt } from "./prompt";
import { escapeMrkdwnText } from "@open-inspect/shared/slack";
import { targetId, targetLabel, targetValue, type SlackSessionTarget } from "../targets";
import { createLogger } from "../logger";

const log = createLogger("classifier");

/** Sends a prompt to the classification model; the control plane in production. */
export type ClassifyPrompt = (prompt: string, traceId?: string) => Promise<ClassifyRouteOutcome>;

/**
 * Routes over one target catalog, then validates and resolves model output.
 */
export class RepoClassifier {
  constructor(
    private readonly env: Env,
    private readonly classifyPrompt: ClassifyPrompt
  ) {}

  /**
   * Match the message against the workspace's Slack routing rules (resolution
   * lives in {@link resolveRoutingRuleTargets}).
   *
   * Returns a high-confidence result when exactly one accessible target matches,
   * a clarification result when several distinct targets match (so the user
   * picks rather than the bot guessing), or `null` when no rule applies — in
   * which case the caller falls through to channel association and the LLM.
   */
  private async classifyByRoutingRules(
    message: string,
    catalog: TargetCatalog,
    traceId?: string
  ): Promise<ClassificationResult | null> {
    const resolved = await resolveRoutingRuleTargets(this.env, message, catalog, traceId);
    if (resolved.length === 0) return null;

    if (resolved.length === 1) {
      const { target, keyword } = resolved[0];
      log.info("classifier.routing_rule_match", {
        trace_id: traceId,
        target_id: targetId(target),
        keyword,
      });
      return {
        target,
        confidence: "high",
        // Reasoning renders as mrkdwn; keyword and label are both user text.
        reasoning: `Matched routing rule "${escapeMrkdwnText(keyword)}" → ${escapeMrkdwnText(targetLabel(target))}`,
        needsClarification: false,
        source: "routing_rule",
      };
    }

    return {
      target: null,
      confidence: "medium",
      reasoning: "Multiple routing rules matched; asking which one to use.",
      alternatives: resolved.map((t) => t.target),
      needsClarification: true,
      source: "routing_rule",
    };
  }

  /**
   * Route on the channel's associated targets (resolution lives in
   * {@link resolveChannelTargets}).
   *
   * Returns a high-confidence result when the channel is associated with
   * exactly one target. Several associated repositories fall through (`null`)
   * to the LLM, which is told to weigh channel context — but channel
   * associations themselves aren't part of its prompt signal, so a
   * multi-target set that includes an environment asks the user
   * deterministically instead of letting the model drop the association.
   */
  private classifyByChannelAssociations(
    channelId: string,
    catalog: TargetCatalog,
    traceId?: string
  ): ClassificationResult | null {
    const targets = resolveChannelTargets(catalog, channelId);

    if (targets.length === 1) {
      const target = targets[0];
      log.info("classifier.channel_association_match", {
        trace_id: traceId,
        channel_id: channelId,
        target_id: targetId(target),
      });
      return {
        target,
        confidence: "high",
        // Reasoning renders as mrkdwn; the label is user text.
        reasoning: `Channel is associated with ${target.kind} ${escapeMrkdwnText(targetLabel(target))}`,
        needsClarification: false,
        source: "channel_association",
      };
    }

    if (targets.length > 1 && targets.some((target) => target.kind === "environment")) {
      return {
        target: null,
        confidence: "medium",
        reasoning: "This channel is associated with several targets; asking which one to use.",
        alternatives: targets,
        needsClarification: true,
        source: "channel_association",
      };
    }

    return null;
  }

  /**
   * Classify which target a message refers to.
   */
  async classify(
    message: string,
    context?: ThreadContext,
    traceId?: string
  ): Promise<ClassificationResult> {
    // The target catalog every stage below works over. Environments fail open
    // to []: repositories and the repository-less target remain available.
    const catalog = await loadTargetCatalog(this.env, traceId, context?.channelId, context?.userId);

    // Deterministic routing rules (explicit keyword → repo or environment) take
    // precedence over everything below, but never override an active thread
    // (handled before classify is called).
    const routed = await this.classifyByRoutingRules(message, catalog, traceId);
    if (routed) {
      return routed;
    }

    // Channel associations are the second deterministic stage.
    const channelRouted = context?.channelId
      ? this.classifyByChannelAssociations(context.channelId, catalog, traceId)
      : null;
    if (channelRouted) {
      return channelRouted;
    }

    // Use the classification model, through the control plane.
    const prompt = buildClassificationPrompt(message, catalog, context);
    const outcome = await this.classifyPrompt(prompt, traceId);

    if (!outcome.ok) {
      const configuration = outcome.kind === "configuration";
      // A configuration error is an admin's to fix and is surfaced in the
      // thread; anything else falls back silently, so it logs at error level.
      const fields = {
        trace_id: traceId,
        method: "llm",
        outcome: "error",
        error_code: outcome.code,
        channel_id: context?.channelId,
      };
      if (configuration) {
        log.warn("classifier.classify", { ...fields, http_status: 409 });
      } else {
        log.error("classifier.classify", {
          ...fields,
          http_status: outcome.httpStatus,
          error: outcome.error,
        });
      }

      return {
        target: null,
        confidence: "low",
        reasoning: "Could not classify a target automatically. Please pick one below.",
        // No basis to suggest specific targets on a classification failure;
        // the picker lets the user search the full list.
        alternatives: undefined,
        needsClarification: true,
        source: "llm",
        // The control plane writes this for an admin; it renders as mrkdwn.
        ...(configuration ? { adminNotice: escapeMrkdwnText(outcome.message) } : {}),
      };
    }

    const llmResult = outcome.output;
    const matchedTarget = llmResult.targetId ? matchTargetId(llmResult.targetId, catalog) : null;

    // Resolve alternatives, deduplicated and never repeating the match.
    const alternatives: SlackSessionTarget[] = [];
    for (const altId of llmResult.alternatives) {
      const target = matchTargetId(altId, catalog);
      if (
        target &&
        (!matchedTarget || targetValue(target) !== targetValue(matchedTarget)) &&
        !alternatives.some((existing) => targetValue(existing) === targetValue(target))
      ) {
        alternatives.push(target);
      }
    }

    log.info("classifier.classify", {
      trace_id: traceId,
      method: "llm",
      outcome: "success",
      provider: outcome.provider,
      model: outcome.model,
      confidence: llmResult.confidence,
      channel_id: context?.channelId,
    });

    return {
      target: matchedTarget,
      confidence: llmResult.confidence,
      // Reasoning renders as mrkdwn and may quote target names or message
      // text; escape it at composition like the deterministic stages do.
      reasoning: escapeMrkdwnText(llmResult.reasoning),
      alternatives: alternatives.length > 0 ? alternatives : undefined,
      // A repository-less session can't be retargeted once a thread is bound
      // to it, and the model tends to read "no repository named" as "no
      // repository needed", so the user always confirms that choice; the
      // picker offers it as the first quick pick.
      needsClarification:
        !matchedTarget ||
        matchedTarget.kind === "none" ||
        llmResult.confidence === "low" ||
        (llmResult.confidence === "medium" && alternatives.length > 0),
      source: "llm",
    };
  }
}

/**
 * Create a new classifier instance.
 */
export function createClassifier(env: Env): RepoClassifier {
  return new RepoClassifier(env, (prompt, traceId) =>
    requestSlackClassification(env, prompt, traceId)
  );
}
