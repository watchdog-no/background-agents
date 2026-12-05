import { useCallback } from "react";
import useSWR, { mutate, useSWRConfig } from "swr";
import { z } from "zod";
import {
  modelProviderConnectionStatusSchema,
  migrationReportSchema,
  type ApiKeyFieldValue,
  type MigrationReport,
  type ModelProviderConnectionStatus,
  type ModelProviderId,
} from "@open-inspect/shared/model-providers";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { MODEL_PREFERENCES_KEY } from "@/hooks/use-enabled-models";
import { browserApiFetch, type BrowserApiPath } from "@/lib/browser-api-fetch";

const MODEL_PROVIDERS_KEY = "/api/model-providers";

const modelProvidersResponseSchema = z.object({
  providers: z.array(modelProviderConnectionStatusSchema),
});
const providerResponseSchema = z.object({ provider: modelProviderConnectionStatusSchema });
const verifyResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const errorResponseSchema = z.object({ error: z.string() });

export type ApiKeyFields = Record<string, ApiKeyFieldValue>;
export type ApiKeyVerification = z.infer<typeof verifyResponseSchema>;

export class ModelProviderRequestError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "ModelProviderRequestError";
  }
}

async function request(
  path: BrowserApiPath,
  init?: { method?: string; body?: unknown }
): Promise<Response> {
  const response = await browserApiFetch(path, {
    method: init?.method,
    headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!response.ok) {
    const parsed = errorResponseSchema.safeParse(await response.json().catch(() => null));
    throw new ModelProviderRequestError(
      parsed.success ? parsed.data.error : "Model provider request failed",
      response.status
    );
  }
  return response;
}

async function requestJson<T>(
  path: BrowserApiPath,
  schema: z.ZodType<T>,
  init?: { method?: string; body?: unknown }
): Promise<T> {
  const parsed = schema.safeParse(await (await request(path, init)).json().catch(() => null));
  if (!parsed.success) throw new Error("Invalid model provider response");
  return parsed.data;
}

function apiKeysPath(provider: ModelProviderId, suffix = ""): BrowserApiPath {
  return `/api/model-providers/${encodeURIComponent(provider)}/api-keys${suffix}`;
}

function apiKeyPath(provider: ModelProviderId, keyId: string, suffix = ""): BrowserApiPath {
  return apiKeysPath(provider, `/${encodeURIComponent(keyId)}${suffix}`);
}

const createResponseSchema = z.object({
  provider: modelProviderConnectionStatusSchema,
  keyId: z.string().min(1),
});

/** Connection status of every provider the server exposes, in server order. */
export function useModelProviders() {
  const { hasPermission } = useCurrentUserAuthorization();
  const canRead = hasPermission("provider_accounts.read");
  const result = useSWR(canRead ? MODEL_PROVIDERS_KEY : null, async (path: BrowserApiPath) => {
    return (await requestJson(path, modelProvidersResponseSchema)).providers;
  });
  const { mutate: mutateStatuses } = result;
  const { mutate: mutateCache } = useSWRConfig();
  // Connection changes also change which models are selectable, which every model picker reads
  // from the model preferences' `providerConnections`; refresh both.
  const refresh = useCallback(async () => {
    const [statuses] = await Promise.all([mutateStatuses(), mutateCache(MODEL_PREFERENCES_KEY)]);
    return statuses;
  }, [mutateCache, mutateStatuses]);
  return {
    providers: (result.data ?? []) as ModelProviderConnectionStatus[],
    loading: result.isLoading,
    error: result.error,
    refresh,
  };
}

/** Adds an API key as its own connection; `displayName` defaults to "API key", "API key 2", ... */
export async function addProviderApiKey(
  provider: ModelProviderId,
  fields: ApiKeyFields,
  displayName?: string
) {
  return requestJson(apiKeysPath(provider), createResponseSchema, {
    method: "POST",
    body: displayName === undefined ? { fields } : { fields, displayName },
  });
}

/** Updates one key; secrets omitted from `fields` keep their stored values. */
export async function updateProviderApiKey(
  provider: ModelProviderId,
  keyId: string,
  fields: ApiKeyFields
) {
  return (
    await requestJson(apiKeyPath(provider, keyId), providerResponseSchema, {
      method: "PATCH",
      body: { fields },
    })
  ).provider;
}

/** Renames one key without touching its credential. */
export async function renameProviderApiKey(
  provider: ModelProviderId,
  keyId: string,
  displayName: string
) {
  return (
    await requestJson(apiKeyPath(provider, keyId), providerResponseSchema, {
      method: "PATCH",
      body: { displayName },
    })
  ).provider;
}

export async function removeProviderApiKey(
  provider: ModelProviderId,
  keyId: string
): Promise<void> {
  const response = await request(apiKeyPath(provider, keyId), { method: "DELETE" });
  if (response.status !== 204) throw new Error("Invalid model provider response");
}

/**
 * Verifies a stored key (with `fields` as unsaved edits over it), or, without a `keyId`, a
 * complete unsaved key.
 */
export async function verifyProviderApiKey(
  provider: ModelProviderId,
  options: { keyId?: string; fields?: ApiKeyFields }
): Promise<ApiKeyVerification> {
  const path =
    options.keyId === undefined
      ? apiKeysPath(provider, "/verify")
      : apiKeyPath(provider, options.keyId, "/verify");
  return requestJson(path, verifyResponseSchema, {
    method: "POST",
    body: options.fields ? { fields: options.fields } : {},
  });
}

/**
 * Runs the one-time move of provider API keys from scoped secrets into Model Providers, or with
 * `dryRun` only reports what it would do. A real run refreshes the shared provider status.
 */
export async function migrateProviderSecrets(options: {
  dryRun: boolean;
}): Promise<MigrationReport> {
  const report = await requestJson(
    `/api/admin/model-providers/migrate-secrets${options.dryRun ? "?dryRun=true" : ""}`,
    migrationReportSchema,
    { method: "POST" }
  );
  if (!options.dryRun) {
    await Promise.all([mutate(MODEL_PROVIDERS_KEY), mutate(MODEL_PREFERENCES_KEY)]);
  }
  return report;
}
