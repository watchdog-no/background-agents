import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { encryptToken } from "../../src/auth/crypto";
import { createCloudflareEnv } from "../../src/cloudflare/platform";
import { readProviderApiKey, createProviderApiKey } from "../../src/db/provider-api-keys";
import { migrateProviderSecrets } from "../../src/model-providers/migrate-secrets";
import type { SqlDatabase } from "../../src/db/sql-database";
import { cleanD1Tables } from "./cleanup";
import { serviceFetch, sqlDatabase } from "./helpers";

const URL_ = "https://test.local/admin/model-providers/migrate-secrets";

async function seedGlobalSecret(key: string, value: string) {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO global_secrets (key, encrypted_value, created_at, updated_at) VALUES (?, ?, ?, ?)"
  )
    .bind(key, await encryptToken(value, env.REPO_SECRETS_ENCRYPTION_KEY as string), now, now)
    .run();
}

async function globalKeys(): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT key FROM global_secrets ORDER BY key").all<{
    key: string;
  }>();
  return rows.results.map((row) => row.key);
}

describe("POST /admin/model-providers/migrate-secrets", () => {
  beforeEach(cleanD1Tables);

  it("reports a dry run without changing anything or exposing values", async () => {
    await seedGlobalSecret("DEEPSEEK_API_KEY", "sk-secret-value");
    await seedGlobalSecret("KEEP_ME", "x");

    const response = await serviceFetch(`${URL_}?dryRun=true`, { method: "POST" });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain("sk-secret-value");
    const body = JSON.parse(text);
    expect(body.dryRun).toBe(true);
    expect(body.migrated.map((m: { provider: string }) => m.provider)).toEqual(["deepseek"]);
    expect(await globalKeys()).toEqual(["DEEPSEEK_API_KEY", "KEEP_ME"]);
    expect(
      await readProviderApiKey(sqlDatabase(env.DB), createCloudflareEnv(env), "deepseek")
    ).toBeNull();
  });

  it("moves the key into the provider store, deletes the original, and is idempotent", async () => {
    await seedGlobalSecret("DEEPSEEK_API_KEY", "sk-secret-value");
    await seedGlobalSecret("KEEP_ME", "x");

    const response = await serviceFetch(URL_, { method: "POST" });
    expect(response.status).toBe(200);
    const body = await response.json<{ migrated: unknown[]; deleted: Array<{ key: string }> }>();
    expect(body.migrated).toHaveLength(1);
    expect(body.deleted).toEqual([{ scope: { kind: "global" }, key: "DEEPSEEK_API_KEY" }]);
    expect(await globalKeys()).toEqual(["KEEP_ME"]);
    expect(
      await readProviderApiKey(sqlDatabase(env.DB), createCloudflareEnv(env), "deepseek")
    ).toEqual({
      id: expect.any(String),
      fields: { DEEPSEEK_API_KEY: "sk-secret-value" },
      displayName: "API key",
    });

    const again = await serviceFetch(URL_, { method: "POST" });
    expect(await again.json()).toMatchObject({ migrated: [], deleted: [], conflicts: [] });
  });

  it("keeps an original that differs from a key saved during the migration", async () => {
    await seedGlobalSecret("DEEPSEEK_API_KEY", "sk-original");
    const db = sqlDatabase(env.DB);
    const cfEnv = createCloudflareEnv(env);
    // An admin saves a different key after the migration's snapshot, just before its insert.
    let raced = false;
    const racing: SqlDatabase = new Proxy(db, {
      get(target, prop) {
        if (prop !== "batch") {
          // D1 methods use private fields, so they must run against the real binding.
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async (statements: Parameters<SqlDatabase["batch"]>[0]) => {
          if (!raced) {
            raced = true;
            await createProviderApiKey(
              db,
              cfEnv,
              "deepseek",
              { DEEPSEEK_API_KEY: "sk-saved-later" },
              { userId: null }
            );
          }
          return target.batch(statements);
        };
      },
    });

    const report = await migrateProviderSecrets({
      db: racing,
      env: cfEnv,
      encryptionKey: env.REPO_SECRETS_ENCRYPTION_KEY as string,
      actor: { userId: null },
      dryRun: false,
    });

    expect(report.migrated).toEqual([]);
    expect(report.deleted).toEqual([]);
    expect(await globalKeys()).toEqual(["DEEPSEEK_API_KEY"]);
    expect(await readProviderApiKey(db, cfEnv, "deepseek")).toEqual({
      id: expect.any(String),
      fields: { DEEPSEEK_API_KEY: "sk-saved-later" },
      displayName: "API key",
    });
  });

  it("creates no key for a provider that already has one, and keeps the original", async () => {
    await seedGlobalSecret("DEEPSEEK_API_KEY", "sk-original");
    const db = sqlDatabase(env.DB);
    const cfEnv = createCloudflareEnv(env);
    await createProviderApiKey(
      db,
      cfEnv,
      "deepseek",
      { DEEPSEEK_API_KEY: "sk-saved" },
      {
        userId: null,
      }
    );
    const report = await migrateProviderSecrets({
      db,
      env: cfEnv,
      encryptionKey: env.REPO_SECRETS_ENCRYPTION_KEY as string,
      actor: { userId: null },
      dryRun: false,
    });
    expect(report.migrated).toEqual([]);
    expect(await globalKeys()).toEqual(["DEEPSEEK_API_KEY"]);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM model_provider_accounts WHERE auth_kind = 'api_key'"
    ).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("rejects an invalid dryRun value", async () => {
    const response = await serviceFetch(`${URL_}?dryRun=maybe`, { method: "POST" });
    expect(response.status).toBe(400);
  });
});
