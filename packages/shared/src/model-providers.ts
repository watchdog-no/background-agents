/**
 * Model provider catalog: the single description of every provider a model can
 * run on, how it connects (subscription and/or API key) and which model-ID
 * prefixes belong to it.
 *
 * This module must not import models.ts or types/provider-accounts.ts (both
 * depend on it or are imported by models.ts); keep it dependency-free.
 */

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
  subscription?: { kind: "device_authorization" | "authorization_code" };
  apiKey?: { fields: CredentialField[] };
  /** Model-ID prefixes (including the trailing "/"-less provider segment), usually just the id. */
  modelIdPrefixes: string[];
  /** Shown only when the noop provider is enabled (see isNoopProviderEnabled in models.ts). */
  hidden?: boolean;
}

function apiKeyField(envVar: string): { fields: CredentialField[] } {
  return {
    fields: [{ name: envVar, label: "API key", type: "secret", envVar }],
  };
}

export const MODEL_PROVIDERS = [
  {
    id: "anthropic",
    displayName: "Anthropic",
    subscription: { kind: "authorization_code" },
    apiKey: apiKeyField("ANTHROPIC_API_KEY"),
    modelIdPrefixes: ["anthropic"],
  },
  {
    id: "openai",
    displayName: "OpenAI",
    subscription: { kind: "device_authorization" },
    apiKey: apiKeyField("OPENAI_API_KEY"),
    modelIdPrefixes: ["openai"],
  },
  {
    id: "xai",
    displayName: "xAI",
    subscription: { kind: "device_authorization" },
    apiKey: apiKeyField("XAI_API_KEY"),
    modelIdPrefixes: ["xai"],
  },
  {
    id: "opencode",
    displayName: "OpenCode Zen",
    apiKey: apiKeyField("OPENCODE_API_KEY"),
    modelIdPrefixes: ["opencode"],
  },
  {
    id: "opencode-go",
    displayName: "OpenCode Go",
    // OpenCode Zen and Go share one account key.
    apiKey: apiKeyField("OPENCODE_API_KEY"),
    modelIdPrefixes: ["opencode-go"],
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    apiKey: apiKeyField("DEEPSEEK_API_KEY"),
    modelIdPrefixes: ["deepseek"],
  },
  {
    id: "zai-coding-plan",
    displayName: "Z.AI Coding Plan",
    apiKey: apiKeyField("ZHIPU_API_KEY"),
    modelIdPrefixes: ["zai-coding-plan"],
  },
  {
    id: "kimi-code-plan-global",
    displayName: "Kimi Coding Plan",
    apiKey: apiKeyField("KIMI_API_KEY"),
    modelIdPrefixes: ["kimi-code-plan-global"],
  },
  {
    id: "noop",
    displayName: "Noop (test)",
    apiKey: apiKeyField("NOOP_API_KEY"),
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
