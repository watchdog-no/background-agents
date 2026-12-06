import {
  SUBSCRIPTION_PROVIDER_IDS,
  isLazySubscriptionProvider,
  type ModelProviderSelections,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import {
  getHarnessCapabilities,
  harnessSupportsProviderAuth,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import { ProviderDefaultStore } from "../db/provider-account-defaults";
import { providerApiKeyLookup } from "../db/provider-api-keys";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import type { SessionModelProviderAuthInput } from "../model-provider-accounts/provider-auth-contracts";
import type { SqlDatabase } from "../db/sql-database";
import { modelProviderAccountAdapterRegistry } from "../auth/model-provider-account-default-adapters";
import {
  ProviderAccountSelectionPolicy,
  type ProviderAccountAdapterLookup,
  type ProviderApiKeyLookup,
} from "../model-provider-accounts/selection-policy";

interface ProviderAccountResolutionStores {
  defaults: Pick<ProviderDefaultStore, "lookup">;
  accounts: Pick<ModelProviderAccountStore, "getById">;
  adapters: ProviderAccountAdapterLookup;
  /** Whether an id names an active API key of the provider. */
  apiKeys: ProviderApiKeyLookup;
}

/**
 * What a provider resolves to when nothing was selected and no default exists.
 * OpenAI and xAI keep the legacy scoped-OAuth path their plugins understand;
 * Anthropic never had one, so it falls back to the API key (the platform key
 * or a user secret), never to a placeholder.
 */
function noSelectionFallback(provider: SubscriptionProviderId): SessionModelProviderAuthInput {
  if (LEGACY_SCOPED_OAUTH_PROVIDERS.has(provider)) {
    return { provider, authMode: "legacy_scoped_oauth", selectionSource: "legacy_fallback" };
  }
  return apiKey(provider, "api_key_fallback");
}

const LEGACY_SCOPED_OAUTH_PROVIDERS: ReadonlySet<SubscriptionProviderId> = new Set([
  "openai",
  "xai",
]);

export interface ProviderAccountResolutionInput {
  explicit?: ModelProviderSelections;
  unattended: boolean;
  /**
   * The session's harness. An installation default only applies where the
   * harness can select a provider account; otherwise the provider resolves
   * to api_key (selectionSource "harness_fallback") rather than binding an
   * account the harness cannot use.
   */
  harness: HarnessId;
}

/**
 * An api_key resolution. `keyId` is the chosen key; without one the session runs on the
 * provider's default API key, recorded here so injection decrypts only that key.
 */
function apiKey(
  provider: SubscriptionProviderId,
  selectionSource: string,
  keyId?: string | null
): SessionModelProviderAuthInput {
  return {
    provider,
    authMode: "api_key",
    selectionSource,
    ...(keyId ? { apiKeyAccountId: keyId } : {}),
  };
}

async function resolveProvider(
  provider: SubscriptionProviderId,
  input: ProviderAccountResolutionInput,
  stores: ProviderAccountResolutionStores,
  policy: ProviderAccountSelectionPolicy
): Promise<SessionModelProviderAuthInput> {
  const { default: providerDefault, legacyApiKeyOnly } = await stores.defaults.lookup(provider);
  const defaultKeyId = providerDefault?.defaultApiKeyAccountId ?? null;
  // Preserve the complete routing shape without binding unreachable strict-harness accounts.
  const capabilities = getHarnessCapabilities(input.harness);
  if (
    capabilities.selectionPolicy === "strict" &&
    capabilities.providerAuth[provider] === undefined
  ) {
    return apiKey(provider, "harness_fallback", defaultKeyId);
  }
  const explicit = input.explicit?.[provider];
  if (explicit?.mode === "api_key") {
    if (explicit.accountId === undefined) return apiKey(provider, "explicit", defaultKeyId);
    await policy.validateApiKeyUse(
      { provider, harness: input.harness },
      explicit.accountId,
      "Selected"
    );
    return apiKey(provider, "explicit", explicit.accountId);
  }
  if (explicit?.mode === "provider_account") {
    const account = await policy.validateAccountUse(
      { provider, harness: input.harness },
      explicit.accountId,
      "Selected"
    );
    return {
      provider,
      authMode: "provider_account",
      providerAccountId: account.id,
      selectionSource: "explicit",
    };
  }

  if (!providerDefault) {
    // A strict harness has no legacy scoped-OAuth path; with nothing selected it
    // runs on the API key (platform key or user secret), as Anthropic does.
    if (capabilities.selectionPolicy === "strict") return apiKey(provider, "api_key_fallback");
    return noSelectionFallback(provider);
  }
  // A legacy default whose unattended policy was the API key keeps that meaning until converted:
  // unattended sessions use the default key (none stored: the API-key path), never the subscription.
  if (input.unattended && legacyApiKeyOnly) {
    return apiKey(provider, "unattended_policy", defaultKeyId);
  }
  const defaultSource = input.unattended ? "unattended_policy" : "installation_default";
  // A default connection that is an API key is also the default API key.
  if (providerDefault.providerAccountId === defaultKeyId) {
    return apiKey(provider, defaultSource, defaultKeyId);
  }
  if (!harnessSupportsProviderAuth(input.harness, provider, "provider_account")) {
    return apiKey(provider, "harness_fallback", defaultKeyId);
  }

  const account = await policy.validateAccountUse(
    { provider, harness: input.harness },
    providerDefault.providerAccountId,
    "Default"
  );
  return {
    provider,
    authMode: "provider_account",
    providerAccountId: account.id,
    selectionSource: defaultSource,
  };
}

export async function resolveProviderAccountSelections(
  input: ProviderAccountResolutionInput,
  stores: ProviderAccountResolutionStores
): Promise<SessionModelProviderAuthInput[]> {
  const policy = new ProviderAccountSelectionPolicy(
    stores.accounts,
    stores.adapters,
    stores.apiKeys
  );
  const resolved = await Promise.all(
    SUBSCRIPTION_PROVIDER_IDS.map((provider) => resolveProvider(provider, input, stores, policy))
  );
  return resolved.filter((auth) => !isNoOpLazyProviderAuth(auth, input));
}

/**
 * A lazy provider's snapshot row is written only for an explicit selection: a
 * provider_account pin (explicit or the installation default) or an api_key
 * with an explicitly pinned key. Anything else is the default and stays
 * absent, resolved at use time. So, unlike the eager providers whose default
 * key is frozen into the row, an unpinned lazy session follows whichever
 * default credential is current when its sandbox starts; explicit pins stay
 * frozen.
 */
function isNoOpLazyProviderAuth(
  auth: SessionModelProviderAuthInput,
  input: ProviderAccountResolutionInput
): boolean {
  if (!isLazySubscriptionProvider(auth.provider)) return false;
  if (auth.authMode === "provider_account") return false;
  const explicit = input.explicit?.[auth.provider];
  return !(explicit?.mode === "api_key" && explicit.accountId !== undefined);
}

export function resolveSessionProviderAuth(
  db: SqlDatabase,
  input: ProviderAccountResolutionInput
): Promise<SessionModelProviderAuthInput[]> {
  return resolveProviderAccountSelections(input, {
    defaults: new ProviderDefaultStore(db),
    accounts: new ModelProviderAccountStore(db),
    adapters: modelProviderAccountAdapterRegistry,
    apiKeys: providerApiKeyLookup(db),
  });
}
