import type { ApiKeyFieldValue, ModelProviderId } from "@open-inspect/shared/model-providers";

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
    noop: async () => ({ ok: true }),
  };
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
