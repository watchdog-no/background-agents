import {
  SUBSCRIPTION_PROVIDER_IDS,
  isKeylessSubscriptionProvider,
  type ProviderAuthMode,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { getModelProvider, type ModelProviderId } from "@open-inspect/shared/model-providers";
import type { HarnessId } from "@open-inspect/shared/harnesses";

const CONTROL_PLANE_OAUTH_KEYS = new Set([
  "OPENAI_OAUTH_REFRESH_TOKEN",
  "OPENAI_OAUTH_ACCESS_TOKEN",
  "OPENAI_OAUTH_ACCESS_TOKEN_EXPIRES_AT",
  "OPENAI_OAUTH_ACCOUNT_ID",
  "OPENAI_OAUTH_MANAGED",
  "XAI_OAUTH_REFRESH_TOKEN",
  "XAI_OAUTH_ACCESS_TOKEN",
  "XAI_OAUTH_ACCESS_TOKEN_EXPIRES_AT",
  "XAI_OAUTH_MANAGED",
  "ANTHROPIC_OAUTH_MANAGED",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GOOGLE_VERTEX_ADC_MANAGED",
  "AWS_BEDROCK_DEFAULT_CREDENTIALS_MANAGED",
]);

/**
 * Env names the Vertex and Bedrock credentials own. Only the provider store may set them: a
 * user secret of the same name never reaches the sandbox, or it would switch on that provider's
 * configuration for sessions with no connection. Only the provider-specific names are reserved,
 * never generic `AWS_*` ones: repositories use those for their own AWS work.
 */
const PROVIDER_OWNED_ENV_NAMES: ReadonlySet<string> = new Set(
  ["google-vertex", "amazon-bedrock"].flatMap(
    (id) =>
      (
        getModelProvider(id) as { apiKey?: { fields: readonly { envVar?: string }[] } } | undefined
      )?.apiKey?.fields.flatMap((field) => (field.envVar ? [field.envVar.toUpperCase()] : [])) ?? []
  )
);

interface ManagedProviderEnvOptions {
  harness?: HarnessId;
  exposedSecrets: Record<string, string>;
  providerAuthModes: Record<SubscriptionProviderId, ProviderAuthMode>;
  /**
   * Stored API-key credentials per provider, as env var name to value. Injected for providers
   * without a subscription method, and for subscription providers not bound to a connected account
   * (the default for a session without a selection).
   */
  providerApiKeyEnv?: Partial<Record<ModelProviderId, Record<string, string>>>;
  /**
   * Non-secret configuration of the connected account per keyless provider (Google Vertex AI in
   * Application Default Credentials mode), as env var name to value. Folded in only for providers
   * in provider_account mode; there is no token, so the sandbox supplies its own credentials.
   */
  providerAccountEnv?: Partial<Record<ModelProviderId, Record<string, string>>>;
}

/** The env var carrying a catalog provider's API key. */
function catalogApiKeyEnvVar(provider: SubscriptionProviderId): string {
  const envVar = getModelProvider(provider)?.apiKey?.fields.find((field) => field.envVar)?.envVar;
  if (!envVar) throw new Error(`Catalog provider ${provider} has no API key env var`);
  return envVar;
}

/** Provider-specific managed-auth details; the API key env var comes from the catalog. */
interface ProviderEnvConfig {
  marker: string;
  /**
   * User-secret keys stripped in provider_account mode so a stale user key or
   * gateway setting cannot shadow the managed credential. Defence in depth:
   * the platform's own key never passes through this fold.
   */
  strip: readonly string[];
}

const PROVIDER_ENV_LOCAL = {
  openai: {
    marker: "OPENAI_OAUTH_MANAGED",
    strip: [],
  },
  xai: {
    marker: "XAI_OAUTH_MANAGED",
    strip: [],
  },
  anthropic: {
    marker: "ANTHROPIC_OAUTH_MANAGED",
    strip: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"],
  },
  "google-vertex": {
    marker: "GOOGLE_VERTEX_ADC_MANAGED",
    strip: [],
  },
  "amazon-bedrock": {
    marker: "AWS_BEDROCK_DEFAULT_CREDENTIALS_MANAGED",
    strip: [],
  },
} as const satisfies Record<SubscriptionProviderId, ProviderEnvConfig>;

const PROVIDER_ENV = Object.fromEntries(
  SUBSCRIPTION_PROVIDER_IDS.map((provider) => [
    provider,
    { ...PROVIDER_ENV_LOCAL[provider], apiKey: catalogApiKeyEnvVar(provider) },
  ])
) as {
  [P in SubscriptionProviderId]: (typeof PROVIDER_ENV_LOCAL)[P] & { apiKey: string };
};

const PROVIDER_AUTH_ERROR = {
  openai:
    "No OpenAI authentication is configured for this session. Select a connected ChatGPT account, configure an OpenAI default, or connect an OpenAI API key under Settings > Model Providers, then create a new session.",
  xai: "No xAI authentication is configured for this session. Select a connected SuperGrok account, configure an xAI default, or connect an xAI API key under Settings > Model Providers, then create a new session.",
  anthropic:
    "No Anthropic authentication is configured for this session. Select a connected Claude account, configure an Anthropic default, or connect an Anthropic API key under Settings > Model Providers, then create a new session.",
  "google-vertex":
    "No Google Vertex AI authentication is configured for this session. Add a Google Vertex AI service account or keyless configuration under Settings > Model Providers, select it or make it the default, then create a new session.",
  "amazon-bedrock":
    "No Amazon Bedrock authentication is configured for this session. Add an Amazon Bedrock API key or AWS default credentials under Settings > Model Providers, select it or make it the default, then create a new session.",
} as const satisfies Record<SubscriptionProviderId, string>;

function isSubscriptionProvider(provider: string): provider is SubscriptionProviderId {
  return (SUBSCRIPTION_PROVIDER_IDS as readonly string[]).includes(provider);
}

export function getProviderAuthenticationError(
  model: string,
  sandboxEnv: Record<string, string>,
  providerAuthModes: Record<SubscriptionProviderId, ProviderAuthMode>
): { provider: SubscriptionProviderId; message: string } | null {
  const provider = model.split("/", 1)[0];
  if (!isSubscriptionProvider(provider)) return null;

  const config = PROVIDER_ENV[provider];
  const mode = providerAuthModes[provider];
  const available = Boolean(
    sandboxEnv[mode === "provider_account" ? config.marker : config.apiKey]
  );
  return available ? null : { provider, message: PROVIDER_AUTH_ERROR[provider] };
}

export function prepareManagedProviderEnv({
  harness,
  exposedSecrets,
  providerAuthModes,
  providerApiKeyEnv = {},
  providerAccountEnv = {},
}: ManagedProviderEnvOptions): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(exposedSecrets).filter(
      ([key]) =>
        !CONTROL_PLANE_OAUTH_KEYS.has(key) &&
        !PROVIDER_OWNED_ENV_NAMES.has(key.toUpperCase()) &&
        (harness !== "codex" ||
          (!key.startsWith("CODEX_") &&
            !key.startsWith("OTEL_") &&
            (!key.startsWith("OPENAI_") || key === "OPENAI_API_KEY")))
    )
  );

  for (const [provider, values] of Object.entries(providerApiKeyEnv) as [
    ModelProviderId,
    Record<string, string>,
  ][]) {
    if (isSubscriptionProvider(provider) && providerAuthModes[provider] === "provider_account")
      continue;
    Object.assign(env, values);
  }

  for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
    const config = PROVIDER_ENV[provider];
    const mode = providerAuthModes[provider];
    // A keyless account is "managed" only while its configuration is present: the marker tells the
    // runtime the provider is usable, and there is no token to fetch behind it.
    const keylessValues = isKeylessSubscriptionProvider(provider)
      ? providerAccountEnv[provider]
      : undefined;
    if (mode === "provider_account" && keylessValues) Object.assign(env, keylessValues);
    const managed =
      mode === "provider_account" &&
      (!isKeylessSubscriptionProvider(provider) || Object.keys(keylessValues ?? {}).length > 0);
    if (managed) {
      delete env[config.apiKey];
      for (const key of config.strip) delete env[key];
      for (const key of Object.keys(env)) {
        if (key.startsWith("CLAUDE_CODE_OAUTH_") && provider === "anthropic") delete env[key];
      }
      env[config.marker] = "1";
    }
  }
  return env;
}
