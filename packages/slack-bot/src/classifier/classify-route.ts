/**
 * The Slack classifier's model call: `POST /integrations/slack/classify` on the
 * control plane, which owns the classification model, the provider credential,
 * and the provider transport. The bot sends only the prompt.
 */

import {
  CLASSIFICATION_ROUTE_TIMEOUT_MS,
  CLASSIFY_RESPONSE_SCHEMAS,
  classificationRoutePath,
  classifyErrorResponseSchema,
  isClassifyConfigurationErrorCode,
  type ClassifyConfigurationErrorCode,
  type SlackClassificationOutput,
} from "@open-inspect/shared/classification";
import { signedControlPlaneFetch, type ControlPlaneEnv } from "../internal-auth";

/** The outcome of one classify-route call. */
export type ClassifyRouteOutcome =
  | { ok: true; output: SlackClassificationOutput; provider: string; model: string }
  /** An admin must change settings; `message` is written for them (not yet escaped). */
  | { ok: false; kind: "configuration"; code: ClassifyConfigurationErrorCode; message: string }
  /** Transient or unexpected: upstream failure, timeout, network, an older control plane, bad output. */
  | { ok: false; kind: "unavailable"; error: Error; httpStatus?: number; code?: string };

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

/** Classify a prompt through the control plane. Never throws. */
export async function requestSlackClassification(
  env: ControlPlaneEnv,
  prompt: string,
  traceId?: string
): Promise<ClassifyRouteOutcome> {
  const path = classificationRoutePath("slack");
  let response: Response;
  try {
    response = await signedControlPlaneFetch(
      env,
      {
        method: "POST",
        url: `https://internal${path}`,
        body: JSON.stringify({ prompt }),
        traceId,
      },
      {
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        signal: AbortSignal.timeout(CLASSIFICATION_ROUTE_TIMEOUT_MS),
      }
    );
  } catch (e) {
    return { ok: false, kind: "unavailable", error: e instanceof Error ? e : new Error(String(e)) };
  }

  const body = await readJson(response);

  if (!response.ok) {
    const parsedError = classifyErrorResponseSchema.safeParse(body);
    const code = parsedError.success ? parsedError.data.code : undefined;
    if (response.status === 409 && parsedError.success && isClassifyConfigurationErrorCode(code)) {
      return { ok: false, kind: "configuration", code, message: parsedError.data.error };
    }
    return {
      ok: false,
      kind: "unavailable",
      error: new Error(`Control plane POST ${path} failed with ${response.status}`),
      httpStatus: response.status,
      code,
    };
  }

  const parsed = CLASSIFY_RESPONSE_SCHEMAS.slack.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      kind: "unavailable",
      error: new Error("Invalid classify response"),
      httpStatus: response.status,
    };
  }
  // The response schema validates (and, idempotently, normalizes) `output`
  // with the shared Slack output schema.
  return {
    ok: true,
    output: parsed.data.output,
    provider: parsed.data.provider,
    model: parsed.data.model,
  };
}
