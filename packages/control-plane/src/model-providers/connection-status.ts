import {
  MODEL_PROVIDERS,
  getModelProvider,
  type ModelProviderDefinition,
  type ApiKeyFieldStatus,
  type ApiKeyFieldValue,
  type ModelProviderApiKeyStatus,
  providerConnectionsFromStatuses,
  type ModelProviderConnectionStatus,
  type ProviderConnection,
} from "@open-inspect/shared/model-providers";
import { isNoopProviderEnabled } from "@open-inspect/shared/models";
import {
  listConfiguredApiKeyProviders,
  listProviderApiKeysTolerant,
} from "../db/provider-api-keys";
import { describeApiKeyFields } from "./credential-identity";
import type { SqlDatabase } from "../db/sql-database";
import type { Env } from "../types";

interface ConnectionStatusEnv {
  ENABLE_NOOP_PROVIDER?: string;
}

/**
 * Read-only connection status for every catalog provider.
 *
 * Subscription accounts and global secrets are workspace-wide (neither table
 * has an owner or team scope), so the status is the same for every caller. An
 * account counts only while it is `active` and not archived; `disabled` and
 * `reconnect_required` accounts cannot serve a request. API keys live in the
 * provider store; here they are detected by provider name only, and nothing is
 * decrypted (see getModelProviderConnectionStatusesWithFields for the fields).
 */
export async function getModelProviderConnectionStatuses(
  db: SqlDatabase,
  env: ConnectionStatusEnv
): Promise<ModelProviderConnectionStatus[]> {
  const [accountRows, apiKeyProviders] = await Promise.all([
    db
      .prepare(
        `SELECT provider, COUNT(*) AS accounts FROM model_provider_accounts
         WHERE status = 'active' AND archived_at IS NULL AND auth_kind = 'subscription'
         GROUP BY provider`
      )
      .all<{ provider: string; accounts: number }>(),
    listConfiguredApiKeyProviders(db),
  ]);

  const activeAccounts = new Map(accountRows.results.map((row) => [row.provider, row.accounts]));
  const configuredApiKeys = new Set<string>(apiKeyProviders);
  const noopEnabled = isNoopProviderEnabled(env);

  return MODEL_PROVIDERS.filter((provider) => noopEnabled || provider.id !== "noop").map(
    (provider): ModelProviderConnectionStatus => {
      const accounts = activeAccounts.get(provider.id) ?? 0;
      return {
        id: provider.id,
        subscription: "subscription" in provider ? { connected: accounts > 0, accounts } : null,
        apiKey: "apiKey" in provider ? { configured: configuredApiKeys.has(provider.id) } : null,
      };
    }
  );
}

/**
 * Which credential kinds each connected provider has, for admission checks. Whether a harness can
 * use them is decided by `isProviderConnectedForHarness` (shared harnesses).
 */
export async function getProviderConnections(
  db: SqlDatabase,
  env: ConnectionStatusEnv
): Promise<ProviderConnection[]> {
  return providerConnectionsFromStatuses(await getModelProviderConnectionStatuses(db, env));
}

/** How long a session Durable Object reuses provider connections it read. */
export const PROVIDER_CONNECTIONS_CACHE_TTL_MS = 30_000;

/**
 * Provider connections read at most once per `ttlMs`, for hot paths such as prompt dispatch in a
 * session Durable Object. A failed read is not cached: the next call reads again. A connection
 * change takes up to `ttlMs` to reach a session; credentials are still resolved fresh when the
 * sandbox starts, so a provider disconnected in that window fails there instead.
 */
export function createProviderConnectionsCache(
  read: () => Promise<ProviderConnection[]>,
  options: { ttlMs?: number; now?: () => number } = {}
): () => Promise<ProviderConnection[]> {
  const ttlMs = options.ttlMs ?? PROVIDER_CONNECTIONS_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { value: ProviderConnection[]; expiresAt: number } | null = null;
  let pending: Promise<ProviderConnection[]> | null = null;
  return async () => {
    if (cached && now() < cached.expiresAt) return cached.value;
    pending ??= read()
      .then((value) => {
        cached = { value, expiresAt: now() + ttlMs };
        return value;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}

/** Secrets shorter than this reveal too much of themselves in a last-4 hint. */
const MIN_SECRET_LENGTH_FOR_LAST4 = 12;
/** Secrets shorter than this get no prefix fingerprint, only the last 4 characters. */
const MIN_SECRET_LENGTH_FOR_HINT = 24;
/** The structural prefix ("sk-ant-svc-") is at most this many characters. */
const MAX_HINT_PREFIX_LENGTH = 16;
/** Characters shown after the structural prefix, as provider consoles do ("sk-ant-svc-1YB"). */
const HINT_RANDOM_PREFIX_CHARS = 3;
/** Characters of the last-N suffix shown in a hint. */
const HINT_SUFFIX_CHARS = 4;
/** A hint must leave at least this many characters hidden. */
const MIN_HINT_HIDDEN_CHARS = 16;
/** Known key prefixes: short lowercase alphanumeric segments, each ending in "-" or "_". */
const STRUCTURAL_PREFIX = /^(?:[a-z0-9]{1,6}[-_]){1,4}/;

/**
 * A provider-console-style fingerprint, e.g. "sk-ant-svc-1YB...uQAA": the key's structural prefix
 * (short lowercase segments each ending in "-" or "_"), a few characters, and the last 4.
 * Keys without such a prefix, or too long a prefix, or that would reveal too much, get no hint.
 */
export function secretHint(value: string): string | undefined {
  if (value.length < MIN_SECRET_LENGTH_FOR_HINT) return undefined;
  const prefix = STRUCTURAL_PREFIX.exec(value)?.[0];
  if (!prefix || prefix.length > MAX_HINT_PREFIX_LENGTH) return undefined;
  const revealed = prefix.length + HINT_RANDOM_PREFIX_CHARS + HINT_SUFFIX_CHARS;
  if (value.length - revealed < MIN_HINT_HIDDEN_CHARS) return undefined;
  return `${value.slice(0, prefix.length + HINT_RANDOM_PREFIX_CHARS)}...${value.slice(-HINT_SUFFIX_CHARS)}`;
}

function fieldStatuses(
  provider: ModelProviderDefinition,
  stored: Record<string, ApiKeyFieldValue>
): Record<string, ApiKeyFieldStatus> {
  const fields: Record<string, ApiKeyFieldStatus> = {};
  const { keyIds, projectIds } = describeApiKeyFields(provider, stored);
  for (const field of provider.apiKey?.fields ?? []) {
    const value = stored[field.name];
    if (field.type === "secret") {
      const set = typeof value === "string" && value.length > 0;
      const keyId = keyIds[field.name];
      const projectId = projectIds[field.name];
      // A structured secret never gets tail fingerprints (the tail of a JSON blob is noise): it
      // shows its key id, or nothing when it has none.
      fields[field.name] = field.identity
        ? {
            kind: "secret",
            set,
            ...(set && keyId ? { keyId } : {}),
            ...(set && projectId ? { projectId } : {}),
          }
        : {
            kind: "secret",
            set,
            ...(set && value.length >= MIN_SECRET_LENGTH_FOR_LAST4
              ? { last4: value.slice(-4) }
              : {}),
            ...(set && secretHint(value) ? { hint: secretHint(value) } : {}),
          };
    } else if (value !== undefined) {
      fields[field.name] = { kind: "value", value };
    }
  }
  return fields;
}

function creatorFields(key: { createdByName: string | null; createdAt: number }) {
  return {
    ...(key.createdByName ? { createdByName: key.createdByName } : {}),
    createdAt: key.createdAt,
  };
}

async function apiKeyStatuses(
  db: SqlDatabase,
  env: Pick<Env, "PROVIDER_ACCOUNTS_ENCRYPTION_KEY" | "ENABLE_NOOP_PROVIDER">,
  provider: ModelProviderDefinition
): Promise<ModelProviderApiKeyStatus[] | undefined> {
  const keys = await listProviderApiKeysTolerant(db, env, provider.id);
  return keys.map((key) =>
    key.unreadable
      ? {
          id: key.accountId,
          displayName: key.displayName,
          isDefault: key.isDefault,
          fields: {},
          unreadable: true,
          ...creatorFields(key),
        }
      : {
          id: key.accountId,
          displayName: key.displayName,
          isDefault: key.isDefault,
          fields: fieldStatuses(provider, key.fields),
          ...creatorFields(key),
        }
  );
}

/** Status for GET /model-providers: configured API keys also report their fields (secrets masked). */
export async function getModelProviderConnectionStatusesWithFields(
  db: SqlDatabase,
  env: Pick<Env, "PROVIDER_ACCOUNTS_ENCRYPTION_KEY" | "ENABLE_NOOP_PROVIDER">
): Promise<ModelProviderConnectionStatus[]> {
  const statuses = await getModelProviderConnectionStatuses(db, env);
  return Promise.all(
    statuses.map(async (status) => {
      const provider = getModelProvider(status.id);
      if (!status.apiKey?.configured || !provider) return status;
      const keys = await apiKeyStatuses(db, env, provider);
      return keys ? { ...status, apiKey: { configured: true, keys } } : status;
    })
  );
}
