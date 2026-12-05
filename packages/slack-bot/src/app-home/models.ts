import {
  getModelOptions,
  MODEL_OPTIONS,
  normalizeValidModels,
  type ValidModel,
} from "@open-inspect/shared/models";
import {
  parseProviderConnections,
  type ProviderConnection,
} from "@open-inspect/shared/model-providers";
import {
  checkModelProviderConnected,
  resolveSelectableModel,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import type { Env } from "../types";
import { signedControlPlaneFetch } from "../internal-auth";
import { OUTBOUND_REQUEST_TIMEOUT_MS } from "../request-options";
import type { ModelOption } from "./slack-types";

// Hidden test models (noop) are listed only when the control plane reports their provider
// connected, which it does only where the noop provider is enabled.
const ALL_MODELS = getModelOptions({ includeHidden: true }).flatMap((group) =>
  group.models.map((model) => ({
    label: `${model.name} (${model.description})`,
    value: model.id,
  }))
);
const LISTED_MODELS = new Set<string>(
  MODEL_OPTIONS.flatMap((group) => group.models.map((model) => model.id))
);

export const MODEL_PREFERENCES_UNAVAILABLE_MESSAGE =
  "Model preferences are temporarily unavailable. Please try again.";

/** Reply when no enabled model comes from a connected provider; no session was created. */
export const NO_CONNECTED_PROVIDER_MESSAGE =
  "No model is available because no enabled model comes from a connected provider. Ask an admin to connect a provider under Settings › Model Providers.";

/**
 * Which models a new session may use. `providerConnections` is undefined when the
 * control plane could not report connection status; callers then skip the
 * connection filter and leave it to session admission. Whether a provider counts
 * as connected depends on the harness (`checkModelProviderConnected`).
 */
export interface ModelAvailability {
  enabledModels: ValidModel[];
  providerConnections?: ProviderConnection[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function getAuthoritativeModelAvailability(
  env: Env,
  traceId?: string
): Promise<ModelAvailability | null> {
  try {
    // A slow read is aborted and reported as unavailable, like any other failure.
    const response = await signedControlPlaneFetch(
      env,
      { method: "GET", url: "https://internal/model-preferences?strict=true", traceId },
      { signal: AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS) }
    );
    if (!response.ok) return null;
    const data = await response.json();
    if (
      !isObject(data) ||
      !Array.isArray(data.enabledModels) ||
      !data.enabledModels.every((id): id is string => typeof id === "string")
    ) {
      return null;
    }
    const enabledModels = normalizeValidModels(data.enabledModels);
    if (enabledModels.length === 0) return null;
    const providerConnections = parseProviderConnections(data.providerConnections);
    return providerConnections ? { enabledModels, providerConnections } : { enabledModels };
  } catch {
    return null;
  }
}

/** The enabled models whose provider the harness can reach, in admin order. */
export function selectableModels(
  availability: ModelAvailability,
  harness: HarnessId
): ValidModel[] {
  const { enabledModels, providerConnections } = availability;
  if (!providerConnections) return enabledModels;
  return enabledModels.filter(
    (model) => checkModelProviderConnected(harness, model, providerConnections) === null
  );
}

/**
 * The model a launch uses in place of a default (Slack or deployment) whose
 * provider is not connected: the deployment default, else the first enabled
 * model from a connected provider the harness can run. Null when none is.
 * App Home shows the same model the launcher will use.
 */
export function resolveDefaultModelFallback(
  env: Pick<Env, "DEFAULT_MODEL">,
  model: string,
  availability: ModelAvailability,
  harness: HarnessId
): ValidModel | null {
  return resolveSelectableModel({
    model,
    fallbackModel: env.DEFAULT_MODEL,
    enabledModels: availability.enabledModels,
    providerConnections: availability.providerConnections,
    harness,
  });
}

/**
 * The App Home picker options: enabled models whose provider the harness can
 * reach. Hidden models are listed only when connection status is known.
 */
export function availableModelOptions(
  availability: ModelAvailability,
  harness: HarnessId
): ModelOption[] {
  const selectable = new Set<string>(selectableModels(availability, harness));
  const known = availability.providerConnections !== undefined;
  return ALL_MODELS.filter(
    (model) => selectable.has(model.value) && (known || LISTED_MODELS.has(model.value))
  );
}
