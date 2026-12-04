import {
  HARNESS_IDS,
  getHarnessesForProvider,
  getHarnessesForProviderAuth,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import type {
  ModelProviderConnectionStatus,
  ModelProviderId,
} from "@open-inspect/shared/model-providers";
import type { ModelProviderAccount } from "@open-inspect/shared/types/provider-accounts";

/**
 * Helpers over GET /model-providers statuses and connected accounts. Statuses that are not
 * loaded (an empty list) read as "unknown": nothing is hidden or disabled because of them.
 */

/** A provider's API key status: undefined while statuses are unknown, null when it has none. */
export function apiKeyStatusFor(
  providers: readonly ModelProviderConnectionStatus[],
  provider: ModelProviderId
): ModelProviderConnectionStatus["apiKey"] | undefined {
  return providers.length === 0
    ? undefined
    : (providers.find((status) => status.id === provider)?.apiKey ?? null);
}

function activeAccountCount(accounts: readonly ModelProviderAccount[], provider: string): number {
  return accounts.filter(
    (account) => account.provider === provider && account.status === "active" && !account.archivedAt
  ).length;
}

/**
 * Connections the harness can use for a provider: active subscription accounts it accepts, plus
 * each API key when configured. Undefined while statuses are unknown.
 */
export function usableCredentialCount(
  harness: HarnessId,
  provider: ModelProviderId,
  providers: readonly ModelProviderConnectionStatus[],
  accounts: readonly ModelProviderAccount[]
): number | undefined {
  if (providers.length === 0) return undefined;
  const status = providers.find((item) => item.id === provider);
  const accountCount = getHarnessesForProviderAuth(provider, "provider_account").includes(harness)
    ? activeAccountCount(accounts, provider)
    : 0;
  // Each readable stored key counts; a status without a key list (a caller that may not read keys)
  // counts one.
  const keyCount =
    status?.apiKey?.configured && getHarnessesForProviderAuth(provider, "api_key").includes(harness)
      ? status.apiKey.keys
        ? status.apiKey.keys.filter((key) => !key.unreadable).length
        : 1
      : 0;
  return accountCount + keyCount;
}

/**
 * Harnesses with at least one usable connection for some provider they can run, in HARNESS_IDS
 * order. Undefined while statuses are unknown.
 */
export function harnessesWithCredentials(
  providers: readonly ModelProviderConnectionStatus[],
  accounts: readonly ModelProviderAccount[]
): HarnessId[] | undefined {
  if (providers.length === 0) return undefined;
  return HARNESS_IDS.filter((harness) =>
    providers.some(
      (status) =>
        getHarnessesForProvider(status.id).includes(harness) &&
        (usableCredentialCount(harness, status.id, providers, accounts) ?? 0) > 0
    )
  );
}
