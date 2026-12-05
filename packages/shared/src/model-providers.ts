/**
 * Model provider catalog: the single description of every provider a model can
 * run on, how it connects (subscription and/or API key) and which model-ID
 * prefixes belong to it.
 *
 * This module must not import models.ts or types/provider-accounts.ts (both
 * depend on it); it may import only zod.
 */

import { z } from "zod";

export type ModelProviderId =
  | "anthropic"
  | "openai"
  | "xai"
  | "opencode"
  | "opencode-go"
  | "deepseek"
  | "zai-coding-plan"
  | "kimi-code-plan-global"
  | "amazon-bedrock"
  | "google-vertex"
  | "noop";

export type CredentialField = {
  name: string;
  label: string;
  optional?: boolean;
  help?: string;
  /** Set when the value is injected as an env var; otherwise the runtime config builder reads it. */
  envVar?: string;
} & (
  | { type: "secret"; multiline?: boolean }
  | { type: "text"; placeholder?: string }
  | { type: "select"; options: string[]; default?: string; allowCustom?: boolean }
  | { type: "keyValueList"; keyPattern?: string; maxEntries?: number }
);

export interface ModelProviderDefinition {
  id: ModelProviderId;
  displayName: string;
  subscription?: {
    kind: "device_authorization" | "authorization_code";
    /** Where the user manages the subscription on the provider's own site. */
    manageUrl?: string;
  };
  apiKey?: {
    fields: CredentialField[];
    /** Where the user creates and manages API keys on the provider's own site. */
    consoleUrl?: string;
  };
  /** Model-ID prefixes (including the trailing "/"-less provider segment), usually just the id. */
  modelIdPrefixes: string[];
  /** Shown only when the noop provider is enabled (see isNoopProviderEnabled in models.ts). */
  hidden?: boolean;
}

function apiKeyField(
  envVar: string,
  consoleUrl?: string
): { fields: CredentialField[]; consoleUrl?: string } {
  return {
    fields: [{ name: envVar, label: "API key", type: "secret", envVar }],
    ...(consoleUrl ? { consoleUrl } : {}),
  };
}

/**
 * TODO(release): every `manageUrl` and `consoleUrl` below is unverified and
 * must be checked against the provider's current site before release.
 *
 * Order is the order providers are listed in; subscription providers keep their historical order. */
export const MODEL_PROVIDERS = [
  {
    id: "openai",
    displayName: "OpenAI",
    subscription: {
      kind: "device_authorization",
      manageUrl: "https://chatgpt.com/#settings/Account",
    },
    apiKey: apiKeyField("OPENAI_API_KEY", "https://platform.openai.com/api-keys"),
    modelIdPrefixes: ["openai"],
  },
  {
    id: "xai",
    displayName: "xAI",
    subscription: { kind: "device_authorization", manageUrl: "https://grok.com" },
    apiKey: apiKeyField("XAI_API_KEY", "https://console.x.ai"),
    modelIdPrefixes: ["xai"],
  },
  {
    id: "anthropic",
    displayName: "Anthropic",
    subscription: {
      kind: "authorization_code",
      manageUrl: "https://claude.ai/settings/billing",
    },
    apiKey: apiKeyField("ANTHROPIC_API_KEY", "https://console.anthropic.com/settings/keys"),
    modelIdPrefixes: ["anthropic"],
  },
  {
    id: "opencode",
    displayName: "OpenCode Zen",
    apiKey: apiKeyField("OPENCODE_API_KEY", "https://opencode.ai"),
    modelIdPrefixes: ["opencode"],
  },
  {
    id: "opencode-go",
    displayName: "OpenCode Go",
    // OpenCode Zen and Go share one account key.
    apiKey: apiKeyField("OPENCODE_API_KEY", "https://opencode.ai"),
    modelIdPrefixes: ["opencode-go"],
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    apiKey: apiKeyField("DEEPSEEK_API_KEY", "https://platform.deepseek.com/api_keys"),
    modelIdPrefixes: ["deepseek"],
  },
  {
    id: "zai-coding-plan",
    displayName: "Z.AI Coding Plan",
    apiKey: apiKeyField("ZHIPU_API_KEY", "https://z.ai/manage-apikey/apikey-list"),
    modelIdPrefixes: ["zai-coding-plan"],
  },
  {
    id: "kimi-code-plan-global",
    displayName: "Kimi Coding Plan",
    apiKey: apiKeyField("KIMI_API_KEY", "https://www.kimi.com/code/console"),
    modelIdPrefixes: ["kimi-code-plan-global"],
  },
  {
    id: "noop",
    displayName: "Noop (test)",
    // One field of every type, so the Connect API key dialog can be built and tested against them.
    apiKey: {
      fields: [
        { name: "NOOP_API_KEY", label: "API key", type: "secret", envVar: "NOOP_API_KEY" },
        { name: "project", label: "Project", type: "text", optional: true },
        {
          name: "region",
          label: "Region",
          type: "select",
          options: ["local", "test"],
          default: "local",
          allowCustom: true,
          optional: true,
        },
        { name: "labels", label: "Labels", type: "keyValueList", optional: true },
      ],
    },
    modelIdPrefixes: ["noop"],
    hidden: true,
  },
] as const satisfies readonly ModelProviderDefinition[];

const PROVIDERS_BY_ID = new Map<string, ModelProviderDefinition>(
  MODEL_PROVIDERS.map((provider) => [provider.id, provider])
);

/** Catalog definition for a provider, or undefined for ids with no catalog entry yet. */
export function getModelProvider(id: string): ModelProviderDefinition | undefined {
  return PROVIDERS_BY_ID.get(id);
}

/**
 * Provider that owns a model ID, matched on the segment before the first "/"
 * against modelIdPrefixes. Does not normalize legacy bare IDs.
 */
export function getProviderForModelId(modelId: string): ModelProviderDefinition | undefined {
  const slash = modelId.indexOf("/");
  if (slash <= 0) return undefined;
  const prefix = modelId.slice(0, slash);
  return MODEL_PROVIDERS.find((provider) =>
    (provider.modelIdPrefixes as readonly string[]).includes(prefix)
  );
}

/** Ids of catalog providers that have a subscription connection method, in catalog order. */
export type SubscriptionCatalogProviderId = Extract<
  (typeof MODEL_PROVIDERS)[number],
  { subscription: unknown }
>["id"];

/** A stored API-key field value: a string, or a key/value map for `keyValueList` fields. */
export type ApiKeyFieldValue = string | Record<string, string>;

export type ApiKeyFieldStatus =
  // Secrets are never returned. `hint` is a provider-style fingerprint ("sk-ant-svc-1YB...uQAA")
  // when the key has a recognisable prefix; `last4` alone otherwise.
  | { kind: "secret"; set: boolean; last4?: string; hint?: string }
  | { kind: "value"; value: ApiKeyFieldValue }; // non-secret fields are returned for editing

/** Connection state of one provider, as reported by `GET /model-providers`. */
export interface ModelProviderConnectionStatus {
  id: ModelProviderId;
  subscription: { connected: boolean; accounts: number } | null; // null when the provider has no subscription method
  /** null when the provider has no apiKey method; `keys` only for callers allowed to read them. */
  apiKey: {
    configured: boolean;
    keys?: ModelProviderApiKeyStatus[];
  } | null;
}

/** One stored API key of a provider, oldest first. */
export interface ModelProviderApiKeyStatus {
  id: string;
  displayName: string;
  /** The provider's default API key. */
  isDefault: boolean;
  fields: Record<string, ApiKeyFieldStatus>;
  /** The stored key could not be decrypted; it can only be deleted. */
  unreadable?: boolean;
}

const apiKeyFieldValueSchema = z.union([z.string(), z.record(z.string(), z.string())]);
const apiKeyFieldStatusSchema = z.union([
  z.object({
    kind: z.literal("secret"),
    set: z.boolean(),
    last4: z.string().optional(),
    hint: z.string().optional(),
  }),
  z.object({ kind: z.literal("value"), value: apiKeyFieldValueSchema }),
]);

const modelProviderApiKeyStatusSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  isDefault: z.boolean(),
  fields: z.record(z.string(), apiKeyFieldStatusSchema),
  unreadable: z.boolean().optional(),
});

export const modelProviderIdSchema = z.enum(
  MODEL_PROVIDERS.map((provider) => provider.id) as [ModelProviderId, ...ModelProviderId[]]
);

/** A scope a provider API key secret was defined at, safe to return from the API. */
export interface MigrationScopeRef {
  kind: "global" | "team" | "repo" | "environment";
  id?: string;
}

/** Where one env var of a migrated provider credential came from. */
export interface MigrationSource {
  envVar: string;
  scope: MigrationScopeRef;
}

/** An env var with differing values across scopes and no global value to prefer. */
export interface MigrationConflict {
  provider: ModelProviderId;
  envVar: string;
  scopes: MigrationScopeRef[];
}

/** Why a provider was left out of the migration. */
export type MigrationSkipReason =
  "already_configured" | "incomplete" | "write_failed" | "decrypt_failed";

export interface MigrationSkip {
  provider: ModelProviderId;
  reason: MigrationSkipReason;
}

/**
 * What happened to a provider's global legacy OAuth secrets (`OPENAI_OAUTH_*`, `XAI_OAUTH_*`):
 * - `migrated`: connected as a subscription account (or would be, in a dry run); the secrets are
 *   deleted
 * - `already_connected`: the provider already has an active subscription account; left alone
 * - `incomplete`: no OpenAI account id to bind (`OPENAI_OAUTH_ACCOUNT_ID` or the access token)
 * - `decrypt_failed`: the refresh token could not be read
 * - `connect_failed`: the provider refused the refresh token, or the account could not be saved
 */
export type LegacyOAuthMigrationOutcome =
  "migrated" | "already_connected" | "incomplete" | "decrypt_failed" | "connect_failed";

export const LEGACY_OAUTH_MIGRATION_OUTCOMES = [
  "migrated",
  "already_connected",
  "incomplete",
  "decrypt_failed",
  "connect_failed",
] as const satisfies readonly LegacyOAuthMigrationOutcome[];

/** Result of `POST /admin/model-providers/migrate-secrets`. Never carries secret values. */
export interface MigrationReport {
  dryRun: boolean;
  migrated: Array<{ provider: ModelProviderId; sources: MigrationSource[] }>;
  skipped: MigrationSkip[];
  conflicts: MigrationConflict[];
  /** Originals removed, or that would be removed in a dry run. */
  deleted: Array<{ scope: MigrationScopeRef; key: string }>;
  /** Scoped values that differ from the migrated one; kept, and ignored at runtime. */
  leftovers: Array<{ scope: MigrationScopeRef; key: string }>;
  /** Global legacy OAuth secrets turned into subscription accounts, per provider found. */
  subscriptions?: Array<{ provider: ModelProviderId; outcome: LegacyOAuthMigrationOutcome }>;
}

const migrationScopeRefSchema = z.object({
  kind: z.enum(["global", "team", "repo", "environment"]),
  id: z.string().optional(),
});

export const migrationReportSchema: z.ZodType<MigrationReport> = z.object({
  dryRun: z.boolean(),
  migrated: z.array(
    z.object({
      provider: modelProviderIdSchema,
      sources: z.array(z.object({ envVar: z.string(), scope: migrationScopeRefSchema })),
    })
  ),
  skipped: z.array(
    z.object({
      provider: modelProviderIdSchema,
      reason: z.enum(["already_configured", "incomplete", "write_failed", "decrypt_failed"]),
    })
  ),
  conflicts: z.array(
    z.object({
      provider: modelProviderIdSchema,
      envVar: z.string(),
      scopes: z.array(migrationScopeRefSchema),
    })
  ),
  deleted: z.array(z.object({ scope: migrationScopeRefSchema, key: z.string() })),
  leftovers: z.array(z.object({ scope: migrationScopeRefSchema, key: z.string() })),
  subscriptions: z
    .array(
      z.object({
        provider: modelProviderIdSchema,
        outcome: z.enum(LEGACY_OAUTH_MIGRATION_OUTCOMES),
      })
    )
    .optional(),
});

export const modelProviderConnectionStatusSchema = z.object({
  id: z.enum(
    MODEL_PROVIDERS.map((provider) => provider.id) as [ModelProviderId, ...ModelProviderId[]]
  ),
  subscription: z
    .object({ connected: z.boolean(), accounts: z.number().int().nonnegative() })
    .nullable(),
  apiKey: z
    .object({
      configured: z.boolean(),
      keys: z.array(modelProviderApiKeyStatusSchema).optional(),
    })
    .nullable(),
});

/** GCP label rule, the default for `keyValueList` keys. */
export const DEFAULT_KEY_VALUE_LIST_KEY_PATTERN = "^[a-z][a-z0-9_-]{0,62}$";
export const DEFAULT_KEY_VALUE_LIST_MAX_ENTRIES = 64;
export const KEY_VALUE_LIST_MAX_VALUE_LENGTH = 63;

function fieldValueSchema(field: CredentialField): z.ZodType<ApiKeyFieldValue> {
  switch (field.type) {
    case "secret":
    case "text":
      return z.string().min(1);
    case "select": {
      const options = field.options;
      const nonEmpty = z.string().min(1);
      return field.allowCustom
        ? nonEmpty
        : nonEmpty.refine((value) => options.includes(value), {
            message: `Must be one of: ${options.join(", ")}`,
          });
    }
    case "keyValueList": {
      const keyPattern = new RegExp(field.keyPattern ?? DEFAULT_KEY_VALUE_LIST_KEY_PATTERN);
      const maxEntries = field.maxEntries ?? DEFAULT_KEY_VALUE_LIST_MAX_ENTRIES;
      return z
        .record(z.string(), z.string().max(KEY_VALUE_LIST_MAX_VALUE_LENGTH))
        .superRefine((entries, context) => {
          const keys = Object.keys(entries);
          if (keys.length > maxEntries) {
            context.addIssue({ code: "custom", message: `At most ${maxEntries} entries allowed` });
          }
          for (const key of keys) {
            if (!keyPattern.test(key)) {
              context.addIssue({ code: "custom", message: `Invalid key: ${key}` });
            }
          }
        });
    }
  }
}

/**
 * Validation for an API-key connection's fields, built from the provider's
 * CredentialField list. "replace" requires every non-optional field; "merge"
 * (PATCH) makes every field optional. Unknown field names are rejected. An
 * empty string on an optional non-secret field is accepted and means "clear
 * it" (treated as absent in "replace"); elsewhere it is invalid.
 */
export function apiKeyFieldsSchema(
  provider: ModelProviderDefinition,
  mode: "replace" | "merge"
): z.ZodType<Record<string, ApiKeyFieldValue>> {
  const shape: Record<string, z.ZodType<ApiKeyFieldValue>> = {};
  for (const field of provider.apiKey?.fields ?? []) {
    const base = fieldValueSchema(field);
    // "" on an optional non-secret field means "clear it"; secrets and required fields reject it.
    const schema =
      field.optional && field.type !== "secret"
        ? (z.union([z.literal(""), base]) as z.ZodType<ApiKeyFieldValue>)
        : base;
    shape[field.name] = (
      mode === "merge" || field.optional ? schema.optional() : schema
    ) as z.ZodType<ApiKeyFieldValue>;
  }
  return z.strictObject(shape) as unknown as z.ZodType<Record<string, ApiKeyFieldValue>>;
}

/** A provider is connected when a subscription account or an API key is available. */
export function isProviderConnected(status: ModelProviderConnectionStatus): boolean {
  return Boolean(status.subscription?.connected || status.apiKey?.configured);
}

/** Providers connected through either method, for any harness. Prefer `ProviderConnection`. */
export function connectedProviderIds(
  statuses: readonly ModelProviderConnectionStatus[]
): ModelProviderId[] {
  return statuses.filter(isProviderConnected).map((status) => status.id);
}

/**
 * How a provider can be reached right now, as returned in `providerConnections` by
 * `GET /model-preferences`: `apiKey` when a stored API key exists, `subscription` when an active
 * subscription account exists. Whether a harness can use the provider depends on which of the two
 * it accepts; check it with `isProviderConnectedForHarness` (harnesses).
 */
export interface ProviderConnection {
  id: ModelProviderId;
  apiKey: boolean;
  subscription: boolean;
}

export const providerConnectionSchema = z.object({
  id: modelProviderIdSchema,
  apiKey: z.boolean(),
  subscription: z.boolean(),
});

/** Every provider that has at least one connection, from connection statuses. */
export function providerConnectionsFromStatuses(
  statuses: readonly ModelProviderConnectionStatus[]
): ProviderConnection[] {
  return statuses.filter(isProviderConnected).map((status) => ({
    id: status.id,
    apiKey: Boolean(status.apiKey?.configured),
    subscription: Boolean(status.subscription?.connected),
  }));
}

/**
 * Parse a `providerConnections` wire value leniently: entries that are malformed or name an
 * unknown provider are dropped. Returns undefined when the value is not an array (an older
 * control plane), so callers can treat the connection status as unknown.
 */
export function parseProviderConnections(value: unknown): ProviderConnection[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => {
    const parsed = providerConnectionSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/** How a stored secret is shown: its fingerprint hint, else "••••" and its last 4 characters. */
export function formatSecretFingerprint(status: ApiKeyFieldStatus | undefined): string | undefined {
  if (status?.kind !== "secret" || !status.set) return undefined;
  if (status.hint) return status.hint;
  return status.last4 ? `••••${status.last4}` : undefined;
}
