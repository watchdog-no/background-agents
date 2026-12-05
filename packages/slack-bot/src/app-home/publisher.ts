import { publishView } from "@open-inspect/shared/slack";
import { resolveAppName } from "@open-inspect/shared/app-name";
import { getUserRepoBranchPreferences } from "../branch-preferences";
import { getAvailableRepos } from "../classifier/repos";
import { createLogger } from "../logger";
import type { Env } from "../types";
import { getSlackSettings } from "../slack-settings";
import { getUserPreferences, resolveUserPreferences } from "../user-preferences";
import { checkModelProviderConnected } from "@open-inspect/shared/harnesses";
import {
  availableModelOptions,
  getAuthoritativeModelAvailability,
  resolveDefaultModelFallback,
} from "./models";
import { buildAppHomeView } from "./view";

const log = createLogger("app-home");

export async function publishAppHome(env: Env, userId: string): Promise<void> {
  const [prefs, availability, slackConfig, repos, repoBranchPreferences] = await Promise.all([
    getUserPreferences(env, userId),
    getAuthoritativeModelAvailability(env),
    getSlackSettings(env),
    getAvailableRepos(env),
    getUserRepoBranchPreferences(env, userId),
  ]);
  const current = resolveUserPreferences(
    prefs,
    slackConfig.defaultModel ?? env.DEFAULT_MODEL,
    slackConfig.harness
  );
  // Connection status depends on the harness the user's launches run on.
  const { harness } = current;
  // Show the model a launch would fall back to, computed with the launcher's inputs.
  const defaultFallbackModel =
    current.modelOrigin === "default" &&
    availability?.providerConnections &&
    checkModelProviderConnected(harness, current.model, availability.providerConnections)
      ? resolveDefaultModelFallback(env, current.model, availability, harness)
      : undefined;
  const view = buildAppHomeView({
    appName: resolveAppName(env),
    availableModels: availability ? availableModelOptions(availability, harness) : null,
    providerConnections: availability?.providerConnections,
    enabledModels: availability?.enabledModels,
    modelOrigin: current.modelOrigin,
    defaultFallbackModel,
    userHarness: prefs?.harness,
    workspaceHarness: slackConfig.harness,
    currentModel: current.model,
    currentEffort: current.reasoningEffort,
    currentBranch: current.branch,
    repos,
    repoBranchPreferences,
  });

  const result = await publishView(env.SLACK_BOT_TOKEN, userId, {
    type: view.type,
    blocks: view.blocks,
  });

  if (!result.ok) {
    log.error("slack.app_home", { user_id: userId, outcome: "error", slack_error: result.error });
  }
}
