import {
  modelProviderAccountStatusSchema,
  buildProviderAccountMetadata,
  parseProviderAccountMetadata,
  type ProviderAccountMetadata,
  type ModelProviderAccount as SharedModelProviderAccount,
  type ModelProviderAccountStatus,
} from "@open-inspect/shared/types/provider-accounts";
import type { SqlDatabase, SqlStatement } from "./sql-database";
import {
  assertModelProviderId,
  type ModelProviderId,
} from "../model-provider-accounts/provider-auth-contracts";

export type { ModelProviderAccountStatus };
export type ModelProviderAccount = SharedModelProviderAccount;

interface AccountRow {
  id: string;
  provider: string;
  display_name: string;
  external_account_id: string | null;
  status: string;
  created_by: string | null;
  updated_by: string | null;
  last_verified_at: number | null;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  lifecycle_version: number;
  metadata?: string | null;
  /** Present only on queries that join `users`. */
  created_by_name?: string | null;
}

/** Serialize metadata for the JSON column; null when there is none to write. */
export function serializeProviderAccountMetadata(
  metadata: ProviderAccountMetadata | null | undefined
): string | null {
  return metadata && Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null;
}

/**
 * Result of merging a metadata update into stored metadata: `undefined` keeps what is stored,
 * `null` clears it, and a string is the full JSON to write.
 */
export type MetadataWriteValue = string | null | undefined;

/**
 * Merge a partial metadata update over existing metadata: absent (or empty) keeps it, an object
 * is merged key by key, and `null` clears it.
 */
export function mergeProviderAccountMetadata(
  existing: ProviderAccountMetadata | undefined,
  update: ProviderAccountMetadata | null | undefined
): MetadataWriteValue {
  if (update === null) return null;
  const patch = buildProviderAccountMetadata(update ?? {});
  if (!patch) return undefined;
  return serializeProviderAccountMetadata({ ...existing, ...patch });
}

/** A metadata write for one statement; `expectedRaw` guards against a concurrent change. */
export interface MetadataWrite {
  value: string | null;
  expectedRaw?: string | null;
}

export interface CreateModelProviderAccount {
  id: string;
  provider: ModelProviderId;
  displayName: string;
  externalAccountId?: string | null;
  status?: ModelProviderAccountStatus;
  actorId?: string | null;
  lastVerifiedAt?: number | null;
  metadata?: ProviderAccountMetadata | null;
  now?: number;
}

export interface ModelProviderAccountLifecycleSnapshot {
  account: ModelProviderAccount;
  lifecycleVersion: number;
}

function toAccount(row: AccountRow): ModelProviderAccount {
  assertModelProviderId(row.provider);
  const metadata = parseProviderAccountMetadata(row.metadata);
  return {
    id: row.id,
    provider: row.provider,
    displayName: row.display_name,
    externalAccountId: row.external_account_id,
    status: modelProviderAccountStatusSchema.parse(row.status),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    lastVerifiedAt: row.last_verified_at,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    ...(row.created_by_name ? { createdByName: row.created_by_name } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function toLifecycleSnapshot(row: AccountRow): ModelProviderAccountLifecycleSnapshot {
  return { account: toAccount(row), lifecycleVersion: row.lifecycle_version };
}

export class ModelProviderAccountStore {
  constructor(private readonly db: SqlDatabase) {}

  async create(input: CreateModelProviderAccount): Promise<void> {
    await this.bindCreate(input).run();
  }

  bindCreate(input: CreateModelProviderAccount): SqlStatement {
    assertModelProviderId(input.provider);
    const now = input.now ?? Date.now();
    return this.db
      .prepare(
        `INSERT INTO model_provider_accounts (
           id, provider, display_name, external_account_id,
           status, created_by, updated_by, last_verified_at,
           created_at, updated_at, metadata
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        input.id,
        input.provider,
        input.displayName,
        input.externalAccountId ?? null,
        input.status ?? "active",
        input.actorId ?? null,
        input.actorId ?? null,
        input.lastVerifiedAt ?? null,
        now,
        now,
        serializeProviderAccountMetadata(input.metadata)
      );
  }

  /**
   * Resolve a metadata update against the stored value, to pass as `metadataWrite`. The write is
   * guarded on the value read here, so a concurrent metadata change fails the statement rather
   * than being overwritten.
   */
  async planMetadataWrite(
    id: string,
    update: ProviderAccountMetadata | null | undefined
  ): Promise<MetadataWrite | undefined> {
    if (update === null) return { value: null };
    if (!buildProviderAccountMetadata(update ?? {})) return undefined;
    const row = await this.db
      .prepare("SELECT metadata FROM model_provider_accounts WHERE id = ?")
      .bind(id)
      .first<{ metadata: string | null }>();
    const value = mergeProviderAccountMetadata(parseProviderAccountMetadata(row?.metadata), update);
    return value === undefined ? undefined : { value, expectedRaw: row?.metadata ?? null };
  }

  async getById(id: string): Promise<ModelProviderAccount | null> {
    const row = await this.db
      .prepare("SELECT * FROM model_provider_accounts WHERE id = ? AND auth_kind = 'subscription'")
      .bind(id)
      .first<AccountRow>();
    return row ? toAccount(row) : null;
  }

  async getLifecycleSnapshot(id: string): Promise<ModelProviderAccountLifecycleSnapshot | null> {
    const row = await this.db
      .prepare("SELECT * FROM model_provider_accounts WHERE id = ? AND auth_kind = 'subscription'")
      .bind(id)
      .first<AccountRow>();
    return row ? toLifecycleSnapshot(row) : null;
  }

  async findByExternalIdentity(
    provider: ModelProviderId,
    externalAccountId: string
  ): Promise<ModelProviderAccount | null> {
    assertModelProviderId(provider);
    const row = await this.db
      .prepare(
        `SELECT * FROM model_provider_accounts
         WHERE provider = ? AND external_account_id = ?
            AND archived_at IS NULL AND auth_kind = 'subscription'`
      )
      .bind(provider, externalAccountId)
      .first<AccountRow>();
    return row ? toAccount(row) : null;
  }

  async findLifecycleSnapshotByExternalIdentity(
    provider: ModelProviderId,
    externalAccountId: string
  ): Promise<ModelProviderAccountLifecycleSnapshot | null> {
    assertModelProviderId(provider);
    const row = await this.db
      .prepare(
        `SELECT * FROM model_provider_accounts
         WHERE provider = ? AND external_account_id = ?
           AND archived_at IS NULL AND auth_kind = 'subscription'`
      )
      .bind(provider, externalAccountId)
      .first<AccountRow>();
    return row ? toLifecycleSnapshot(row) : null;
  }

  bindUpdateConnection(
    id: string,
    input: {
      externalAccountId: string | null;
      status: ModelProviderAccountStatus;
      actorId: string;
      lastVerifiedAt: number;
      now: number;
      /** From {@link planMetadataWrite}; absent keeps the stored metadata. */
      metadataWrite?: MetadataWrite;
      credentialVersion: number;
      encryptedPayload: string;
      exchangeGeneration?: number;
    }
  ): SqlStatement {
    return this.db
      .prepare(
        `UPDATE model_provider_accounts
         SET external_account_id = ?, status = ?, updated_by = ?, last_verified_at = ?,
             updated_at = ?, lifecycle_version = lifecycle_version + 1,
             metadata = CASE WHEN ? = 1 THEN ? ELSE metadata END
         WHERE id = ? AND archived_at IS NULL AND auth_kind = 'subscription'
           AND (? = 0 OR metadata IS ?) AND EXISTS (
           SELECT 1 FROM model_provider_account_credentials
           WHERE provider_account_id = model_provider_accounts.id
             AND credential_version = ? AND encrypted_payload = ?
             AND (? IS NULL OR exchange_generation = ?)
         )`
      )
      .bind(
        input.externalAccountId,
        input.status,
        input.actorId,
        input.lastVerifiedAt,
        input.now,
        input.metadataWrite ? 1 : 0,
        input.metadataWrite?.value ?? null,
        id,
        input.metadataWrite?.expectedRaw !== undefined ? 1 : 0,
        input.metadataWrite?.expectedRaw ?? null,
        input.credentialVersion,
        input.encryptedPayload,
        input.exchangeGeneration ?? null,
        input.exchangeGeneration ?? null
      );
  }

  /**
   * Metadata-only update guarded on the credential row the same batch just wrote, so it applies
   * only together with that credential write and not over a concurrent metadata change.
   */
  bindMetadataUpdate(
    id: string,
    input: {
      metadataWrite: MetadataWrite;
      credentialVersion: number;
      encryptedPayload: string;
      now: number;
    }
  ): SqlStatement {
    return this.db
      .prepare(
        `UPDATE model_provider_accounts
         SET metadata = ?, updated_at = ?
         WHERE id = ? AND archived_at IS NULL AND auth_kind = 'subscription'
           AND (? = 0 OR metadata IS ?) AND EXISTS (
           SELECT 1 FROM model_provider_account_credentials
           WHERE provider_account_id = model_provider_accounts.id
             AND credential_version = ? AND encrypted_payload = ?
         )`
      )
      .bind(
        input.metadataWrite.value,
        input.now,
        id,
        input.metadataWrite.expectedRaw !== undefined ? 1 : 0,
        input.metadataWrite.expectedRaw ?? null,
        input.credentialVersion,
        input.encryptedPayload
      );
  }

  async list(provider?: ModelProviderId, includeArchived = false): Promise<ModelProviderAccount[]> {
    if (provider) assertModelProviderId(provider);
    // Qualified with `accounts.` because `users` shares column names such as email.
    const qualified = [
      provider ? "accounts.provider = ?" : null,
      includeArchived ? null : "accounts.archived_at IS NULL",
      "accounts.auth_kind = 'subscription'",
    ]
      .filter(Boolean)
      .join(" AND ");
    const statement = this.db.prepare(
      `SELECT accounts.*,
              COALESCE(NULLIF(TRIM(users.display_name), ''), users.email) AS created_by_name
       FROM model_provider_accounts AS accounts
       LEFT JOIN users ON users.id = accounts.created_by
       WHERE ${qualified}
       ORDER BY accounts.provider, accounts.display_name, accounts.id`
    );
    const result = await (provider ? statement.bind(provider) : statement).all<AccountRow>();
    return result.results.map(toAccount);
  }

  async updateDetails(
    id: string,
    input: {
      displayName: string;
      actorId?: string | null;
      now?: number;
    }
  ): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE model_provider_accounts
         SET display_name = ?, updated_by = ?, updated_at = ?
         WHERE id = ? AND archived_at IS NULL AND auth_kind = 'subscription'`
      )
      .bind(input.displayName, input.actorId ?? null, input.now ?? Date.now(), id)
      .run();
    return result.meta.changes > 0;
  }

  async setStatus(
    id: string,
    status: ModelProviderAccountStatus,
    actorId: string | null,
    now = Date.now()
  ): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE model_provider_accounts
         SET status = ?, updated_by = ?, updated_at = ?,
             lifecycle_version = lifecycle_version + 1
         WHERE id = ? AND archived_at IS NULL AND auth_kind = 'subscription'`
      )
      .bind(status, actorId, now, id)
      .run();
    return result.meta.changes > 0;
  }

  /**
   * Fence an active account to reconnect_required because its credential
   * expired, only while the credential is still the version that was
   * inspected. A reconnect that rotated the credential in between leaves the
   * account alone, so a stale reader never fences a fresh credential.
   */
  async requireReconnectForExpiredCredential(
    id: string,
    expectedCredentialVersion: number,
    now = Date.now()
  ): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE model_provider_accounts
         SET status = 'reconnect_required', updated_by = NULL, updated_at = ?,
             lifecycle_version = lifecycle_version + 1
         WHERE id = ? AND archived_at IS NULL AND status = 'active'
           AND auth_kind = 'subscription'
           AND EXISTS (
             SELECT 1 FROM model_provider_account_credentials
             WHERE provider_account_id = model_provider_accounts.id
               AND credential_version = ?
           )`
      )
      .bind(now, id, expectedCredentialVersion)
      .run();
    return result.meta.changes > 0;
  }

  async archive(id: string, actorId: string | null, now = Date.now()): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE model_provider_accounts
         SET archived_at = ?, updated_by = ?, updated_at = ?,
             lifecycle_version = lifecycle_version + 1
         WHERE id = ? AND archived_at IS NULL AND auth_kind = 'subscription'`
      )
      .bind(now, actorId, now, id)
      .run();
    return result.meta.changes > 0;
  }

  async touchLastUsed(id: string, before: number, now = Date.now()): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE model_provider_accounts SET last_used_at = ?, updated_at = ?
         WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`
      )
      .bind(now, now, id, before)
      .run();
    return result.meta.changes > 0;
  }
}
