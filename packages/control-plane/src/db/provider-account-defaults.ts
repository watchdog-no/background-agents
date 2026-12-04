import type { ModelProviderAccountDefault } from "@open-inspect/shared/types/provider-accounts";
import { modelProviderIdSchema, type ModelProviderId } from "@open-inspect/shared/model-providers";
import type { SqlDatabase, SqlStatement } from "./sql-database";
import { z } from "zod";

export type ProviderDefault = ModelProviderAccountDefault;

const auditUserIdSchema = z.string().min(1).nullable();
const timestampMsSchema = z.number().int().nonnegative();

const providerDefaultRowSchema = z.object({
  provider: modelProviderIdSchema,
  provider_account_id: z.string().min(1),
  default_api_key_account_id: z.string().min(1).nullable(),
  /** Legacy: 'api_key' marks a default not yet converted to the single-default model. */
  unattended_mode: z.enum(["provider_account", "api_key"]).default("provider_account"),
  created_by: auditUserIdSchema,
  updated_by: auditUserIdSchema,
  created_at: timestampMsSchema,
  updated_at: timestampMsSchema,
});

const providerDefaultWriteSchema = z.object({
  actorId: auditUserIdSchema,
  now: timestampMsSchema,
});

type DefaultRow = z.infer<typeof providerDefaultRowSchema>;

function parseDefaultRow(row: unknown): DefaultRow {
  const parsed = providerDefaultRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Invalid provider default row");
}

function assertValidDefaultWrite(actorId: string | null, now: number): void {
  const parsed = providerDefaultWriteSchema.safeParse({ actorId, now });
  if (!parsed.success) throw new Error("Invalid provider default write");
}

function assertProvider(provider: string): asserts provider is ModelProviderId {
  if (!modelProviderIdSchema.safeParse(provider).success) {
    throw new Error(`Unsupported model provider: ${provider}`);
  }
}

function toDefault(row: DefaultRow): ProviderDefault {
  return {
    provider: row.provider,
    providerAccountId: row.provider_account_id,
    defaultApiKeyAccountId: row.default_api_key_account_id,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The provider's oldest active API key, as a scalar subquery over `?` = provider. */
const OLDEST_ACTIVE_KEY = `(SELECT oldest.id FROM model_provider_accounts AS oldest
  WHERE oldest.provider = ? AND oldest.auth_kind = 'api_key' AND oldest.status = 'active'
    AND oldest.archived_at IS NULL
  ORDER BY oldest.created_at, oldest.id LIMIT 1)`;

function effectiveDefault(row: DefaultRow): {
  default: ProviderDefault;
  legacyApiKeyOnly: boolean;
} {
  // An unconverted legacy row keeps its old meaning: interactive sessions use the subscription
  // account, unattended ones the API key (see `legacyApiKeyOnly`).
  const legacyApiKeyOnly =
    row.unattended_mode === "api_key" && row.provider_account_id !== row.default_api_key_account_id;
  return { default: toDefault(row), legacyApiKeyOnly };
}

export class ProviderDefaultConstraintError extends Error {}

/**
 * A provider's default: one connection (a subscription account or an API key) plus a default API
 * key, used whenever a session needs a key. When the default connection is an API key it is also
 * the default API key.
 */
export class ProviderDefaultStore {
  constructor(private readonly db: SqlDatabase) {}

  /** Set the default connection: an active subscription account or API key of the provider. */
  async set(
    provider: ModelProviderId,
    providerAccountId: string,
    actorId: string | null,
    now = Date.now()
  ): Promise<void> {
    assertProvider(provider);
    assertValidDefaultWrite(actorId, now);
    const result = await this.db
      .prepare(
        `INSERT INTO model_provider_account_defaults (
           provider, provider_account_id, default_api_key_account_id,
           created_by, updated_by, created_at, updated_at
         )
         SELECT ?, id,
                CASE WHEN auth_kind = 'api_key' THEN id ELSE ${OLDEST_ACTIVE_KEY} END,
                ?, ?, ?, ?
         FROM model_provider_accounts
         WHERE id = ? AND provider = ? AND status = 'active' AND archived_at IS NULL
         ON CONFLICT(provider) DO UPDATE SET
           provider_account_id = excluded.provider_account_id,
           unattended_mode = 'provider_account',
           default_api_key_account_id = COALESCE(
             CASE WHEN (SELECT auth_kind FROM model_provider_accounts
                        WHERE id = excluded.provider_account_id) = 'api_key'
                  THEN excluded.provider_account_id END,
             model_provider_account_defaults.default_api_key_account_id,
             excluded.default_api_key_account_id),
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
      .bind(provider, provider, actorId, actorId, now, now, providerAccountId, provider)
      .run();
    if (result.meta.changes === 0) {
      throw new ProviderDefaultConstraintError(`Default requires an active ${provider} connection`);
    }
  }

  /**
   * Set the provider's default API key. When the default connection is an API key it follows, so
   * the two never disagree; a subscription default stays.
   */
  async setDefaultApiKey(
    provider: ModelProviderId,
    keyId: string,
    actorId: string | null,
    now = Date.now()
  ): Promise<void> {
    assertProvider(provider);
    assertValidDefaultWrite(actorId, now);
    const result = await this.db
      .prepare(
        `INSERT INTO model_provider_account_defaults (
           provider, provider_account_id, default_api_key_account_id,
           created_by, updated_by, created_at, updated_at
         )
         SELECT ?, id, id, ?, ?, ?, ?
         FROM model_provider_accounts
         WHERE id = ? AND provider = ? AND auth_kind = 'api_key' AND status = 'active'
           AND archived_at IS NULL
         ON CONFLICT(provider) DO UPDATE SET
           default_api_key_account_id = excluded.default_api_key_account_id,
           provider_account_id = CASE
             WHEN model_provider_account_defaults.unattended_mode = 'api_key'
               OR (SELECT auth_kind FROM model_provider_accounts
                   WHERE id = model_provider_account_defaults.provider_account_id) = 'api_key'
             THEN excluded.provider_account_id
             ELSE model_provider_account_defaults.provider_account_id END,
           unattended_mode = 'provider_account',
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
      .bind(provider, actorId, actorId, now, now, keyId, provider)
      .run();
    if (result.meta.changes === 0) {
      throw new ProviderDefaultConstraintError(`Default API key must be an active ${provider} key`);
    }
  }

  bindSetForFirstActiveAccount(
    accountId: string,
    provider: ModelProviderId,
    actorId: string,
    now: number
  ): SqlStatement {
    assertProvider(provider);
    assertValidDefaultWrite(actorId, now);
    return this.db
      .prepare(
        `INSERT INTO model_provider_account_defaults
          (provider, provider_account_id, default_api_key_account_id, created_by, updated_by,
           created_at, updated_at)
         SELECT ?, id, ${OLDEST_ACTIVE_KEY}, ?, ?, ?, ?
         FROM model_provider_accounts
         WHERE id = ? AND provider = ? AND status = 'active' AND archived_at IS NULL
           AND auth_kind = 'subscription'
           AND NOT EXISTS (
             SELECT 1 FROM model_provider_account_defaults WHERE provider = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM model_provider_accounts
             WHERE provider = ? AND status = 'active' AND archived_at IS NULL AND id <> ?
               AND auth_kind = 'subscription'
           )
         ON CONFLICT(provider) DO NOTHING`
      )
      .bind(
        provider,
        provider,
        actorId,
        actorId,
        now,
        now,
        accountId,
        provider,
        provider,
        provider,
        accountId
      );
  }

  /**
   * Statements run after a new API key row exists: the first key becomes the default API key, and
   * the default connection when the provider has none.
   */
  bindKeyCreated(
    keyId: string,
    provider: ModelProviderId,
    actorId: string | null,
    now: number
  ): SqlStatement[] {
    assertProvider(provider);
    assertValidDefaultWrite(actorId, now);
    return [
      // A legacy default that used the API key becomes that key: the provider's first key is
      // what it meant, so unattended sessions keep running on it.
      this.db
        .prepare(
          `UPDATE model_provider_account_defaults
           SET provider_account_id = ?, default_api_key_account_id = ?,
               unattended_mode = 'provider_account', updated_by = ?, updated_at = ?
           WHERE provider = ? AND unattended_mode = 'api_key' AND default_api_key_account_id IS NULL
             AND EXISTS (SELECT 1 FROM model_provider_accounts
               WHERE id = ? AND provider = ? AND auth_kind = 'api_key')`
        )
        .bind(keyId, keyId, actorId, now, provider, keyId, provider),
      this.db
        .prepare(
          `INSERT INTO model_provider_account_defaults
            (provider, provider_account_id, default_api_key_account_id, created_by, updated_by,
             created_at, updated_at)
           SELECT ?, id, id, ?, ?, ?, ?
           FROM model_provider_accounts
           WHERE id = ? AND provider = ? AND auth_kind = 'api_key'
           ON CONFLICT(provider) DO NOTHING`
        )
        .bind(provider, actorId, actorId, now, now, keyId, provider),
      this.db
        .prepare(
          `UPDATE model_provider_account_defaults
           SET default_api_key_account_id = ?, updated_by = ?, updated_at = ?
           WHERE provider = ? AND default_api_key_account_id IS NULL
             AND EXISTS (SELECT 1 FROM model_provider_accounts
               WHERE id = ? AND provider = ? AND auth_kind = 'api_key')`
        )
        .bind(keyId, actorId, now, provider, keyId, provider),
    ];
  }

  /**
   * Statements run before an API key row is deleted (the default's foreign keys point at it):
   * the oldest remaining key becomes the default API key, a default connection that was the
   * deleted key follows it, and with no key left that default is cleared.
   */
  bindKeyDeleted(keyId: string, provider: ModelProviderId, now: number): SqlStatement[] {
    assertProvider(provider);
    return [
      this.db
        .prepare(
          `UPDATE model_provider_account_defaults
           SET default_api_key_account_id = (
                 SELECT oldest.id FROM model_provider_accounts AS oldest
                 WHERE oldest.provider = ? AND oldest.auth_kind = 'api_key'
                   AND oldest.status = 'active' AND oldest.archived_at IS NULL AND oldest.id <> ?
                 ORDER BY oldest.created_at, oldest.id LIMIT 1),
               updated_at = ?
           WHERE provider = ? AND default_api_key_account_id = ?
             AND EXISTS (SELECT 1 FROM model_provider_accounts AS target
                 WHERE target.id = ? AND target.provider = ? AND target.auth_kind = 'api_key')`
        )
        .bind(provider, keyId, now, provider, keyId, keyId, provider),
      this.db
        .prepare(
          `UPDATE model_provider_account_defaults
           SET provider_account_id = default_api_key_account_id, updated_at = ?
           WHERE provider = ? AND provider_account_id = ? AND default_api_key_account_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM model_provider_accounts AS target
                 WHERE target.id = ? AND target.provider = ? AND target.auth_kind = 'api_key')`
        )
        .bind(now, provider, keyId, keyId, provider),
      this.db
        .prepare(
          `DELETE FROM model_provider_account_defaults WHERE provider = ? AND provider_account_id = ?
             AND EXISTS (SELECT 1 FROM model_provider_accounts AS target
                 WHERE target.id = ? AND target.provider = ? AND target.auth_kind = 'api_key')`
        )
        .bind(provider, keyId, keyId, provider),
    ];
  }

  /**
   * The one read of a provider's default. `legacyApiKeyOnly` marks a row still carrying the
   * legacy unattended policy 'api_key' on a subscription connection (not yet converted by a key
   * being added or a default being chosen): unattended sessions must use the API key, never the
   * subscription, while interactive sessions keep the subscription as before.
   */
  async lookup(
    provider: ModelProviderId
  ): Promise<{ default: ProviderDefault | null; legacyApiKeyOnly: boolean }> {
    assertProvider(provider);
    const row = await this.db
      .prepare("SELECT * FROM model_provider_account_defaults WHERE provider = ?")
      .bind(provider)
      .first<unknown>();
    return row
      ? effectiveDefault(parseDefaultRow(row))
      : { default: null, legacyApiKeyOnly: false };
  }

  async get(provider: ModelProviderId): Promise<ProviderDefault | null> {
    return (await this.lookup(provider)).default;
  }

  async list(): Promise<ProviderDefault[]> {
    const rows = await this.db
      .prepare("SELECT * FROM model_provider_account_defaults ORDER BY provider")
      .all<unknown>();
    return rows.results.map((row) => effectiveDefault(parseDefaultRow(row)).default);
  }

  /**
   * Clear the default connection. A default API key stays the default connection, because the
   * row always names one; the row is deleted only when the provider has no default key.
   */
  async remove(provider: ModelProviderId): Promise<boolean> {
    assertProvider(provider);
    const [repointed, deleted] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE model_provider_account_defaults
           SET provider_account_id = default_api_key_account_id, unattended_mode = 'provider_account'
           WHERE provider = ? AND default_api_key_account_id IS NOT NULL
             AND provider_account_id <> default_api_key_account_id`
        )
        .bind(provider),
      this.db
        .prepare(
          "DELETE FROM model_provider_account_defaults WHERE provider = ? AND default_api_key_account_id IS NULL"
        )
        .bind(provider),
    ]);
    return repointed.meta.changes + deleted.meta.changes > 0;
  }
}
