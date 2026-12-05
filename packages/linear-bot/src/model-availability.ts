/**
 * Which models a Linear delegation may start a session on: the deployment's
 * enabled models and the model providers that are connected.
 */

import { normalizeValidModels, type ValidModel } from "@open-inspect/shared/models";
import {
  parseProviderConnections,
  type ProviderConnection,
} from "@open-inspect/shared/model-providers";
import { z } from "zod";
import type { Env } from "./types";
import { signedControlPlaneFetch } from "./internal-auth";
import { createLogger } from "./logger";

const log = createLogger("model-availability");

/** A slower read takes the "unavailable" path: the resolved model is kept. */
export const MODEL_PREFERENCES_TIMEOUT_MS = 5_000;

/**
 * `providerConnections` is undefined when the control plane could not report
 * connection status; the connection filter is then skipped and session
 * admission decides.
 */
export interface ModelAvailability {
  enabledModels: ValidModel[];
  providerConnections?: ProviderConnection[];
}

const modelPreferencesResponseSchema = z.object({
  enabledModels: z.array(z.string()),
  // Parsed leniently by parseProviderConnections: absent means connection status is unknown.
  providerConnections: z.unknown().optional(),
});

/**
 * Read the enabled models and connected providers. Returns null when they are
 * unavailable; callers then keep the configured model and let session
 * admission decide, so an outage never blocks a delegation.
 */
export async function getModelAvailability(
  env: Env,
  traceId?: string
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
