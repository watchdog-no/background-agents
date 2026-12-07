import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { encryptToken } from "../../src/auth/crypto";
import { createCloudflareEnv } from "../../src/cloudflare/platform";
import { readProviderApiKey, createProviderApiKey } from "../../src/db/provider-api-keys";
import { migrateProviderSecrets } from "../../src/model-providers/migrate-secrets";
import type { SqlDatabase } from "../../src/db/sql-database";
import { cleanD1TablesWithoutProviders } from "./cleanup";
import { seedActiveUser, serviceFetch, sqlDatabase } from "./helpers";
import { ModelProviderAccountAdapterRegistry } from "../../src/auth/model-provider-account-adapters";
import { OpenAIModelProviderAccountAdapter } from "../../src/auth/model-provider-account-openai-adapter";
import { XaiModelProviderAccountAdapter } from "../../src/auth/model-provider-account-xai-adapter";
import { getProviderConnections } from "../../src/model-providers/connection-status";
import { resolveSessionProviderAuth } from "../../src/session/provider-account-resolution";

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
  beforeEach(cleanD1TablesWithoutProviders);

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

describe("legacy OAuth secrets in the provider secret migration", () => {
  const ADMIN = "a".repeat(32);
  /** A ChatGPT access token whose payload names the account, as OpenAI's do. */
  const accessToken = (accountId: string) =>
    `${btoa("{}")}.${btoa(JSON.stringify({ chatgpt_account_id: accountId }))}.sig`;
  const refreshes: string[] = [];
  /** Adapters whose provider refresh is stubbed: it rotates the token as the providers do. */
  const adapters = new ModelProviderAccountAdapterRegistry([
    new OpenAIModelProviderAccountAdapter(async (refreshToken) => {
      refreshes.push(refreshToken);
      return {
        access_token: accessToken("acct-1"),
        refresh_token: `${refreshToken}-rotated`,
        expires_in: 3600,
      };
    }),
    new XaiModelProviderAccountAdapter(async (refreshToken) => {
      refreshes.push(refreshToken);
      if (refreshToken === "rt-revoked") throw new Error("invalid_grant");
      // A legacy token refresh lands while the account is being connected.
      if (refreshToken === "rt-raced") {
        await env.DB.prepare("UPDATE global_secrets SET encrypted_value = ? WHERE key = ?")
          .bind(
            await encryptToken("rt-newer", env.REPO_SECRETS_ENCRYPTION_KEY as string),
            "XAI_OAUTH_REFRESH_TOKEN"
          )
          .run();
      }
      return { access_token: "xai-access", refresh_token: `${refreshToken}-rotated` };
    }),
  ]);
  const run = (dryRun: boolean) =>
    migrateProviderSecrets(
      {
        db: sqlDatabase(env.DB),
        env: createCloudflareEnv(env),
        encryptionKey: env.REPO_SECRETS_ENCRYPTION_KEY as string,
        actor: { userId: ADMIN },
        dryRun,
      },
      { adapters }
    );

  beforeEach(async () => {
    await cleanD1TablesWithoutProviders();
    await seedActiveUser(ADMIN);
    refreshes.length = 0;
  });

  it("previews without refreshing the token or changing anything", async () => {
    await seedGlobalSecret("OPENAI_OAUTH_REFRESH_TOKEN", "rt-openai");
    await seedGlobalSecret("OPENAI_OAUTH_ACCOUNT_ID", "acct-1");
    const report = await run(true);
    expect(report.subscriptions).toEqual([{ provider: "openai", outcome: "migrated" }]);
    expect(report.deleted).toEqual([
      { scope: { kind: "global" }, key: "OPENAI_OAUTH_REFRESH_TOKEN" },
      { scope: { kind: "global" }, key: "OPENAI_OAUTH_ACCOUNT_ID" },
    ]);
    expect(refreshes).toEqual([]);
    expect(await globalKeys()).toEqual(["OPENAI_OAUTH_ACCOUNT_ID", "OPENAI_OAUTH_REFRESH_TOKEN"]);
  });

  it("connects the provider as its default subscription account and deletes the secrets", async () => {
    await seedGlobalSecret("OPENAI_OAUTH_REFRESH_TOKEN", "rt-openai");
    await seedGlobalSecret("OPENAI_OAUTH_ACCESS_TOKEN", accessToken("acct-1"));
    await seedGlobalSecret("OPENAI_OAUTH_ACCESS_TOKEN_EXPIRES_AT", "1");
    await seedGlobalSecret("KEEP_ME", "x");
    const db = sqlDatabase(env.DB);
    const cfEnv = createCloudflareEnv(env);
    expect(await getProviderConnections(db, cfEnv)).toEqual([]);

    const report = await run(false);

    expect(report.subscriptions).toEqual([{ provider: "openai", outcome: "migrated" }]);
    expect(refreshes).toEqual(["rt-openai"]);
    expect(await globalKeys()).toEqual(["KEEP_ME"]);
    expect(await getProviderConnections(db, cfEnv)).toEqual([
      { id: "openai", apiKey: false, subscription: true },
    ]);
    // New OpenCode sessions resolve the migrated account, not the legacy path.
    const auth = await resolveSessionProviderAuth(db, { harness: "opencode", unattended: false });
    expect(auth.find((entry) => entry.provider === "openai")).toMatchObject({
      authMode: "provider_account",
      selectionSource: "installation_default",
    });
    // Idempotent: nothing left to migrate.
    expect((await run(false)).subscriptions).toEqual([]);
  });

  it("keeps the secrets when the provider refuses the token", async () => {
    await seedGlobalSecret("XAI_OAUTH_REFRESH_TOKEN", "rt-revoked");
    const report = await run(false);
    expect(report.subscriptions).toEqual([{ provider: "xai", outcome: "connect_failed" }]);
    expect(report.deleted).toEqual([]);
    expect(await globalKeys()).toEqual(["XAI_OAUTH_REFRESH_TOKEN"]);
    expect(await getProviderConnections(sqlDatabase(env.DB), createCloudflareEnv(env))).toEqual([]);
  });

  it("leaves a provider that already has a subscription account alone", async () => {
    await seedGlobalSecret("XAI_OAUTH_REFRESH_TOKEN", "rt-first");
    await run(false);
    await seedGlobalSecret("XAI_OAUTH_REFRESH_TOKEN", "rt-second");
    const report = await run(false);
    expect(report.subscriptions).toEqual([{ provider: "xai", outcome: "already_connected" }]);
    expect(refreshes).toEqual(["rt-first"]);
    expect(await globalKeys()).toEqual(["XAI_OAUTH_REFRESH_TOKEN"]);
  });

  it("keeps a global secret that changed while the account was being connected", async () => {
    await seedGlobalSecret("XAI_OAUTH_REFRESH_TOKEN", "rt-raced");
    await seedGlobalSecret("XAI_OAUTH_ACCESS_TOKEN", "xai-access-old");
    const report = await run(false);
    expect(report.subscriptions).toEqual([{ provider: "xai", outcome: "migrated" }]);
    expect(report.deleted).toEqual([{ scope: { kind: "global" }, key: "XAI_OAUTH_ACCESS_TOKEN" }]);
    expect(report.leftovers).toEqual([
      { scope: { kind: "global" }, key: "XAI_OAUTH_REFRESH_TOKEN" },
    ]);
    expect(await globalKeys()).toEqual(["XAI_OAUTH_REFRESH_TOKEN"]);
  });

  describe("scoped legacy OAuth secrets", () => {
    const scopedLeftovers = [
      { scope: { kind: "environment", id: "env-1" }, key: "XAI_OAUTH_REFRESH_TOKEN" },
      { scope: { kind: "repo", id: "acme/platform/repo" }, key: "OPENAI_OAUTH_REFRESH_TOKEN" },
    ];

    beforeEach(async () => {
      const now = Date.now();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO repo_secrets
           (repo_id, repo_owner, repo_name, key, encrypted_value, created_at, updated_at)
           VALUES (7, 'acme/platform', 'repo', 'OPENAI_OAUTH_REFRESH_TOKEN', 'ciphertext', ?, ?)`
        ).bind(now, now),
        env.DB.prepare(
          `INSERT INTO environments (id, name, created_at, updated_at)
           VALUES ('env-1', 'Environment', ?, ?)`
        ).bind(now, now),
        env.DB.prepare(
          `INSERT INTO environment_secrets
           (environment_id, key, encrypted_value, created_at, updated_at)
           VALUES ('env-1', 'XAI_OAUTH_REFRESH_TOKEN', 'ciphertext', ?, ?)`
        ).bind(now, now),
      ]);
    });

    it("are reported when there is no global legacy secret", async () => {
      for (const dryRun of [true, false]) {
        const report = await run(dryRun);
        expect(report.subscriptions).toEqual([]);
        expect(report.leftovers).toEqual(scopedLeftovers);
      }
    });

    it("are reported for both providers whatever the global outcome", async () => {
      // OpenAI incomplete (no account identity); xAI refused by the provider.
      await seedGlobalSecret("OPENAI_OAUTH_REFRESH_TOKEN", "rt-openai");
      await seedGlobalSecret("XAI_OAUTH_REFRESH_TOKEN", "rt-revoked");
      const report = await run(false);
      expect(report.subscriptions).toEqual([
        { provider: "openai", outcome: "incomplete" },
        { provider: "xai", outcome: "connect_failed" },
      ]);
      expect(report.leftovers).toEqual(scopedLeftovers);
    });
  });
});

describe("amazon-bedrock secret migration", () => {
  beforeEach(cleanD1TablesWithoutProviders);

  const KEY = "ABSKQmVkcm9ja0FQSUtleS1zZWNyZXQ=";

  it("moves the bearer key and region into the provider store and removes the originals", async () => {
    await seedGlobalSecret("AWS_BEARER_TOKEN_BEDROCK", KEY);
    await seedGlobalSecret("AWS_BEDROCK_REGION", "eu-west-1");
    await seedGlobalSecret("AWS_REGION", "us-east-1");

    const response = await serviceFetch(URL_, { method: "POST" });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain(KEY);
    expect(await globalKeys()).toEqual(["AWS_REGION"]);
    expect(
      await readProviderApiKey(sqlDatabase(env.DB), createCloudflareEnv(env), "amazon-bedrock")
    ).toMatchObject({ fields: { apiKey: KEY, region: "eu-west-1" }, displayName: "API key" });
  });

  it("leaves a key containing whitespace in place and reports it as invalid", async () => {
    await seedGlobalSecret("AWS_BEARER_TOKEN_BEDROCK", "not a key");
    await seedGlobalSecret("AWS_BEDROCK_REGION", "us-east-1");

    const response = await serviceFetch(URL_, { method: "POST" });
    expect(response.status).toBe(200);
    const body = await response.json<{
      migrated: unknown[];
      skipped: Array<{ provider: string; reason: string }>;
    }>();
    expect(body.migrated).toEqual([]);
    expect(body.skipped).toContainEqual({ provider: "amazon-bedrock", reason: "invalid" });
    expect(await globalKeys()).toEqual(["AWS_BEARER_TOKEN_BEDROCK", "AWS_BEDROCK_REGION"]);
  });

  it("leaves a key without a region in place and reports it as incomplete", async () => {
    await seedGlobalSecret("AWS_BEARER_TOKEN_BEDROCK", KEY);

    const response = await serviceFetch(URL_, { method: "POST" });
    const body = await response.json<{ skipped: Array<{ provider: string; reason: string }> }>();
    expect(body.skipped).toContainEqual({ provider: "amazon-bedrock", reason: "incomplete" });
    expect(await globalKeys()).toEqual(["AWS_BEARER_TOKEN_BEDROCK"]);
  });
});
