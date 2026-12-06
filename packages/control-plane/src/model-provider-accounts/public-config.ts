import type { ModelProviderAccount } from "../db/model-provider-accounts";
import type { ProviderCredentialStore } from "../db/provider-account-credentials";
import type { ModelProviderAccountAdapterRegistry } from "../auth/model-provider-account-adapters";

/**
 * Add the non-secret configuration of keyless accounts (`config`) to account responses so the
 * settings page can edit them. Accounts whose adapter holds tokens pass through untouched, and an
 * unreadable credential just yields no `config`: the account is still listed.
 */
export async function attachPublicConfig(
  accounts: readonly ModelProviderAccount[],
  credentials: Pick<ProviderCredentialStore, "readCredentialState">,
  adapters: ModelProviderAccountAdapterRegistry
): Promise<ModelProviderAccount[]> {
  return Promise.all(
    accounts.map(async (account) => {
      const adapter = adapters.get(account.provider);
      if (!adapter?.publicConfig || account.archivedAt !== null) return account;
      try {
        const state = await credentials.readCredentialState(account.id, account.provider);
        if (!state) return account;
        const credential = adapter.parseCredential(state.payload, state.credentialSchemaVersion);
        return { ...account, config: adapter.publicConfig(credential) };
      } catch {
        return account;
      }
    })
  );
}
