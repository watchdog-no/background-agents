/**
 * Pure functions for resolving models and repos from configuration + labels.
 */

import type { TeamRepoMapping, StaticTargetConfig } from "./types";
import {
  checkModelProviderConnected,
  DEFAULT_HARNESS,
  getHarnessLabel,
  getHarnessReasoningConfig,
  HARNESS_IDS,
  isValidHarnessReasoningEffort,
  resolveSelectableModel,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import type { ModelAvailability } from "./model-availability";
import {
  getValidModelOrDefault,
  isValidModel,
  normalizeModelId,
  type ValidModel,
} from "@open-inspect/shared/models";

/**
 * Resolve a target (repository or environment) from the static team mapping:
 * the first entry whose label matches an issue label, else the first
 * label-less entry.
 */
export function resolveStaticTarget(
  teamMapping: TeamRepoMapping,
  teamId: string,
  issueLabels?: string[]
): StaticTargetConfig | null {
  const targetConfigs = teamMapping[teamId];
  if (!targetConfigs || targetConfigs.length === 0) return null;

  const labelSet = new Set((issueLabels || []).map((l) => l.toLowerCase()));
  return (
    targetConfigs.find((t) => t.label && labelSet.has(t.label.toLowerCase())) ||
    targetConfigs.find((t) => !t.label) ||
    null
  );
}

const MODEL_LABEL_ALIASES = {
  haiku: "anthropic/claude-haiku-5-5",
  sonnet: "anthropic/claude-sonnet-5-5",
  opus: "anthropic/claude-opus-5-5",
  fable: "anthropic/claude-fable-5-1",
} satisfies Record<string, ValidModel>;

/**
 * Extract model override from issue labels (e.g., "model:opus" → "anthropic/claude-opus-5-5").
 */
export function extractModelFromLabels(labels: Array<{ name: string }>): ValidModel | null {
  for (const label of labels) {
    const match = label.name.match(/^model:(.+)$/i);
    if (match) {
      const key = match[1].toLowerCase();
      const alias = MODEL_LABEL_ALIASES[key as keyof typeof MODEL_LABEL_ALIASES];
      if (alias) return alias;

      const candidate =
        key.startsWith("gpt-") || key.startsWith("claude-") || key.includes("/")
          ? key
          : `claude-${key}`;
      const normalized = normalizeModelId(candidate);
      if (isValidModel(normalized)) return normalized;
    }
  }
  return null;
}

export interface ResolveSessionAgentInput {
  envDefaultModel: string;
  /** Configured harness preference; absent means the built-in harness. */
  configHarness?: HarnessId;
  configModel: string | null;
  configReasoningEffort: string | null;
  allowUserPreferenceOverride: boolean;
  allowLabelModelOverride: boolean;
  userModel?: string;
  userReasoningEffort?: string;
  labelModel?: string | null;
}

/**
 * Resolve the model (label → user preference → config → env default), its
 * reasoning effort, and the configured harness. Compatibility is checked by
 * the webhook handler before session creation.
 */
type ModelSource = "config" | "env" | "user" | "label";

function selectModel(input: ResolveSessionAgentInput): { model: string; modelSource: ModelSource } {
  if (input.allowLabelModelOverride && input.labelModel) {
    return { model: input.labelModel, modelSource: "label" };
  }
  if (input.allowUserPreferenceOverride && input.userModel) {
    return { model: input.userModel, modelSource: "user" };
  }
  return input.configModel
    ? { model: input.configModel, modelSource: "config" }
    : { model: input.envDefaultModel, modelSource: "env" };
}

export function resolveSessionAgentSettings(input: ResolveSessionAgentInput): {
  harness: HarnessId;
  model: string;
  reasoningEffort: string | undefined;
} {
  const { model, modelSource } = selectModel(input);
  const normalizedModel = getValidModelOrDefault(model);
  const harness = input.configHarness ?? DEFAULT_HARNESS;
  return {
    harness,
    model: normalizedModel,
    reasoningEffort: resolveReasoningEffort(input, harness, normalizedModel, modelSource),
  };
}

export type ConnectedSessionAgentSettings =
  | { ok: true; harness: HarnessId; model: string; reasoningEffort: string | undefined }
  | { ok: false; message: string };

/**
 * Resolve the session's agent settings against the connected model providers.
 * A model label or user preference whose provider is not connected is refused,
 * never swapped. A configured or deployment default whose provider is not
 * connected falls back to the deployment default, else the first enabled model
 * from a connected provider the harness can run. Without availability, or
 * without connection status, the settings are kept and session admission
 * decides.
 */
export function resolveConnectedSessionAgentSettings(
  input: ResolveSessionAgentInput,
  availability: ModelAvailability | null
): ConnectedSessionAgentSettings {
  const settings = resolveSessionAgentSettings(input);
  const providerConnections = availability?.providerConnections;
  if (!availability || !providerConnections) return { ok: true, ...settings };
  const { harness } = settings;
  const notConnected = checkModelProviderConnected(harness, settings.model, providerConnections);
  if (!notConnected) return { ok: true, ...settings };

  const { modelSource } = selectModel(input);
  if (modelSource === "label" || modelSource === "user") {
    const choice = modelSource === "label" ? "model label" : "model preference";
    return {
      ok: false,
      message: `No coding session was created. ${notConnected.message} Change the ${choice} to a model from a connected provider, then delegate again.`,
    };
  }

  const fallback = resolveSelectableModel({
    model: settings.model,
    fallbackModel: input.envDefaultModel,
    enabledModels: availability.enabledModels,
    providerConnections,
    harness,
  });
  if (!fallback) {
    const anyConnected = availability.enabledModels.some(
      (model) => checkModelProviderConnected(harness, model, providerConnections) === null
    );
    return {
      ok: false,
      message: anyConnected
        ? `No coding session was created. No enabled model from a connected provider can run on the ${getHarnessLabel(harness)} harness. Ask an admin to connect a provider under Settings › Model Providers or change the Linear integration harness, then delegate again.`
        : "No coding session was created because no enabled model comes from a connected provider. Ask an admin to connect a provider under Settings › Model Providers, then delegate again.",
    };
  }
  return {
    ok: true,
    harness,
    model: fallback,
    reasoningEffort: resolveReasoningEffort(input, harness, fallback, modelSource),
  };
}

function resolveReasoningEffort(
  input: ResolveSessionAgentInput,
  harness: HarnessId,
  model: string,
  modelSource: ModelSource
): string | undefined {
  if (
    input.allowUserPreferenceOverride &&
    input.userReasoningEffort &&
    isValidHarnessReasoningEffort(harness, model, input.userReasoningEffort)
  ) {
    return input.userReasoningEffort;
  }

  // Preserve a recognized configured effort for launch admission to validate
  // against the resolved harness; discard malformed or retired values.
  const configuredEffort = input.configReasoningEffort;
  if (
    modelSource !== "user" &&
    modelSource !== "label" &&
    configuredEffort &&
    HARNESS_IDS.some((candidate) =>
      isValidHarnessReasoningEffort(candidate, model, configuredEffort)
    )
  ) {
    return configuredEffort;
  }

  return getHarnessReasoningConfig(harness, model)?.default;
}
