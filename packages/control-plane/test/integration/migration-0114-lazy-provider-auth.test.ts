import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanD1TablesWithoutProviders } from "./cleanup";

const now = 1_700_000_000_000;

async function seedSession(id: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO sessions
       (id, title, repo_owner, repo_name, model, status, spawn_source, spawn_depth,
        created_at, updated_at)
     VALUES (?, 'Lazy rows', NULL, NULL, 'openai/gpt-5', 'created', 'user', 0, ?, ?)`
  )
    .bind(id, now, now)
    .run();
}

async function seedAuth(
  sessionId: string,
  provider: string,
  mode: string,
  source: string,
  accountId: string | null = null,
  apiKeyAccountId: string | null = null
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO session_model_provider_auth
       (session_id, provider, auth_mode, provider_account_id, api_key_account_id,
        selection_source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(sessionId, provider, mode, accountId, apiKeyAccountId, source, now)
    .run();
}

/** The trigger exactly as the last migration to define it (0076) created it. */
async function createSeedingTrigger(): Promise<void> {
  await env.DB.exec(
    `
    CREATE TRIGGER sessions_seed_legacy_provider_auth
    AFTER INSERT ON sessions
    BEGIN
      INSERT INTO session_model_provider_auth
        (session_id, provider, auth_mode, selection_source, created_at)
      VALUES (NEW.id, 'openai', 'legacy_scoped_oauth', 'legacy_migration', NEW.created_at);
      INSERT INTO session_model_provider_auth
        (session_id, provider, auth_mode, selection_source, created_at)
      VALUES (NEW.id, 'xai', 'legacy_scoped_oauth', 'legacy_migration', NEW.created_at);
      INSERT INTO session_model_provider_auth
        (session_id, provider, auth_mode, selection_source, created_at)
      VALUES (NEW.id, 'anthropic', 'api_key', 'legacy_migration', NEW.created_at);
    END;
  `.replace(/\n\s*/g, " ")
  );
}

async function applyMigration(): Promise<void> {
  const migration = env.TEST_MIGRATIONS.find((entry) => entry.name.startsWith("0114"));
  if (!migration) throw new Error("Migration 0114 not found in TEST_MIGRATIONS");
  const statements = migration.queries
    .map((query) => query.replace(/^\s*--.*$/gm, "").trim())
    // The column addition is not re-runnable; the harness already applied it.
    .filter((query) => query.length > 0 && !/^ALTER TABLE/i.test(query));
  expect(statements.length).toBeGreaterThan(0);
  await env.DB.batch(statements.map((query) => env.DB.prepare(query)));
}

async function rows() {
  return (
    await env.DB.prepare(
      `SELECT session_id AS sessionId, provider, auth_mode AS mode,
              api_key_account_id AS keyId, provider_account_id AS accountId
       FROM session_model_provider_auth ORDER BY session_id, provider`
    ).all()
  ).results;
}

describe("migration 0114: lazy provider auth", () => {
  beforeEach(cleanD1TablesWithoutProviders);
  afterEach(async () => {
    await env.DB.exec("DROP TRIGGER IF EXISTS sessions_seed_legacy_provider_auth");
    await cleanD1TablesWithoutProviders();
  });

  it("drops the seeding trigger and deletes legacy and no-information rows only", async () => {
    await createSeedingTrigger();
    await seedSession("seeded");
    expect(await rows()).toHaveLength(3);

    await seedSession("explicit");
    await env.DB.prepare(
      `INSERT INTO model_provider_accounts
         (id, provider, display_name, status, auth_kind, created_at, updated_at)
       VALUES ('acct-1', 'openai', 'ChatGPT', 'active', 'subscription', ?, ?)`
    )
      .bind(now, now)
      .run();
    // The trigger already seeded openai/xai/anthropic for "explicit"; overwrite two of them with
    // real selections, as SessionIndexStore.create does.
    await env.DB.exec(
      "DELETE FROM session_model_provider_auth WHERE session_id = 'explicit' AND provider IN ('openai', 'xai')"
    );
    await seedAuth("explicit", "openai", "provider_account", "explicit", "acct-1");
    await seedAuth("explicit", "xai", "api_key", "explicit", null, "key-xai");
    // Rows that only froze the default key at creation are removed; inherited pins stay.
    await seedSession("frozen");
    await env.DB.exec("DELETE FROM session_model_provider_auth WHERE session_id = 'frozen'");
    await seedAuth("frozen", "openai", "api_key", "installation_default", null, "key-default");
    await seedAuth("frozen", "xai", "api_key", "unattended_policy", null, "key-default");
    await env.DB.prepare(
      "UPDATE session_model_provider_auth SET inherited_from_session_id = 'explicit' WHERE session_id = 'frozen' AND provider = 'xai'"
    ).run();

    await applyMigration();

    expect(await rows()).toEqual([
      {
        sessionId: "explicit",
        provider: "openai",
        mode: "provider_account",
        keyId: null,
        accountId: "acct-1",
      },
      {
        sessionId: "explicit",
        provider: "xai",
        mode: "api_key",
        keyId: "key-xai",
        accountId: null,
      },
      {
        sessionId: "frozen",
        provider: "xai",
        mode: "api_key",
        keyId: "key-default",
        accountId: null,
      },
    ]);

    await seedSession("after");
    expect(
      (await rows()).filter((row) => (row as { sessionId: string }).sessionId === "after")
    ).toEqual([]);
    const triggers = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'sessions_seed_legacy_provider_auth'"
    ).all();
    expect(triggers.results).toEqual([]);
  });

  it("is a no-op for sessions with no rows", async () => {
    await seedSession("bare");
    await applyMigration();
    expect(await rows()).toEqual([]);
  });
});
