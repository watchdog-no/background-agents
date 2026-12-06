/**
 * One-time migration of model provider API keys from scoped secrets (global, team, repository,
 * environment) into the provider store. Provider credentials are no longer read from scoped
 * secrets, so this moves values that were defined there under a catalog env var name.
 *
 * Planning is pure so it can be tested without a database. Results never carry secret values:
 * only provider ids, env var names and scopes.
 */

import { MODEL_PROVIDERS, type CredentialField } from "@open-inspect/shared/model-providers";
import type {
  ApiKeyFieldValue,
  MigrationConflict,
  MigrationReport,
  MigrationScopeRef,
  MigrationSkip,
  MigrationSource,
  ModelProviderId,
} from "@open-inspect/shared/model-providers";
import { decryptToken } from "../auth/crypto";
import type { SqlDatabase } from "../db/sql-database";
import { validateProviderFieldsStructure } from "../auth/provider-api-key-validators";
import { PROVIDER_CREDENTIAL_ENV_VARS } from "../db/secrets-validation";
import {
  listConfiguredApiKeyProviders,
  readProviderApiKey,
  createProviderApiKeyIfAbsent,
} from "../db/provider-api-keys";
import { createLogger } from "../logger";
import type { Env } from "../types";
import { migrateLegacyOAuthSecrets, type LegacyOAuthMigrationDeps } from "./migrate-legacy-oauth";

const logger = createLogger("model-provider-secret-migration");

export type SecretScope =
  | { kind: "global" }
  | { kind: "team"; id: string }
  | { kind: "repo"; id: string; repoId: number }
  | { kind: "environment"; id: string };

export interface SecretCandidate {
  scope: SecretScope;
  /** Stored key, as written in the table. */
  key: string;
  value: string;
}

interface EnvVarField {
  field: CredentialField;
  envVar: string;
}

interface ProviderTarget {
  provider: ModelProviderId;
  fields: EnvVarField[];
}

function providerTargets(): ProviderTarget[] {
  return MODEL_PROVIDERS.flatMap((provider) => {
    if (!("apiKey" in provider)) return [];
    // A key/value list is injected JSON-encoded under its env var, which reserves the name, but a
    // scoped secret of that name is never a migratable value: only string fields are.
    const fields = (provider.apiKey.fields as readonly CredentialField[]).flatMap((field) =>
      field.envVar && field.type !== "keyValueList"
        ? [{ field, envVar: field.envVar.toUpperCase() }]
        : []
    );
    return fields.length > 0 ? [{ provider: provider.id as ModelProviderId, fields }] : [];
  });
}

function scopeRef(scope: SecretScope): MigrationScopeRef {
  return scope.kind === "global" ? { kind: "global" } : { kind: scope.kind, id: scope.id };
}

export interface PlannedMigration {
  provider: ModelProviderId;
  fields: Record<string, ApiKeyFieldValue>;
  /** Scope each env var's value came from. */
  sources: MigrationSource[];
}

export interface MigrationPlan {
  migrate: PlannedMigration[];
  conflicts: MigrationConflict[];
  skipped: MigrationSkip[];
  /** Providers whose stored credential already holds or will hold the value, per env var. */
  resolved: Map<ModelProviderId, Map<string, string>>;
  candidates: SecretCandidate[];
}

/**
 * Decide what to migrate. `stored` holds the fields of providers that already have a stored API
 * key: those are never overwritten, but their scoped duplicates are still eligible for deletion.
 */
export function planProviderSecretMigration(
  candidates: SecretCandidate[],
  stored: ReadonlyMap<ModelProviderId, Record<string, ApiKeyFieldValue>> = new Map()
): MigrationPlan {
  const plan: MigrationPlan = {
    migrate: [],
    conflicts: [],
    skipped: [],
    resolved: new Map(),
    candidates,
  };

  for (const target of providerTargets()) {
    const byEnvVar = new Map<string, SecretCandidate[]>();
    for (const { envVar } of target.fields) {
      const matching = candidates.filter((c) => c.key.toUpperCase() === envVar);
      if (matching.length > 0) byEnvVar.set(envVar, matching);
    }
    if (byEnvVar.size === 0) continue;

    const existing = stored.get(target.provider);
    if (existing) {
      plan.skipped.push({ provider: target.provider, reason: "already_configured" });
      plan.resolved.set(target.provider, storedValuesByEnvVar(target, existing));
      continue;
    }

    const fields: Record<string, ApiKeyFieldValue> = {};
    const sources: MigrationSource[] = [];
    const chosen = new Map<string, string>();
    let conflicted = false;
    for (const { field, envVar } of target.fields) {
      const matching = byEnvVar.get(envVar);
      if (!matching) continue;
      const global = matching.find((c) => c.scope.kind === "global");
      const distinct = new Set(matching.map((c) => c.value));
      if (!global && distinct.size > 1) {
        conflicted = true;
        plan.conflicts.push({
          provider: target.provider,
          envVar,
          scopes: matching.map((c) => scopeRef(c.scope)),
        });
        continue;
      }
      const source = global ?? matching[0];
      fields[field.name] = source.value;
      chosen.set(envVar, source.value);
      sources.push({ envVar, scope: scopeRef(source.scope) });
    }
    if (conflicted) continue;
    const missingRequired = target.fields.some(
      ({ field, envVar }) => !field.optional && !chosen.has(envVar)
    );
    if (missingRequired) {
      plan.skipped.push({ provider: target.provider, reason: "incomplete" });
      continue;
    }
    // Never turn unusable text into a stored key: the sources stay untouched for the operator to fix.
    if (validateProviderFieldsStructure(target.provider, fields) !== null) {
      plan.skipped.push({ provider: target.provider, reason: "invalid" });
      continue;
    }
    plan.migrate.push({ provider: target.provider, fields, sources });
    plan.resolved.set(target.provider, chosen);
  }
  return plan;
}

export interface PlannedDeletion {
  scope: SecretScope;
  key: string;
}

/** A stored connection's string values keyed by env var, to match scoped originals against. */
function storedValuesByEnvVar(
  target: ReturnType<typeof providerTargets>[number],
  existing: Record<string, ApiKeyFieldValue>
): Map<string, string> {
  const values = new Map<string, string>();
  for (const { field, envVar } of target.fields) {
    const value = existing[field.name];
    if (typeof value === "string") values.set(envVar, value);
  }
  return values;
}

/**
 * Originals that may be deleted once `succeeded` providers hold their value. A secret goes only
 * when every provider sharing its env var is resolved to exactly this value; a differing scoped
 * value is kept (and reported as a leftover) rather than silently discarded.
 */
export function selectDeletions(
  plan: MigrationPlan,
  succeeded: ReadonlySet<ModelProviderId>
): { deletions: PlannedDeletion[]; leftovers: Array<{ scope: MigrationScopeRef; key: string }> } {
  const targets = providerTargets();
  const deletions: PlannedDeletion[] = [];
  const leftovers: Array<{ scope: MigrationScopeRef; key: string }> = [];
  for (const candidate of plan.candidates) {
    const envVar = candidate.key.toUpperCase();
    const owners = targets.filter((t) => t.fields.some((f) => f.envVar === envVar));
    if (owners.length === 0) continue;
    const involved = owners.filter((o) => plan.resolved.has(o.provider));
    const matches =
      involved.length === owners.length &&
      owners.every(
        (o) =>
          succeeded.has(o.provider) &&
          plan.resolved.get(o.provider)?.get(envVar) === candidate.value
      );
    if (matches) {
      deletions.push({ scope: candidate.scope, key: candidate.key });
    } else if (involved.some((o) => succeeded.has(o.provider))) {
      leftovers.push({ scope: scopeRef(candidate.scope), key: candidate.key });
    }
  }
  return { deletions, leftovers };
}

const ENV_VAR_LIST = [...PROVIDER_CREDENTIAL_ENV_VARS];

function placeholders(): string {
  return ENV_VAR_LIST.map(() => "?").join(", ");
}

async function loadCandidates(
  db: SqlDatabase,
  encryptionKey: string
): Promise<{ candidates: SecretCandidate[]; undecryptableEnvVars: Set<string> }> {
  const candidates: SecretCandidate[] = [];
  const undecryptableEnvVars = new Set<string>();
  const keys = ENV_VAR_LIST;
  const where = `UPPER(key) IN (${placeholders()})`;

  async function collect<Row extends { key: string; encrypted_value: string }>(
    sql: string,
    scopeOf: (row: Row) => SecretScope
  ) {
    const result = await db
      .prepare(sql)
      .bind(...keys)
      .all<Row>();
    for (const row of result.results ?? []) {
      const scope = scopeOf(row);
      try {
        const value = await decryptToken(row.encrypted_value, encryptionKey);
        if (value !== "") candidates.push({ scope, key: row.key, value });
      } catch {
        undecryptableEnvVars.add(row.key.toUpperCase());
      }
    }
  }

  await collect<{ key: string; encrypted_value: string }>(
    `SELECT key, encrypted_value FROM global_secrets WHERE ${where}`,
    () => ({ kind: "global" })
  );
  await collect<{ team_id: string; key: string; encrypted_value: string }>(
    `SELECT team_id, key, encrypted_value FROM team_secrets WHERE ${where}`,
    (row) => ({ kind: "team", id: row.team_id })
  );
  await collect<{
    repo_id: number;
    repo_owner: string;
    repo_name: string;
    key: string;
    encrypted_value: string;
  }>(
    `SELECT repo_id, repo_owner, repo_name, key, encrypted_value FROM repo_secrets WHERE ${where}`,
    (row) => ({
      kind: "repo",
      id: `${row.repo_owner}/${row.repo_name}`,
      repoId: row.repo_id,
    })
  );
  await collect<{ environment_id: string; key: string; encrypted_value: string }>(
    `SELECT environment_id, key, encrypted_value FROM environment_secrets WHERE ${where}`,
    (row) => ({ kind: "environment", id: row.environment_id })
  );
  return { candidates, undecryptableEnvVars };
}

function deleteStatement(db: SqlDatabase, { scope, key }: PlannedDeletion) {
  switch (scope.kind) {
    case "global":
      return db.prepare("DELETE FROM global_secrets WHERE key = ?").bind(key);
    case "team":
      return db
        .prepare("DELETE FROM team_secrets WHERE team_id = ? AND key = ?")
        .bind(scope.id, key);
    case "repo":
      return db
        .prepare("DELETE FROM repo_secrets WHERE repo_id = ? AND key = ?")
        .bind(scope.repoId, key);
    case "environment":
      return db
        .prepare("DELETE FROM environment_secrets WHERE environment_id = ? AND key = ?")
        .bind(scope.id, key);
  }
}

/**
 * Run the migration, or with `dryRun` only report what it would do. Idempotent. Also turns global
 * legacy OpenAI/xAI OAuth secrets into subscription accounts (see migrate-legacy-oauth.ts).
 */
export async function migrateProviderSecrets(
  options: {
    db: SqlDatabase;
    env: Env;
    encryptionKey: string;
    actor: { userId: string | null };
    dryRun: boolean;
  },
  legacyOAuthDeps: LegacyOAuthMigrationDeps = {}
): Promise<MigrationReport> {
  const { db, env, encryptionKey, actor, dryRun } = options;
  const loaded = await loadCandidates(db, encryptionKey);
  // A value that cannot be read could be the one that should win: leave its env var alone.
  const candidates = loaded.candidates.filter(
    (c) => !loaded.undecryptableEnvVars.has(c.key.toUpperCase())
  );

  const configured = new Set(await listConfiguredApiKeyProviders(db));
  const stored = new Map<ModelProviderId, Record<string, ApiKeyFieldValue>>();
  for (const provider of configured) {
    const read = await readProviderApiKey(db, env, provider);
    if (read) stored.set(provider, read.fields);
  }

  const plan = planProviderSecretMigration(candidates, stored);
  const succeeded = new Set<ModelProviderId>(
    plan.skipped.filter((s) => s.reason === "already_configured").map((s) => s.provider)
  );
  const skipped: MigrationReport["skipped"] = [...plan.skipped];
  for (const target of providerTargets()) {
    if (target.fields.some((f) => loaded.undecryptableEnvVars.has(f.envVar))) {
      skipped.push({ provider: target.provider, reason: "decrypt_failed" });
    }
  }
  const migrated: MigrationReport["migrated"] = [];

  for (const migration of plan.migrate) {
    if (dryRun) {
      succeeded.add(migration.provider);
      migrated.push({ provider: migration.provider, sources: migration.sources });
      continue;
    }
    try {
      // Create-only: a key saved after the snapshot above must not be replaced.
      const created = await createProviderApiKeyIfAbsent(
        db,
        env,
        migration.provider,
        migration.fields,
        actor
      );
      if (!created) {
        // A key saved after the snapshot won. Only originals that duplicate it may be deleted.
        skipped.push({ provider: migration.provider, reason: "already_configured" });
        const winner = await readProviderApiKey(db, env, migration.provider);
        const target = providerTargets().find((t) => t.provider === migration.provider);
        if (winner && target) {
          plan.resolved.set(migration.provider, storedValuesByEnvVar(target, winner.fields));
          succeeded.add(migration.provider);
        } else {
          plan.resolved.delete(migration.provider);
        }
        continue;
      }
      succeeded.add(migration.provider);
      migrated.push({ provider: migration.provider, sources: migration.sources });
    } catch (e) {
      logger.error("provider_secret_migration.write_failed", {
        provider: migration.provider,
        error: e instanceof Error ? e.message : String(e),
      });
      skipped.push({ provider: migration.provider, reason: "write_failed" });
    }
  }

  const { deletions, leftovers } = selectDeletions(plan, succeeded);
  if (!dryRun && deletions.length > 0) {
    await db.batch(deletions.map((deletion) => deleteStatement(db, deletion)));
  }
  if (loaded.undecryptableEnvVars.size > 0) {
    logger.warn("provider_secret_migration.undecryptable", {
      env_vars: [...loaded.undecryptableEnvVars],
    });
  }
  logger.info("provider_secret_migration.completed", {
    dry_run: dryRun,
    migrated: migrated.map((m) => m.provider),
    conflicts: plan.conflicts.length,
    deleted: dryRun ? 0 : deletions.length,
  });

  const legacyOAuth = await migrateLegacyOAuthSecrets(options, legacyOAuthDeps);

  return {
    dryRun,
    migrated,
    skipped,
    conflicts: plan.conflicts,
    deleted: [
      ...deletions.map(({ scope, key }) => ({ scope: scopeRef(scope), key })),
      ...legacyOAuth.deleted,
    ],
    leftovers: [...leftovers, ...legacyOAuth.leftovers],
    subscriptions: legacyOAuth.subscriptions,
  };
}
