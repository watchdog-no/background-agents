import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanD1TablesWithoutProviders } from "./cleanup";

const now = 1_700_000_000_000;

async function seedAccount(
  id: string,
  provider: string,
  kind: "subscription" | "api_key",
  at = now
) {
  await env.DB.prepare(
    `INSERT INTO model_provider_accounts
      (id, provider, display_name, status, auth_kind, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?)`
  )
    .bind(id, provider, id, kind, at, at)
    .run();
}

/** The schema is already migrated; replay only the backfill statements (the ALTERs cannot rerun). */
async function applyBackfill(): Promise<void> {
  const migration = env.TEST_MIGRATIONS.find((entry) => entry.name.startsWith("0113"));
  if (!migration) throw new Error("Migration 0113 not found in TEST_MIGRATIONS");
  const statements = migration.queries.map((query) => query.replace(/^\s*--.*$/gm, "").trim());
  const backfill = statements.filter((query) => /^(UPDATE|INSERT)\b/i.test(query));
  expect(backfill.length).toBeGreaterThan(0);
  await env.DB.batch(backfill.map((query) => env.DB.prepare(query)));
}

async function defaults() {
  return (
    await env.DB.prepare(
      `SELECT provider, provider_account_id AS connection, default_api_key_account_id AS key
       FROM model_provider_account_defaults ORDER BY provider`
    ).all()
  ).results;
}

describe("migration 0113: provider API keys", () => {
  beforeEach(cleanD1TablesWithoutProviders);
  afterEach(cleanD1TablesWithoutProviders);

  it("defaults a key-only provider to its oldest key for connection and API key", async () => {
    await seedAccount("key-new", "deepseek", "api_key", now + 5);
    await seedAccount("key-old", "deepseek", "api_key", now);
    await applyBackfill();
    expect(await defaults()).toEqual([
      { provider: "deepseek", connection: "key-old", key: "key-old" },
    ]);
  });

  it("keeps a subscription default and records the oldest key as the default API key", async () => {
    await seedAccount("sub", "openai", "subscription");
    await seedAccount("key-b", "openai", "api_key", now + 1);
    await seedAccount("key-a", "openai", "api_key", now);
    await env.DB.prepare(
      `INSERT INTO model_provider_account_defaults
        (provider, provider_account_id, unattended_mode, created_at, updated_at)
       VALUES ('openai', 'sub', 'provider_account', ?, ?)`
    )
      .bind(now, now)
      .run();
    await applyBackfill();
    expect(await defaults()).toEqual([{ provider: "openai", connection: "sub", key: "key-a" }]);
  });

  it("moves a default whose unattended policy was the API key onto that key", async () => {
    await seedAccount("sub", "openai", "subscription");
    await seedAccount("key-a", "openai", "api_key");
    await env.DB.prepare(
      `INSERT INTO model_provider_account_defaults
        (provider, provider_account_id, unattended_mode, created_at, updated_at)
       VALUES ('openai', 'sub', 'api_key', ?, ?)`
    )
      .bind(now, now)
      .run();
    await applyBackfill();
    expect(await defaults()).toEqual([{ provider: "openai", connection: "key-a", key: "key-a" }]);
  });

  it("leaves a subscription-only default without a default API key", async () => {
    await seedAccount("sub", "xai", "subscription");
    await env.DB.prepare(
      `INSERT INTO model_provider_account_defaults
        (provider, provider_account_id, unattended_mode, created_at, updated_at)
       VALUES ('xai', 'sub', 'api_key', ?, ?)`
    )
      .bind(now, now)
      .run();
    await applyBackfill();
    expect(await defaults()).toEqual([{ provider: "xai", connection: "sub", key: null }]);
  });
});
