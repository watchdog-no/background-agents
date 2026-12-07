import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { generateEncryptionKey } from "../../src/auth/crypto";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { D1ModelProviderAccountAtomicWriter } from "../../src/db/model-provider-account-atomic-writer";
import { ProviderCredentialStore } from "../../src/db/provider-account-credentials";
import { createProviderApiKey, listProviderApiKeysTolerant } from "../../src/db/provider-api-keys";
import { cleanD1Tables } from "./cleanup";
import { sqlDatabase } from "./helpers";

const now = 1_700_000_000_000;

async function seedUser(id: string, displayName: string | null, email: string | null) {
  await env.DB.prepare(
    "INSERT INTO users (id, display_name, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(id, displayName, email, now, now)
    .run();
}

describe("provider account metadata", () => {
  beforeEach(cleanD1Tables);

  it("stores metadata at create and lists it with the creator's name", async () => {
    await seedUser("user-1", "Ada Lovelace", "ada@example.com");
    await seedUser("user-2", " ", "grace@example.com");
    const accounts = new ModelProviderAccountStore(env.DB);
    await accounts.create({
      id: "account-1",
      provider: "openai",
      displayName: "Team ChatGPT",
      externalAccountId: "acct-1",
      actorId: "user-1",
      metadata: { email: "team@example.com", plan: "plus" },
      now,
    });
    await accounts.create({
      id: "account-2",
      provider: "xai",
      displayName: "Grok",
      actorId: "user-2",
      now,
    });

    const listed = await accounts.list();
    const openai = listed.find((account) => account.id === "account-1");
    expect(openai).toMatchObject({
      createdByName: "Ada Lovelace",
      metadata: { email: "team@example.com", plan: "plus" },
    });
    const xai = listed.find((account) => account.id === "account-2");
    // A blank display name falls back to the creator's email; no metadata stays absent.
    expect(xai?.createdByName).toBe("grace@example.com");
    expect(xai).not.toHaveProperty("metadata");
  });

  it("refreshes metadata on reconnect and keeps it when the reconnect reports none", async () => {
    await seedUser("user-1", "Ada Lovelace", null);
    const key = generateEncryptionKey();
    const accounts = new ModelProviderAccountStore(env.DB);
    const credentials = new ProviderCredentialStore(env.DB, key);
    const writer = new D1ModelProviderAccountAtomicWriter(env.DB, key);
    await accounts.create({
      id: "reconnect",
      provider: "openai",
      displayName: "Reconnect",
      externalAccountId: "acct-r",
      metadata: { email: "old@example.com" },
      now,
    });
    await credentials.create({
      providerAccountId: "reconnect",
      provider: "openai",
      credentialSchemaVersion: 1,
      payload: { refreshToken: "secret-1" },
      now,
    });
    const base = {
      providerAccountId: "reconnect",
      provider: "openai" as const,
      credentialSchemaVersion: 1,
      externalAccountId: "acct-r",
      status: "active" as const,
      actorId: "user-1",
      lastVerifiedAt: now + 1,
      now: now + 1,
    };

    await writer.reconnectCredentialAndAccount({
      ...base,
      expectedCredentialVersion: 1,
      payload: { refreshToken: "secret-2" },
      metadata: { email: "new@example.com", plan: "pro" },
    });
    await expect(accounts.getById("reconnect")).resolves.toMatchObject({
      metadata: { email: "new@example.com", plan: "pro" },
    });

    await writer.reconnectCredentialAndAccount({
      ...base,
      expectedCredentialVersion: 2,
      payload: { refreshToken: "secret-3" },
    });
    await expect(accounts.getById("reconnect")).resolves.toMatchObject({
      metadata: { email: "new@example.com", plan: "pro" },
    });
  });

  it("merges partial claims into stored metadata and clears it on null", async () => {
    await seedUser("user-1", "Ada Lovelace", null);
    const key = generateEncryptionKey();
    const accounts = new ModelProviderAccountStore(env.DB);
    const credentials = new ProviderCredentialStore(env.DB, key);
    const writer = new D1ModelProviderAccountAtomicWriter(env.DB, key);
    await accounts.create({
      id: "merge",
      provider: "openai",
      displayName: "Merge",
      externalAccountId: "acct-m",
      metadata: { email: "a@example.com", organizationName: "Org" },
      now,
    });
    await credentials.create({
      providerAccountId: "merge",
      provider: "openai",
      credentialSchemaVersion: 1,
      payload: { refreshToken: "secret-1" },
      now,
    });
    const base = {
      providerAccountId: "merge",
      provider: "openai" as const,
      credentialSchemaVersion: 1,
      externalAccountId: "acct-m",
      status: "active" as const,
      actorId: "user-1",
      lastVerifiedAt: now + 1,
      now: now + 1,
    };

    await writer.reconnectCredentialAndAccount({
      ...base,
      expectedCredentialVersion: 1,
      payload: { refreshToken: "secret-2" },
      metadata: { plan: "pro" },
    });
    await expect(accounts.getById("merge")).resolves.toMatchObject({
      metadata: { email: "a@example.com", organizationName: "Org", plan: "pro" },
    });

    await writer.reconnectCredentialAndAccount({
      ...base,
      expectedCredentialVersion: 2,
      payload: { refreshToken: "secret-3" },
      metadata: null,
    });
    const cleared = await accounts.getById("merge");
    expect(cleared).not.toHaveProperty("metadata");
  });

  it("merges refreshed metadata with the fenced refresh completion", async () => {
    const key = generateEncryptionKey();
    const accounts = new ModelProviderAccountStore(env.DB);
    const credentials = new ProviderCredentialStore(env.DB, key);
    const writer = new D1ModelProviderAccountAtomicWriter(env.DB, key);
    await accounts.create({
      id: "refresh",
      provider: "openai",
      displayName: "Refresh",
      externalAccountId: "acct-f",
      metadata: { email: "a@example.com", plan: "plus" },
      now,
    });
    await credentials.create({
      providerAccountId: "refresh",
      provider: "openai",
      credentialSchemaVersion: 1,
      payload: { refreshToken: "secret-1" },
      now,
    });
    const complete = async (version: number, metadata: { plan: string } | null) => {
      const claim = await credentials.tryBeginExchange("refresh", version, "owner", "active", now);
      if (!claim.acquired) throw new Error("claim not acquired");
      return writer.completeRefreshCredentialAndMetadata(
        {
          providerAccountId: "refresh",
          provider: "openai",
          credentialSchemaVersion: 1,
          payload: { refreshToken: `secret-${version + 1}` },
          expectedCredentialVersion: version,
          exchangeGeneration: claim.generation,
          exchangeOwner: "owner",
          expectedAccountStatus: "active",
          now: now + version,
        },
        metadata
      );
    };

    await expect(complete(1, { plan: "pro" })).resolves.toBe(true);
    await expect(accounts.getById("refresh")).resolves.toMatchObject({
      metadata: { email: "a@example.com", plan: "pro" },
    });
    await expect(complete(2, null)).resolves.toBe(true);
    expect(await accounts.getById("refresh")).not.toHaveProperty("metadata");
  });

  it("ignores malformed stored metadata instead of failing the list", async () => {
    const accounts = new ModelProviderAccountStore(env.DB);
    await accounts.create({ id: "bad", provider: "openai", displayName: "Bad", now });
    await env.DB.prepare("UPDATE model_provider_accounts SET metadata = ? WHERE id = ?")
      .bind('{"email": 5, "token": "x"}', "bad")
      .run();

    const [account] = await accounts.list();
    expect(account).not.toHaveProperty("metadata");
  });

  it("reports who added an API key and when", async () => {
    await seedUser("user-1", "Ada Lovelace", null);
    const db = sqlDatabase(env.DB);
    const storeEnv = { PROVIDER_ACCOUNTS_ENCRYPTION_KEY: generateEncryptionKey() };
    const before = Date.now();
    await createProviderApiKey(
      db,
      storeEnv,
      "openai",
      { OPENAI_API_KEY: "sk-integration-secret-value" },
      { userId: "user-1" }
    );

    const [key] = await listProviderApiKeysTolerant(db, storeEnv, "openai");
    expect(key.createdByName).toBe("Ada Lovelace");
    expect(key.createdAt).toBeGreaterThanOrEqual(before);
  });
});
