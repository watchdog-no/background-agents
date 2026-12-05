import {
  HARNESS_IDS,
  getHarnessLabel,
  harnessSupportsModel,
  isProviderConnectedForHarness,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  getDefaultReasoningEffort,
  getModelDisplayName,
  getModelProviderId,
  getReasoningConfig,
} from "@open-inspect/shared/models";
import { getModelProvider, type ProviderConnection } from "@open-inspect/shared/model-providers";
import type { RepoConfig } from "@open-inspect/shared/types/repository-catalog";
import { CLEAR_REPO_BRANCH_ACTION_ID, REPO_BRANCH_SELECTOR_ACTION_ID } from "../branch-preferences";
import {
  CLEAR_BRANCH_PREFERENCE_ACTION_ID,
  MAX_RENDERED_REPO_OVERRIDES,
  OPEN_BRANCH_MODAL_ACTION_ID,
  SELECT_HARNESS_ACTION_ID,
  SELECT_MODEL_ACTION_ID,
  SELECT_REASONING_EFFORT_ACTION_ID,
  WORKSPACE_HARNESS_OPTION_VALUE,
} from "./constants";
import type { AppHomeBlock, AppHomeView, ModelOption } from "./slack-types";
import type { SlackSelectOption } from "../slack-blocks";
import { plainTextOption } from "../slack-options";

export interface AppHomeViewState {
  appName: string;
  /**
   * Enabled models from connected providers. Null means the authoritative
   * enabled-model list is unavailable.
   */
  availableModels: ModelOption[] | null;
  /** Undefined when connection status is unknown; `availableModels` is then only enabled. */
  providerConnections?: readonly ProviderConnection[];
  /** All enabled models, to tell a disabled current model from an unconnected one. */
  enabledModels?: readonly string[];
  /** Where `currentModel` came from; a default falls back when its provider is not connected. */
  modelOrigin?: "app-home" | "default";
  /**
   * The model launches use in place of a default whose provider is not connected
   * (`resolveDefaultModelFallback`); null when none is selectable.
   */
  defaultFallbackModel?: string | null;
  /** The harness the user chose; undefined follows the workspace harness. */
  userHarness: HarnessId | undefined;
  workspaceHarness: HarnessId;
  currentModel: string;
  currentEffort: string | undefined;
  currentBranch: string | undefined;
  repos: RepoConfig[];
  repoBranchPreferences: Map<string, string>;
}

type ConfiguredRepoOverride = {
  repo: RepoConfig;
  branch: string;
};

export function buildAppHomeIntroText(appName: string): string {
  return `Configure your ${appName} preferences below.`;
}

export function buildRepoBranchSelectOptions(
  repos: RepoConfig[],
  repoBranchPreferences: Map<string, string>
): SlackSelectOption[] {
  return repos.map((repo) => {
    const repoBranch = repoBranchPreferences.get(repo.id);
    const label = repoBranch ? `${repo.fullName} → ${repoBranch}` : repo.fullName;
    return {
      text: plainTextOption(label),
      value: repo.id,
    };
  });
}

function toSelectOption(model: ModelOption): SlackSelectOption {
  return {
    text: plainTextOption(model.label),
    value: model.value,
  };
}

function buildHarnessBlocks(
  userHarness: HarnessId | undefined,
  workspaceHarness: HarnessId
): AppHomeBlock[] {
  const workspaceOption: SlackSelectOption = {
    text: plainTextOption(`Workspace default (${getHarnessLabel(workspaceHarness)})`),
    value: WORKSPACE_HARNESS_OPTION_VALUE,
  };
  const harnessOptions = HARNESS_IDS.map((harness) => ({
    text: plainTextOption(getHarnessLabel(harness)),
    value: harness,
  }));
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Agent harness*\nChoose the agent that runs your new Slack sessions:",
      },
    },
    {
      type: "actions",
      block_id: "harness_selection",
      elements: [
        {
          type: "static_select",
          action_id: SELECT_HARNESS_ACTION_ID,
          initial_option:
            harnessOptions.find((option) => option.value === userHarness) ?? workspaceOption,
          options: [workspaceOption, ...harnessOptions],
        },
      ],
    },
  ];
}

/**
 * Why the current model is missing from the available list: it is no longer
 * enabled, or its provider is not connected. Phrased to follow "Your model `x`".
 */
function describeUnavailableModel(
  harness: HarnessId,
  currentModel: string,
  providerConnections: readonly ProviderConnection[] | undefined,
  enabledModels: readonly string[] | undefined
): { reason: string; notConnected: boolean } {
  const provider = getModelProviderId(currentModel);
  if (
    (!enabledModels || enabledModels.includes(currentModel)) &&
    providerConnections &&
    provider &&
    !isProviderConnectedForHarness(harness, provider, providerConnections)
  ) {
    const name = getModelProvider(provider)?.displayName ?? provider;
    const subscriptionOnly = providerConnections.some(
      (entry) => entry.id === provider && entry.subscription
    );
    return {
      reason: subscriptionOnly
        ? `needs ${name} connected by API key, because ${getHarnessLabel(harness)} cannot use the ${name} subscription`
        : `needs ${name}, which is not connected`,
      notConnected: true,
    };
  }
  return { reason: "is no longer enabled", notConnected: false };
}

/**
 * The model picker lists only enabled models from connected providers that the
 * harness can run. An unusable current model is left unselected with a
 * warning, because launches refuse it.
 */
function buildModelBlocks(
  harness: HarnessId,
  currentModel: string,
  currentModelInfo: ModelOption | undefined,
  modelOptions: ModelOption[] | null,
  unavailableReason: string | undefined,
  noModelAvailable: boolean,
  fallbackNotice: string | undefined
): AppHomeBlock[] {
  const harnessLabel = getHarnessLabel(harness);
  if (!modelOptions) {
    return [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Model*\nModel preferences are temporarily unavailable. Your model \`${currentModel}\` has not been changed. New sessions cannot start until model preferences are available. Please try again.`,
        },
      },
    ];
  }
  if (modelOptions.length === 0) {
    return [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Model*\n${unavailableReason ? `Your model \`${currentModel}\` ${unavailableReason}. ` : ""}${
            noModelAvailable
              ? "No enabled model comes from a connected provider. Ask an admin to connect a provider under Settings › Model Providers."
              : `No enabled model can run on ${harnessLabel}. Choose another agent harness, or ask an admin to enable a model it can run.`
          }`,
        },
      },
    ];
  }
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Model*\nSelect the model for your coding sessions:",
      },
    },
    {
      type: "actions",
      block_id: "model_selection",
      elements: [
        {
          type: "static_select",
          action_id: SELECT_MODEL_ACTION_ID,
          ...(currentModelInfo
            ? { initial_option: toSelectOption(currentModelInfo) }
            : { placeholder: { type: "plain_text" as const, text: "Choose a model" } }),
          options: modelOptions.map(toSelectOption),
        },
      ],
    },
    ...(currentModelInfo
      ? []
      : [
          {
            type: "context" as const,
            elements: [
              {
                type: "mrkdwn" as const,
                text:
                  fallbackNotice ??
                  `Your model \`${currentModel}\` ${unavailableReason ?? `can't run on ${harnessLabel}`}, so new requests are refused until you choose a model above.`,
              },
            ],
          },
        ]),
  ];
}

function buildReasoningBlocks(
  currentModel: string,
  effectiveEffort: string | undefined
): AppHomeBlock[] {
  const reasoningConfig = getReasoningConfig(currentModel);
  if (!reasoningConfig) {
    return [];
  }

  const reasoningOptions = reasoningConfig.efforts.map((effort) => ({
    text: { type: "plain_text" as const, text: effort },
    value: effort,
  }));
  const currentEffortOption = reasoningOptions.find((option) => option.value === effectiveEffort);

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Reasoning Effort*\nControl the depth of reasoning for your sessions:",
      },
    },
    {
      type: "actions",
      block_id: "reasoning_selection",
      elements: [
        {
          type: "static_select",
          action_id: SELECT_REASONING_EFFORT_ACTION_ID,
          ...(currentEffortOption ? { initial_option: currentEffortOption } : {}),
          placeholder: { type: "plain_text" as const, text: "Select effort" },
          options: reasoningOptions,
        },
      ],
    },
  ];
}

function buildGlobalBranchBlocks(currentBranch: string | undefined): AppHomeBlock[] {
  return [
    {
      type: "divider",
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Branch (optional)*\nSet a default branch for new Slack sessions. Leave empty to use each repository default branch.",
      },
      accessory: {
        type: "button",
        action_id: OPEN_BRANCH_MODAL_ACTION_ID,
        text: { type: "plain_text", text: currentBranch ? "Edit branch" : "Set branch" },
        value: OPEN_BRANCH_MODAL_ACTION_ID,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: currentBranch
            ? `Branch override: *${currentBranch}*`
            : "Branch override: *(repo default)*",
        },
      ],
    },
    ...(currentBranch
      ? [
          {
            type: "actions" as const,
            elements: [
              {
                type: "button" as const,
                action_id: CLEAR_BRANCH_PREFERENCE_ACTION_ID,
                text: { type: "plain_text" as const, text: "Clear branch override" },
                style: "danger" as const,
                value: CLEAR_BRANCH_PREFERENCE_ACTION_ID,
              },
            ],
          },
        ]
      : []),
  ];
}

function getConfiguredRepoOverrides(
  repos: RepoConfig[],
  repoBranchPreferences: Map<string, string>
): ConfiguredRepoOverride[] {
  return repos
    .map((repo) => ({ repo, branch: repoBranchPreferences.get(repo.id) }))
    .filter((entry): entry is ConfiguredRepoOverride => Boolean(entry.branch));
}

function buildRepoOverrideRow({ repo, branch }: ConfiguredRepoOverride): AppHomeBlock {
  return {
    type: "section",
    text: {
      type: "mrkdwn",
      text: `\`${repo.fullName}\` → *${branch}*`,
    },
    accessory: {
      type: "button",
      action_id: CLEAR_REPO_BRANCH_ACTION_ID,
      text: { type: "plain_text", text: "Delete" },
      style: "danger",
      value: repo.id,
      confirm: {
        title: { type: "plain_text", text: "Delete override?" },
        text: {
          type: "mrkdwn",
          text: `Remove branch override for *${repo.fullName}*?`,
        },
        confirm: { type: "plain_text", text: "Delete" },
        deny: { type: "plain_text", text: "Cancel" },
      },
    },
  };
}

function buildConfiguredRepoOverrideBlocks(
  configuredRepoOverrides: ConfiguredRepoOverride[]
): AppHomeBlock[] {
  if (configuredRepoOverrides.length === 0) {
    return [];
  }

  const renderedOverrides = configuredRepoOverrides.slice(0, MAX_RENDERED_REPO_OVERRIDES);
  const hiddenOverrideCount = configuredRepoOverrides.length - renderedOverrides.length;

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Configured repo overrides*",
      },
    },
    ...renderedOverrides.map(buildRepoOverrideRow),
    ...(hiddenOverrideCount > 0
      ? [
          {
            type: "context" as const,
            elements: [
              {
                type: "mrkdwn" as const,
                text: `…and ${hiddenOverrideCount} more override${hiddenOverrideCount === 1 ? "" : "s"}. Use *Search repository* above to view or clear any repo's override.`,
              },
            ],
          },
        ]
      : []),
  ];
}

function buildRepoBranchBlocks(
  repos: RepoConfig[],
  repoBranchPreferences: Map<string, string>
): AppHomeBlock[] {
  if (repos.length === 0) {
    return [];
  }

  const configuredRepoOverrides = getConfiguredRepoOverrides(repos, repoBranchPreferences);

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Branch by repository*\nChoose a repository to set a repo-specific branch override.",
      },
    },
    {
      type: "actions",
      block_id: "repo_branch_selection",
      elements: [
        {
          type: "external_select",
          action_id: REPO_BRANCH_SELECTOR_ACTION_ID,
          placeholder: { type: "plain_text", text: "Search repository" },
          min_query_length: 0,
        },
      ],
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "Priority: repo-specific override → global override → repository default branch.",
        },
      ],
    },
    ...buildConfiguredRepoOverrideBlocks(configuredRepoOverrides),
  ];
}

function buildSummaryBlock(
  harness: HarnessId,
  currentModelInfo: ModelOption | undefined,
  effectiveEffort: string | undefined,
  currentBranch: string | undefined
): AppHomeBlock {
  const parts = [
    currentModelInfo ? `*${currentModelInfo.label}*` : "*model needs replacement*",
    ...(currentModelInfo && effectiveEffort ? [effectiveEffort] : []),
    ...(currentBranch ? [`branch:${currentBranch}`] : []),
    getHarnessLabel(harness),
  ];
  return {
    type: "context",
    elements: [{ type: "mrkdwn", text: `Currently using: ${parts.join(" · ")}` }],
  };
}

export function buildAppHomeView({
  appName,
  availableModels,
  providerConnections,
  enabledModels,
  modelOrigin,
  defaultFallbackModel,
  userHarness,
  workspaceHarness,
  currentModel,
  currentEffort,
  currentBranch,
  repos,
  repoBranchPreferences,
}: AppHomeViewState): AppHomeView {
  const harness = userHarness ?? workspaceHarness;
  const modelOptions =
    availableModels?.filter((model) => harnessSupportsModel(harness, model.value)) ?? null;
  const unavailable =
    availableModels !== null && !availableModels.some((model) => model.value === currentModel)
      ? describeUnavailableModel(harness, currentModel, providerConnections, enabledModels)
      : undefined;
  const unavailableReason = unavailable?.reason;
  // A default whose provider is not connected is not refused: launches use the fallback.
  const fallbackModelInfo =
    unavailable?.notConnected && modelOrigin === "default" && defaultFallbackModel
      ? (modelOptions?.find((model) => model.value === defaultFallbackModel) ?? {
          label: getModelDisplayName(defaultFallbackModel),
          value: defaultFallbackModel,
        })
      : undefined;
  const fallbackNotice = fallbackModelInfo
    ? `Your default model \`${currentModel}\` ${unavailableReason}; requests use \`${fallbackModelInfo.value}\`. Choose a model above to change it.`
    : undefined;
  // Only claim nothing is connected when the control plane reported connection status.
  const noModelAvailable = providerConnections !== undefined && availableModels?.length === 0;
  const currentModelInfo = modelOptions
    ? modelOptions.find((model) => model.value === currentModel)
    : { label: getModelDisplayName(currentModel), value: currentModel };
  const effectiveEffort = currentEffort ?? getDefaultReasoningEffort(currentModel);

  return {
    type: "home",
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "Settings" },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: buildAppHomeIntroText(appName),
        },
      },
      { type: "divider" },
      ...buildHarnessBlocks(userHarness, workspaceHarness),
      ...buildModelBlocks(
        harness,
        currentModel,
        currentModelInfo,
        modelOptions,
        unavailableReason,
        noModelAvailable,
        fallbackNotice
      ),
      ...(currentModelInfo ? buildReasoningBlocks(currentModel, effectiveEffort) : []),
      ...buildGlobalBranchBlocks(currentBranch),
      ...buildRepoBranchBlocks(repos, repoBranchPreferences),
      buildSummaryBlock(
        harness,
        currentModelInfo ?? fallbackModelInfo,
        currentModelInfo ? effectiveEffort : undefined,
        currentBranch
      ),
    ],
  };
}
