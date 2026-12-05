import { MODEL_PROVIDER_ACCOUNT_ID_PATTERN } from "@open-inspect/shared/types/provider-accounts";
import type {
  ModelProviderAccount,
  ModelProviderAccountStore,
} from "../db/model-provider-accounts";
import type { ModelProviderId as CatalogProviderId } from "@open-inspect/shared/model-providers";
import type { ModelProviderId } from "./provider-auth-contracts";
import type { HarnessId } from "@open-inspect/shared/harnesses";
import { providerAccountIneligibility } from "./account-lifecycle-policy";

type ProviderAccountPolicyStatus = 400 | 404 | 409;

export interface ProviderAccountAdapterLookup {
  get(provider: ModelProviderId): object | undefined;
}

/**
 * Where a connection would be used. Every use check takes one, so an access policy (for example
 * credentials restricted to a team, or owned by a user) can read more of it here without
 * touching callers; `harness` and the actor are optional until such a policy needs them.
 */
export interface ConnectionUseContext<P extends CatalogProviderId = CatalogProviderId> {
  provider: P;
  harness?: HarnessId;
}

/** The provider's stored API keys, by id only. */
export interface ProviderApiKeyLookup {
  /** Whether an id names an active API key of the provider. */
  exists(provider: CatalogProviderId, keyId: string): Promise<boolean>;
  /** Whether the provider has any active API key. */
  hasAny(provider: CatalogProviderId): Promise<boolean>;
}

type ConnectionSource = "Selected" | "Default";

export class ProviderAccountSelectionPolicyError extends Error {
  constructor(
    message: string,
    readonly status: ProviderAccountPolicyStatus
  ) {
    super(message);
  }
}

export class ProviderAccountSelectionPolicy {
  constructor(
    private readonly accounts: Pick<ModelProviderAccountStore, "getById">,
    private readonly adapters: ProviderAccountAdapterLookup,
    private readonly apiKeys?: ProviderApiKeyLookup
  ) {}

  /**
   * The single check that a connection id may be used where `context` says. `kind` is what the
   * caller expects (an explicit pin knows; a default may be either). A deleted, archived or
   * disabled connection is refused, never replaced by another one.
   */
  async validateConnection(
    context: ConnectionUseContext,
    connectionId: string,
    options: { source: ConnectionSource; kind?: "api_key" | "subscription" }
  ): Promise<{ kind: "api_key" } | { kind: "subscription"; account: ModelProviderAccount }> {
    const subscriptionProvider = context.provider as ModelProviderId;
    this.assertIdShape(connectionId, options.source);
    const isKey =
      options.kind === "api_key" ||
      (options.kind === undefined &&
        (await this.apiKeys?.exists(context.provider, connectionId)) === true);
    if (isKey) {
      await this.validateApiKeyUse(context, connectionId, options.source);
      return { kind: "api_key" };
    }
    return {
      kind: "subscription",
      account: await this.validateAccountUse(
        { ...context, provider: subscriptionProvider },
        connectionId,
        options.source
      ),
    };
  }

  /** An API key pin or default: it must exist and be active. */
  async validateApiKeyUse(
    context: ConnectionUseContext,
    keyId: string,
    source: ConnectionSource
  ): Promise<void> {
    this.assertIdShape(keyId, source);
    if (!this.apiKeys || !(await this.apiKeys.exists(context.provider, keyId))) {
      throw new ProviderAccountSelectionPolicyError(
        `${source} ${context.provider} API key was not found`,
        404
      );
    }
  }

  /**
   * An API key selection that names no key: sessions run on the provider's default API key, the
   * only API-key credential they get (provider keys come only from the provider store). Refused
   * when the provider has no API key, so it fails here instead of at every session launch.
   */
  async validateKeylessApiKeyUse(
    context: ConnectionUseContext,
    source: ConnectionSource
  ): Promise<void> {
    if (!this.apiKeys || !(await this.apiKeys.hasAny(context.provider))) {
      throw new ProviderAccountSelectionPolicyError(
        `${source} ${context.provider} authentication is an API key, but no ${context.provider} API key is connected`,
        409
      );
    }
  }

  /** A subscription account pin or default: it must exist and be usable. */
  validateAccountUse(
    context: ConnectionUseContext<ModelProviderId>,
    accountId: string,
    source: ConnectionSource
  ): Promise<ModelProviderAccount> {
    this.assertIdShape(accountId, source);
    return this.validateActiveAccount(context.provider, accountId, source);
  }

  validateSelection(provider: ModelProviderId, accountId: string): Promise<ModelProviderAccount> {
    return this.validateAccountUse({ provider }, accountId, "Selected");
  }

  validateDefault(provider: ModelProviderId, accountId: string): Promise<ModelProviderAccount> {
    return this.validateAccountUse({ provider }, accountId, "Default");
  }

  private assertIdShape(id: string, source: ConnectionSource): void {
    if (!MODEL_PROVIDER_ACCOUNT_ID_PATTERN.test(id)) {
      throw new ProviderAccountSelectionPolicyError(
        `${source} provider account ID is invalid`,
        400
      );
    }
  }

  private async validateActiveAccount(
    provider: ModelProviderId,
    providerAccountId: string,
    source: ConnectionSource
  ): Promise<ModelProviderAccount> {
    if (!this.adapters.get(provider)) {
      throw new ProviderAccountSelectionPolicyError(
        `${provider} provider account adapter is unavailable`,
        409
      );
    }

    const account = await this.accounts.getById(providerAccountId);
    if (!account) {
      throw new ProviderAccountSelectionPolicyError(
        `${source} ${provider} provider account was not found`,
        404
      );
    }
    if (account.provider !== provider) {
      throw new ProviderAccountSelectionPolicyError(
        `${source} provider account does not belong to ${provider}`,
        400
      );
    }
    if (providerAccountIneligibility(account, "active_use")) {
      throw new ProviderAccountSelectionPolicyError(
        `${source} ${provider} provider account is unavailable`,
        409
      );
    }
    return account;
  }
}
