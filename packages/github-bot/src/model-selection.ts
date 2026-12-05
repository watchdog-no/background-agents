import {
  hasInlinePromptOptions,
  type InlinePromptOptions,
  type ParseInlinePromptFlagsResult,
} from "@open-inspect/shared/inline-prompt-flags";
import {
  getValidModelOrDefault,
  isValidModel,
  normalizeModelId,
  normalizeValidModels,
  type ValidModel,
} from "@open-inspect/shared/models";
import {
  checkHarnessCompatibility,
  checkModelProviderConnected,
  DEFAULT_HARNESS,
  getHarnessLabel,
  getHarnessReasoningConfig,
  HARNESS_IDS,
  isValidHarnessReasoningEffort,
  resolveSelectableModel,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  parseProviderConnections,
  type ProviderConnection,
} from "@open-inspect/shared/model-providers";
import { z } from "zod";
import { signedControlPlaneFetch } from "./internal-auth";
import type { Logger } from "./logger";
import type { Env } from "./types";

export interface ModelSelection {
  model: string;
  harness: HarnessId;
  reasoningEffort: string | null;
}

export type ModelSelectionResult =
  | { ok: true; selection: ModelSelection; overridden: boolean }
  | {
      ok: false;
      reason:
        | "invalid_inline_flags"
        | "model_preferences_unavailable"
        | "harness_model_incompatible"
        | "no_selectable_model";
      message: string;
    };

/** A slower read takes the "unreachable" path: the configured default is kept. */
export const MODEL_PREFERENCES_TIMEOUT_MS = 5_000;

const MODEL_PREFERENCES_UNAVAILABLE_MESSAGE =
  "I couldn't check which models are enabled, so I didn't start a session. Please try again.";

function invalidFlagsMessage(detail: string): string {
  return `I couldn't start a session. ${detail}`;
}

const modelPreferencesResponseSchema = z.object({
  enabledModels: z.array(z.string()),
  // Parsed leniently by parseProviderConnections: absent means connection status is unknown.
  providerConnections: z.unknown().optional(),
});

/**
 * Which models a new session may use. `providerConnections` is undefined when the
 * control plane could not report connection status; the connection filter is
 * then skipped and session admission decides.
 */
export interface ModelAvailability {
  enabledModels: ValidModel[];
  providerConnections?: ProviderConnection[];
}

/** Render a user-supplied value as inline code so GitHub shows it literally. */
function inlineCode(value: string): string {
  const longestBacktickRun = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestBacktickRun + 1);
  return longestBacktickRun > 0 ? `${fence} ${value} ${fence}` : `${fence}${value}${fence}`;
}

async function getModelAvailability(
  env: Env,
  log: Logger,
  traceId: string
): Promise<ModelAvailability | null> {
  try {
    const response = await signedControlPlaneFetch(
      env,
      { method: "GET", url: "https://internal/model-preferences?strict=true", traceId },
      { signal: AbortSignal.timeout(MODEL_PREFERENCES_TIMEOUT_MS) }
    );
    if (!response.ok) {
      log.warn("model_preferences.fetch_failed", { trace_id: traceId, status: response.status });
      return null;
    }
    const parsed = modelPreferencesResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      log.warn("model_preferences.invalid_response", { trace_id: traceId });
      return null;
    }
    const enabledModels = normalizeValidModels(parsed.data.enabledModels);
    if (enabledModels.length === 0) return null;
    const providerConnections = parseProviderConnections(parsed.data.providerConnections);
    return providerConnections ? { enabledModels, providerConnections } : { enabledModels };
  } catch (err) {
    log.warn("model_preferences.fetch_failed", {
      trace_id: traceId,
      error: err instanceof Error ? err : new Error(String(err)),
    });
    return null;
  }
}

/**
 * Apply `!model` / `!reasoning` flags to the configured defaults. A GitHub
 * comment always starts a new session, so the flags become that session's
 * model settings. A model override keeps the configured reasoning effort when
 * the new model supports it. An override must be enabled and, when connection
 * status is known, come from a connected provider; it is refused, not swapped.
 */
export function applyInlineModelOverrides(
  options: InlinePromptOptions,
  defaults: Omit<ModelSelection, "harness">,
  enabledModels: readonly ValidModel[],
  harness: HarnessId,
  providerConnections?: readonly ProviderConnection[]
): { ok: true; selection: Omit<ModelSelection, "harness"> } | { ok: false; message: string } {
  let model = getValidModelOrDefault(defaults.model);
  if (options.model) {
    if (!isValidModel(options.model)) {
      return { ok: false, message: `Unknown model ${inlineCode(options.model)}.` };
    }
    model = normalizeModelId(options.model) as ValidModel;
    if (!enabledModels.includes(model)) {
      return {
        ok: false,
        message: `Model ${inlineCode(model)} is not enabled. Enable it under Settings › Models.`,
      };
    }
    const notConnected = providerConnections
      ? checkModelProviderConnected(harness, model, providerConnections)
      : null;
    if (notConnected) return { ok: false, message: notConnected.message };
  }

  if (options.reasoningEffort) {
    if (!isValidHarnessReasoningEffort(harness, model, options.reasoningEffort)) {
      const efforts = getHarnessReasoningConfig(harness, model)?.efforts;
      const suffix = efforts?.length
        ? ` Supported values: ${efforts.map(inlineCode).join(", ")}.`
        : " This model does not support reasoning controls.";
      return {
        ok: false,
        message: `Reasoning effort ${inlineCode(options.reasoningEffort)} is not valid for ${inlineCode(model)}.${suffix}`,
      };
    }
    return { ok: true, selection: { model, reasoningEffort: options.reasoningEffort } };
  }

  // Keep recognized configured efforts for launch admission to validate against
  // the resolved harness; malformed values retain the existing null fallback.
  const configuredEffort = defaults.reasoningEffort;
  const reasoningEffort =
    configuredEffort &&
    (options.model
      ? isValidHarnessReasoningEffort(harness, model, configuredEffort)
      : HARNESS_IDS.some((candidate) =>
          isValidHarnessReasoningEffort(candidate, model, configuredEffort)
        ))
      ? configuredEffort
      : null;
  return { ok: true, selection: { model, reasoningEffort } };
}

/** Why no model could be chosen, with what an admin must do about it. */
function noSelectableModelMessage(availability: ModelAvailability, harness: HarnessId): string {
  const { enabledModels, providerConnections = [] } = availability;
  const anyConnected = enabledModels.some(
    (model) => checkModelProviderConnected(harness, model, providerConnections) === null
  );
  return anyConnected
    ? `I couldn't start a session. No enabled model from a connected provider can run on the ${getHarnessLabel(harness)} harness. Ask an admin to connect a provider under Settings › Model Providers or change the GitHub integration harness, then try again.`
    : "I couldn't start a session because no enabled model comes from a connected provider. Ask an admin to connect a provider under Settings › Model Providers, then try again.";
}

/**
 * Resolve the model settings for a new session from the configured defaults
 * and any flags that lead the triggering comment. Check the configured harness
 * against the canonical model rather than switching harnesses at launch.
 *
 * A configured default whose provider is not connected falls back to the
 * deployment default, else the first enabled model from a connected provider
 * the harness can run. When model preferences are unreachable, the default is
 * used as configured and session admission decides.
 */
export async function resolveModelSelection(
  env: Env,
  log: Logger,
  traceId: string,
  defaults: ModelSelection,
  flags: ParseInlinePromptFlagsResult | undefined
): Promise<ModelSelectionResult> {
  if (flags && !flags.ok) {
    return { ok: false, reason: "invalid_inline_flags", message: invalidFlagsMessage(flags.error) };
  }

  // A model override needs the enabled list; without one, the list only lets an
  // unconnected default fall back, so an outage keeps the configured default.
  const availability = await getModelAvailability(env, log, traceId);
  if (!availability && flags?.options.model) {
    return {
      ok: false,
      reason: "model_preferences_unavailable",
      message: MODEL_PREFERENCES_UNAVAILABLE_MESSAGE,
    };
  }

  const harness = defaults.harness ?? DEFAULT_HARNESS;
  let resolvedDefaults = defaults;
  const providerConnections = availability?.providerConnections;
  if (
    availability &&
    providerConnections &&
    !flags?.options.model &&
    checkModelProviderConnected(
      harness,
      getValidModelOrDefault(defaults.model),
      providerConnections
    )
  ) {
    const fallback = resolveSelectableModel({
      model: defaults.model,
      fallbackModel: env.DEFAULT_MODEL,
      enabledModels: availability.enabledModels,
      providerConnections,
      harness,
    });
    if (!fallback) {
      return {
        ok: false,
        reason: "no_selectable_model",
        message: noSelectableModelMessage(availability, harness),
      };
    }
    log.info("model_selection.default_fallback", {
      trace_id: traceId,
      model: defaults.model,
      fallback_model: fallback,
    });
    // The configured effort was chosen for the configured model; keep it only if the fallback
    // supports it on this harness.
    const effort = defaults.reasoningEffort;
    resolvedDefaults = {
      ...defaults,
      model: fallback,
      reasoningEffort:
        effort && isValidHarnessReasoningEffort(harness, fallback, effort) ? effort : null,
    };
  }

  const applied = applyInlineModelOverrides(
    flags?.options ?? {},
    resolvedDefaults,
    availability?.enabledModels ?? [],
    harness,
    providerConnections
  );
  if (!applied.ok) {
    return {
      ok: false,
      reason: "invalid_inline_flags",
      message: invalidFlagsMessage(applied.message),
    };
  }

  const { selection } = applied;
  const compatibilityError = checkHarnessCompatibility(
    harness,
    selection.model,
    undefined,
    selection.reasoningEffort
  );
  if (compatibilityError) {
    return {
      ok: false,
      reason: "harness_model_incompatible",
      message: `I couldn't start a session. ${compatibilityError.message} Choose a compatible model with \`!model\`, update the default model, or change the GitHub integration harness, then try again.`,
    };
  }
  return {
    ok: true,
    selection: { ...selection, harness },
    overridden: flags ? hasInlinePromptOptions(flags.options) : false,
  };
}
