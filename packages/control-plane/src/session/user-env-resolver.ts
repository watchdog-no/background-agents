/**
 * Resolves the user-defined environment a session's sandbox receives: decrypts
 * and folds global/team/repo/environment secrets, derives the managed-provider env
 * from the session's provider auth modes, and answers whether a model's
 * provider has usable authentication in that environment. Legacy session rows
 * that predate `repo_id` resolve it through the injected `resolveRepoId`
 * capability when the repo-scoped secrets lookup needs it.
 */

import { SessionIndexStore } from "../db/session-index";
import { GlobalSecretsStore } from "../db/global-secrets";
import { RepoSecretsStore } from "../db/repo-secrets";
import { EnvironmentSecretsStore } from "../db/environment-secrets";
import { TeamSecretsStore } from "../db/team-secrets";
import {
  auditSecretsMerge,
  mergeSecretSources,
  parseSecretsCapMode,
} from "../db/secrets-validation";
import {
  getProviderAuthenticationError as resolveProviderAuthenticationError,
  prepareManagedProviderEnv,
} from "../sandbox/managed-provider-env";
import {
  SUBSCRIPTION_PROVIDER_DISPLAY_METADATA,
  SUBSCRIPTION_PROVIDER_IDS,
  LAZY_SUBSCRIPTION_PROVIDER_IDS,
  isKeylessSubscriptionProvider,
  type SessionProviderAuthMode,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { listConfiguredApiKeyProviders, readProviderApiKey } from "../db/provider-api-keys";
import { getModelProvider, type ModelProviderId } from "@open-inspect/shared/model-providers";
import type { Env } from "../types";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import { ProviderCredentialStore } from "../db/provider-account-credentials";
import { modelProviderAccountAdapterRegistry } from "../auth/model-provider-account-default-adapters";
import { credentialFieldsToEnv } from "../model-providers/credential-env";
import type { SqlDatabase } from "../db/sql-database";
import type { Logger } from "../logger";
import { resolvePublicSessionId } from "./public-session-id";
import { buildSessionTargetSecretSources } from "./session-target-secrets";
import type { SessionRepositoryEntry } from "./repository-target";
import type { SessionCoreRepository } from "./session-core-repository";
import type { SessionRow } from "./types";

/**
 * Dependencies injected into UserEnvResolver.
 */
export interface UserEnvResolverDeps {
  db: SqlDatabase;
  sessionCoreRepository: SessionCoreRepository;
  /**
   * Resolves (and persists) the session's primary repo id for legacy rows
   * that predate `repo_id` — see `resolveSessionRepoId`. Injected as a
   * capability so this class carries no SCM-provider dependency.
   */
  resolveRepoId: (session: SessionRow) => Promise<number>;
  /** The owning Durable Object's id; the resolvePublicSessionId fallback. */
  durableObjectId: string;
  repoSecretsEncryptionKey: string;
  /** Worker env; the provider API key store decrypts with its encryption key. */
  env: Env;
  secretsCapEnforcement: string | undefined;
  /** The session-scoped logger; the composition root creates it before this class. */
  log: Logger;
}

interface UserEnvContext {
  sandboxEnv: Record<string, string>;
  providerAuthModes: Record<SubscriptionProviderId, SessionProviderAuthMode>;
  /** Bound account per provider in provider_account mode. */
  providerAccountIds: Partial<Record<SubscriptionProviderId, string>>;
  /** The API key bound at session creation, per provider in api_key mode. */
  apiKeyIds: Partial<Record<SubscriptionProviderId, string>>;
}

export class UserEnvResolver {
  private readonly db: SqlDatabase;
  private readonly sessionCoreRepository: SessionCoreRepository;
  private readonly resolveRepoId: (session: SessionRow) => Promise<number>;
  private readonly durableObjectId: string;
  private readonly repoSecretsEncryptionKey: string;
  private readonly env: Env;
  private readonly secretsCapEnforcement: string | undefined;
  private readonly log: Logger;

  constructor(deps: UserEnvResolverDeps) {
    this.db = deps.db;
    this.sessionCoreRepository = deps.sessionCoreRepository;
    this.resolveRepoId = deps.resolveRepoId;
    this.durableObjectId = deps.durableObjectId;
    this.repoSecretsEncryptionKey = deps.repoSecretsEncryptionKey;
    this.env = deps.env;
    this.secretsCapEnforcement = deps.secretsCapEnforcement;
    this.log = deps.log;
  }

  /**
   * The user-defined environment for the sandbox, or undefined when the
   * session is missing or the assembled environment is empty.
   */
  async getUserEnvVars(): Promise<Record<string, string> | undefined> {
    const context = await this.loadUserEnvContext();
    if (!context) return undefined;
    return Object.keys(context.sandboxEnv).length === 0 ? undefined : context.sandboxEnv;
  }

  /**
   * A user-facing error message when the model's provider has no usable
   * authentication in the assembled environment, or null when authenticated.
   */
  async getProviderAuthenticationError(model: string): Promise<string | null> {
    const context = await this.loadUserEnvContext();
    if (!context) return null;
    const accountIssue = await this.checkBoundAccount(model, context);
    if (accountIssue) return accountIssue;
    const issue = resolveProviderAuthenticationError(
      model,
      context.sandboxEnv,
      context.providerAuthModes
    );
    if (!issue) return null;
    this.log.error("provider_auth.unavailable", {
      event: "provider_auth.unavailable",
      provider: issue.provider,
      auth_mode: context.providerAuthModes[issue.provider],
    });
    return issue.message;
  }

  /**
   * Pre-spawn check: a session bound to a connected account that has since
   * been disabled, archived, or fenced fails the prompt in the queue, before
   * a sandbox is spawned into a credential denial.
   */
  private async checkBoundAccount(model: string, context: UserEnvContext): Promise<string | null> {
    const provider = model.split("/", 1)[0] as SubscriptionProviderId;
    const accountId = context.providerAccountIds[provider];
    if (!accountId || context.providerAuthModes[provider] !== "provider_account") return null;
    const account = await new ModelProviderAccountStore(this.db).getById(accountId);
    const subscription = SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].subscriptionName;
    if (!account || account.archivedAt !== null) {
      return `The connected ${subscription} account for this session was removed. Start a new session with another account or an API key.`;
    }
    if (account.status !== "active") {
      const state = account.status === "disabled" ? "disabled" : "needs to be reconnected";
      this.log.error("provider_auth.account_unusable", {
        event: "provider_auth.account_unusable",
        provider,
        provider_account_id: accountId,
        status: account.status,
      });
      return `The connected ${subscription} account for this session ${state}. Reconnect it in Settings, then start a new session.`;
    }
    return null;
  }

  private async loadUserEnvContext(): Promise<UserEnvContext | null> {
    const session = this.sessionCoreRepository.getSession();
    if (!session) {
      this.log.warn("Cannot load secrets: no session");
      return null;
    }

    const db = this.db;
    const sessionId = resolvePublicSessionId(session, this.durableObjectId);
    const indexStore = new SessionIndexStore(db);
    // Team ownership can change without changing the DO's launch snapshot.
    const indexedSession = await indexStore.get(sessionId);
    if (!indexedSession) throw new Error("Session index row not found");
    const providerAuth = await indexStore.getCompleteProviderAuth(sessionId);
    // A lazy provider with no snapshot row has no explicit selection: the default api_key,
    // resolved now (at sandbox start). A later default change therefore moves an unpinned
    // session, unlike the eager providers whose default key is frozen into the row.
    // Explicit pins are rows and stay frozen.
    const providerAuthModes = {
      ...Object.fromEntries(
        LAZY_SUBSCRIPTION_PROVIDER_IDS.map((provider) => [provider, "api_key"])
      ),
      ...Object.fromEntries(providerAuth.map(({ provider, authMode }) => [provider, authMode])),
    } as Record<SubscriptionProviderId, SessionProviderAuthMode>;
    const providerAccountIds = Object.fromEntries(
      providerAuth.flatMap((auth) =>
        "providerAccountId" in auth && auth.providerAccountId
          ? [[auth.provider, auth.providerAccountId]]
          : []
      )
    ) as Partial<Record<SubscriptionProviderId, string>>;

    const apiKeyIds = Object.fromEntries(
      providerAuth.flatMap((auth) =>
        "apiKeyAccountId" in auth && auth.apiKeyAccountId
          ? [[auth.provider, auth.apiKeyAccountId]]
          : []
      )
    ) as Partial<Record<SubscriptionProviderId, string>>;

    // Fail hard on secret loading — sandboxes must not silently lose secrets
    const encryptionKey = this.repoSecretsEncryptionKey;
    const globalStore = new GlobalSecretsStore(db, encryptionKey);
    const globalSecrets = await globalStore.getDecryptedSecrets();
    const teamSecrets =
      indexedSession.ownerTeamId === null
        ? {}
        : await new TeamSecretsStore(db, encryptionKey).getDecryptedSecrets(
            indexedSession.ownerTeamId
          );

    const repoStore = new RepoSecretsStore(db, encryptionKey);
    const environmentSecretsStore = new EnvironmentSecretsStore(db, encryptionKey);
    const members = this.sessionCoreRepository.getSessionRepositories();
    const sources = await buildSessionTargetSecretSources({
      environmentId: session.environment_id,
      globalSecrets,
      teamSecrets,
      members,
      loadMemberSecrets: (member) => this.loadMemberRepoSecrets(session, member, repoStore),
      loadEnvironmentSecrets: (environmentId) =>
        environmentSecretsStore.getDecryptedSecrets(environmentId),
    });

    const merge = mergeSecretSources(sources);
    auditSecretsMerge({
      merge,
      mode: parseSecretsCapMode(this.secretsCapEnforcement),
      log: this.log,
      context: { session_id: session.id },
    });

    const mergedCount = Object.keys(merge.merged).length;
    if (mergedCount > 0) {
      this.log.info("Secrets merged for sandbox", {
        source_count: sources.length,
        merged_count: mergedCount,
        payload_bytes: merge.totalBytes,
        exceeds_limit: merge.exceedsLimit,
      });
    }

    const primary = members.find((member) => member.isPrimary);
    // Legacy OAuth brokers can read only global and target scopes, not team secrets.
    const managedSources = sources.filter(
      (source) =>
        source.label === "global" ||
        (session.environment_id
          ? source.label === "environment"
          : primary && source.label === `${primary.repoOwner}/${primary.repoName}`)
    );
    const managedSecrets = mergeSecretSources(managedSources).merged;
    const sandboxEnv = prepareManagedProviderEnv({
      harness: session.harness,
      exposedSecrets: merge.merged,
      brokerSecrets: managedSecrets,
      providerAuthModes,
      providerApiKeyEnv: await this.loadProviderApiKeyEnv(
        providerAuthModes,
        apiKeyIds,
        session.model
      ),
      providerAccountEnv: await this.loadProviderAccountEnv(providerAuthModes, providerAccountIds),
    });
    return { sandboxEnv, providerAuthModes, providerAccountIds, apiKeyIds };
  }

  /**
   * Env vars from stored provider API keys, keyed by provider. Provider credentials come only from
   * the provider store, and only one key is decrypted per provider: the key the session was bound
   * to, else (providers without a session binding, and legacy bindings) the provider's default
   * API key. A key deleted since binding contributes nothing: the session never silently runs on
   * another key. Providers bound to a connected account (provider_account mode) are skipped, so
   * their keys are never decrypted for the session.
   *
   * Providers can share an env var (OpenCode Zen and Go both use OPENCODE_API_KEY). The result is
   * merged in insertion order, so the session model's provider is ordered last to win a collision
   * and the rest are ordered by id rather than by database row order.
   */
  private async loadProviderApiKeyEnv(
    providerAuthModes: Record<SubscriptionProviderId, SessionProviderAuthMode>,
    apiKeyIds: Partial<Record<SubscriptionProviderId, string>>,
    model: string
  ): Promise<Partial<Record<ModelProviderId, Record<string, string>>>> {
    const result: Partial<Record<ModelProviderId, Record<string, string>>> = {};
    const sessionProvider = model.split("/", 1)[0];
    const providers = (await listConfiguredApiKeyProviders(this.db)).sort(
      (a, b) => Number(a === sessionProvider) - Number(b === sessionProvider) || a.localeCompare(b)
    );
    for (const provider of providers) {
      const definition = getModelProvider(provider);
      if (!definition?.apiKey) continue;
      if (
        definition.subscription &&
        providerAuthModes[provider as SubscriptionProviderId] === "provider_account"
      ) {
        continue;
      }
      // One unreadable key must not block sessions that never use that provider.
      let stored: Awaited<ReturnType<typeof readProviderApiKey>>;
      try {
        stored = await readProviderApiKey(
          this.db,
          this.env,
          provider,
          apiKeyIds[provider as SubscriptionProviderId]
        );
      } catch (error) {
        this.log.error("provider_api_key.unreadable", {
          provider,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (!stored) continue;
      const values = credentialFieldsToEnv(definition.apiKey.fields, stored.fields);
      if (Object.keys(values).length > 0) result[provider] = values;
    }
    return result;
  }

  /**
   * Env vars from the connected account of each keyless provider in provider_account mode (Google
   * Vertex AI with Application Default Credentials): its non-secret configuration, by the
   * provider's catalog `envVar`s. There is no token, so nothing secret is read or injected. An
   * account that cannot be read contributes nothing, and the session then reports the provider as
   * unauthenticated.
   */
  private async loadProviderAccountEnv(
    providerAuthModes: Record<SubscriptionProviderId, SessionProviderAuthMode>,
    providerAccountIds: Partial<Record<SubscriptionProviderId, string>>
  ): Promise<Partial<Record<ModelProviderId, Record<string, string>>>> {
    const result: Partial<Record<ModelProviderId, Record<string, string>>> = {};
    const credentials = new ProviderCredentialStore(
      this.db,
      this.env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY
    );
    for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
      const accountId = providerAccountIds[provider];
      if (
        !isKeylessSubscriptionProvider(provider) ||
        providerAuthModes[provider] !== "provider_account" ||
        !accountId
      ) {
        continue;
      }
      const adapter = modelProviderAccountAdapterRegistry.get(provider);
      const fields = getModelProvider(provider)?.subscription?.fields;
      if (!adapter?.publicConfig || !fields) continue;
      try {
        const state = await credentials.readCredentialState(accountId, provider);
        if (!state) continue;
        const credential = adapter.parseCredential(state.payload, state.credentialSchemaVersion);
        const values = credentialFieldsToEnv(fields, adapter.publicConfig(credential));
        if (Object.keys(values).length > 0) result[provider] = values;
      } catch (error) {
        this.log.error("provider_account.config_unreadable", {
          provider,
          provider_account_id: accountId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return result;
  }

  /**
   * Decrypt one member repo's secrets — the injected leaf loader for
   * buildSessionTargetSecretSources. The member row carries the repo id; a
   * synthesized primary (legacy scalar row) resolves it lazily via the
   * injected resolveRepoId. A member without a resolvable id (a secondary
   * with a null row id) can't be keyed, so it contributes nothing.
   */
  private async loadMemberRepoSecrets(
    session: SessionRow,
    member: SessionRepositoryEntry,
    repoStore: RepoSecretsStore
  ): Promise<Record<string, string>> {
    const repoId =
      member.row?.repo_id ?? (member.isPrimary ? await this.resolveRepoId(session) : null);
    if (repoId === null) {
      return {};
    }
    return repoStore.getDecryptedSecrets(repoId);
  }
}
