import type { ModelProviderConnectionStatus } from "@open-inspect/shared/model-providers";
import {
  modelProviderSelectionsSchema,
  SUBSCRIPTION_PROVIDER_IDS,
  type ModelProviderAccount,
  type ModelProviderAccountDefault,
  type ModelProviderSelections,
  type ProviderAuthSelection,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";

export type ProviderSelectionDrafts = ModelProviderSelections;
export const EMPTY_PROVIDER_SELECTIONS: ProviderSelectionDrafts = {};

export type InteractiveProviderRoutingIdentity = Record<
  SubscriptionProviderId,
  | { mode: "legacy_scoped_oauth" }
  // `accountId` is the chosen API key; absent means the provider's default API key.
  | { mode: "api_key"; accountId?: string }
  | {
      mode: "provider_account";
      accountId: string;
      status: ModelProviderAccount["status"] | "unavailable";
      archivedAt: number | null;
    }
>;

export function buildInteractiveProviderRoutingIdentity(
  selections: ModelProviderSelections,
  defaults: ModelProviderAccountDefault[],
  accounts: ModelProviderAccount[]
): InteractiveProviderRoutingIdentity {
  return Object.fromEntries(
    SUBSCRIPTION_PROVIDER_IDS.map((provider) => {
      const explicit = selections[provider];
      if (explicit?.mode === "api_key") {
        return [
          provider,
          { mode: "api_key", ...(explicit.accountId ? { accountId: explicit.accountId } : {}) },
        ];
      }

      const accountId =
        explicit?.mode === "provider_account"
          ? explicit.accountId
          : defaults.find((providerDefault) => providerDefault.provider === provider)
              ?.providerAccountId;
      if (!accountId) return [provider, { mode: "legacy_scoped_oauth" }];

      const account = accounts.find(
        (candidate) => candidate.id === accountId && candidate.provider === provider
      );
      // Accounts are subscription accounts only: a default that is none of them is an API key.
      if (!account && explicit === undefined) return [provider, { mode: "api_key", accountId }];
      return [
        provider,
        {
          mode: "provider_account",
          accountId,
          status: account?.status ?? "unavailable",
          archivedAt: account?.archivedAt ?? null,
        },
      ];
    })
  ) as InteractiveProviderRoutingIdentity;
}

export function parseStoredProviderSelections(
  value: string | null
): ModelProviderSelections | null {
  if (!value) return null;

  try {
    const parsed = modelProviderSelectionsSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Whether an API key pin still points at a usable key. Unknown (no statuses, or a viewer who may
 * not read the key list) counts as usable. A pin without `accountId` follows the default key.
 */
function apiKeyPinUsable(
  provider: SubscriptionProviderId,
  accountId: string | undefined,
  providers: readonly ModelProviderConnectionStatus[]
): boolean {
  const keys = providers.find((status) => status.id === provider)?.apiKey?.keys;
  if (providers.length === 0 || !keys) return true;
  const readable = keys.filter((key) => !key.unreadable);
  return accountId ? readable.some((key) => key.id === accountId) : readable.length > 0;
}

/** Whether a stored pin can still be used; the account list and key statuses decide. */
export function providerSelectionUsable(
  provider: SubscriptionProviderId,
  selection: ProviderAuthSelection,
  accounts: ModelProviderAccount[],
  providers: readonly ModelProviderConnectionStatus[] = []
): boolean {
  if (selection.mode === "api_key") {
    return apiKeyPinUsable(provider, selection.accountId, providers);
  }
  return accounts.some(
    (account) =>
      account.id === selection.accountId &&
      account.provider === provider &&
      account.status === "active" &&
      !account.archivedAt
  );
}

export function reconcileProviderSelections(
  selections: ModelProviderSelections,
  accounts: ModelProviderAccount[],
  providers: readonly ModelProviderConnectionStatus[] = []
): ModelProviderSelections {
  let changed = false;
  const next: ModelProviderSelections = {};

  for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
    const selection = selections[provider];
    if (!selection) continue;

    if (providerSelectionUsable(provider, selection, accounts, providers)) {
      next[provider] = selection;
    } else changed = true;
  }

  return changed ? next : selections;
}

export function setProviderSelection(
  selections: ProviderSelectionDrafts,
  provider: SubscriptionProviderId,
  selection: ProviderAuthSelection | undefined
): ProviderSelectionDrafts {
  if (selection) return { ...selections, [provider]: selection };
  const next = { ...selections };
  delete next[provider];
  return next;
}

/** Whether two selection sets pin the same providers to the same mode and account. */
export function sameProviderSelections(
  left: ModelProviderSelections,
  right: ModelProviderSelections
): boolean {
  return SUBSCRIPTION_PROVIDER_IDS.every((provider) => {
    const a = left[provider];
    const b = right[provider];
    if (!a || !b) return !a && !b;
    return a.mode === b.mode && (a.accountId ?? null) === (b.accountId ?? null);
  });
}
