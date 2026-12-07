import type { ApiKeyFieldValue, ModelProviderId } from "@open-inspect/shared/model-providers";
import {
  GoogleTokenError,
  getServiceAccountAccessToken,
  parseServiceAccountJson,
} from "./google-service-account";
import {
  VERTEX_VALIDATION_MODEL,
  checkVertexServiceAccountFields,
  vertexModelUrl,
  vertexTarget,
} from "./google-vertex";

import {
  bedrockControlUrl,
  bedrockRegion,
  checkBedrockApiKeyFields,
  readCappedText,
} from "./amazon-bedrock";

export type ApiKeyValidationResult = { ok: true } | { ok: false; error: string };

export const PROVIDER_API_KEY_VALIDATION_TIMEOUT_MS = 10_000;

type Fields = Record<string, ApiKeyFieldValue>;
type ApiKeyValidator = (fields: Fields) => Promise<ApiKeyValidationResult>;

/** GET a cheap authenticated endpoint; 401/403 mean the key is wrong, other failures are not the key's fault. */
async function probe(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch
): Promise<ApiKeyValidationResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(PROVIDER_API_KEY_VALIDATION_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, error: "Could not reach the provider to verify the API key" };
  }
  if (response.ok) return { ok: true };
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: "The provider rejected this API key" };
  }
  return { ok: false, error: `The provider returned HTTP ${response.status} while verifying` };
}

function secret(fields: Fields, name: string): string | null {
  const value = fields[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function bearerValidator(
  envVar: string,
  url: string,
  headersFor: (key: string) => Record<string, string>,
  fetchImpl: typeof fetch
): ApiKeyValidator {
  return async (fields) => {
    const key = secret(fields, envVar);
    if (!key) return { ok: false, error: "API key is required" };
    return probe(url, headersFor(key), fetchImpl);
  };
}

/**
 * Vertex: the token exchange proves the key is live; one `countTokens` call (free, needs only the
 * Vertex AI User role) proves the project, the API and the role. 401/403 mean the credential or
 * its permissions are wrong; any other outcome says only that it could not be checked.
 */
function vertexValidator(fetchImpl: typeof fetch): ApiKeyValidator {
  return async (fields) => {
    const json = secret(fields, "serviceAccountJson");
    if (!json) return { ok: false, error: "Service account JSON is required" };
    const parsed = parseServiceAccountJson(json);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const target = vertexTarget(fields);
    if (!target) return { ok: false, error: "A valid project ID is required" };
    const url = vertexModelUrl(target, "google", VERTEX_VALIDATION_MODEL, "countTokens");
    if (!url) return { ok: false, error: "Could not build the Vertex AI request" };

    let accessToken: string;
    try {
      accessToken = await getServiceAccountAccessToken(parsed.key, {
        fetchImpl,
        forceRefresh: true,
      });
    } catch (e) {
      if (e instanceof GoogleTokenError) {
        if (e.kind === "rejected") {
          return { ok: false, error: "Google rejected this service account key" };
        }
        if (e.kind === "key_unusable") {
          return { ok: false, error: "The service account private key could not be used" };
        }
        if (e.kind === "http_status") {
          return {
            ok: false,
            error: `Google's token endpoint returned HTTP ${e.upstreamStatus} while verifying`,
          };
        }
      }
      return { ok: false, error: "Could not reach Google to verify the service account" };
    }
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "ping" }] }] }),
        signal: AbortSignal.timeout(PROVIDER_API_KEY_VALIDATION_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: "Could not reach Vertex AI to verify the service account" };
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { ok: true };
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        error:
          "Vertex AI rejected this service account. Check that the Vertex AI API is enabled for the project and the account has the Vertex AI User role",
      };
    }
    return { ok: false, error: `Vertex AI returned HTTP ${response.status} while verifying` };
  };
}

const BEDROCK_ERROR_BODY_MAX_BYTES = 2_048;

/** Whether a 403 is Bedrock's `AccessDeniedException` (authenticated, not permitted). Never echoed. */
async function isAccessDenied(response: Response): Promise<boolean> {
  const type = response.headers.get("x-amzn-errortype") ?? "";
  if (/^AccessDeniedException/i.test(type)) {
    await response.body?.cancel().catch(() => undefined);
    return true;
  }
  const text = await readCappedText(response, BEDROCK_ERROR_BODY_MAX_BYTES);
  return /AccessDeniedException|is not authorized to perform/i.test(text);
}

/**
 * Bedrock: `ListFoundationModels` on the control-plane endpoint of the key's region accepts the
 * bearer token and costs nothing. 401/403 mean the key (or its permissions) is wrong; anything
 * else says only that it could not be checked. Always a fresh request; the body is never read.
 */
function bedrockValidator(fetchImpl: typeof fetch): ApiKeyValidator {
  return async (fields) => {
    const key = secret(fields, "apiKey");
    if (!key) return { ok: false, error: "Bedrock API key is required" };
    const region = bedrockRegion(fields);
    const url = region && bedrockControlUrl(region, "/foundation-models");
    if (!url) return { ok: false, error: "A valid AWS region is required" };
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(PROVIDER_API_KEY_VALIDATION_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: "Could not reach Amazon Bedrock to verify the API key" };
    }
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: true };
    }
    // An authenticated key without list permission is not a rejected key: it may still invoke.
    if (response.status === 403 && (await isAccessDenied(response))) {
      return {
        ok: false,
        error: `Could not verify: this key is valid but lacks bedrock:ListFoundationModels in ${region}. It may still work for invoking models`,
      };
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        error: `Amazon Bedrock rejected this API key in ${region}. Check that it is active, belongs to this region (short-term keys do), and can call bedrock:ListFoundationModels`,
      };
    }
    return { ok: false, error: `Amazon Bedrock returned HTTP ${response.status} while verifying` };
  };
}

export function createApiKeyValidators(
  fetchImpl: typeof fetch = fetch
): Partial<Record<ModelProviderId, ApiKeyValidator>> {
  const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
  return {
    anthropic: bearerValidator(
      "ANTHROPIC_API_KEY",
      "https://api.anthropic.com/v1/models?limit=1",
      (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
      fetchImpl
    ),
    openai: bearerValidator(
      "OPENAI_API_KEY",
      "https://api.openai.com/v1/models",
      bearer,
      fetchImpl
    ),
    xai: bearerValidator("XAI_API_KEY", "https://api.x.ai/v1/models", bearer, fetchImpl),
    "google-vertex": vertexValidator(fetchImpl),
    "amazon-bedrock": bedrockValidator(fetchImpl),
    noop: async () => ({ ok: true }),
  };
}

type StructuralValidator = (fields: Fields) => string | null;

/**
 * Synchronous, offline checks of fields at save time (POST, PATCH and verify), run before any
 * network call. Only the fields given are checked, so a partial update is judged as sent.
 * Providers without an entry accept any fields the schema allows.
 */
const structuralValidators: Partial<Record<ModelProviderId, StructuralValidator>> = {
  "google-vertex": checkVertexServiceAccountFields,
  "amazon-bedrock": checkBedrockApiKeyFields,
};

/** An error message for fields that are structurally invalid for the provider, else null. */
export function validateProviderFieldsStructure(
  provider: ModelProviderId,
  fields: Fields,
  registry: Partial<Record<ModelProviderId, StructuralValidator>> = structuralValidators
): string | null {
  return registry[provider]?.(fields) ?? null;
}

const validators = createApiKeyValidators();

/** Providers without a validator are accepted as-is: there is no cheap check to make. */
export function validateProviderApiKey(
  provider: ModelProviderId,
  fields: Fields,
  registry: Partial<Record<ModelProviderId, ApiKeyValidator>> = validators
): Promise<ApiKeyValidationResult> {
  return registry[provider]?.(fields) ?? Promise.resolve({ ok: true });
}
