import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { encryptToken } from "../../src/auth/crypto";
import { resolveSessionProviderAuth } from "../../src/session/provider-account-resolution";
import { cleanD1TablesWithoutProviders } from "./cleanup";
import { serviceFetch } from "./helpers";

/**
 * Upgrade state after migration 0113 on a real deployment: a default row whose legacy
 * unattended_mode is 'api_key', its connection a subscription account, and no API key stored yet.
 */
const SUBSCRIPTION_ID = "c".repeat(32);

async function seedLegacyDefault() {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO model_provider_accounts
         (id, provider, display_name, status, created_at, updated_at)
       VALUES (?, 'openai', 'ChatGPT', 'active', 1, 1)`
    ).bind(SUBSCRIPTION_ID),
    env.DB.prepare(
      `INSERT INTO model_provider_account_defaults
         (provider, provider_account_id, unattended_mode, created_at, updated_at)
       VALUES ('openai', ?, 'api_key', 1, 1)`
    ).bind(SUBSCRIPTION_ID),
  ]);
}

async function row() {
  return env.DB.prepare(
    `SELECT provider_account_id AS connection, default_api_key_account_id AS key, unattended_mode AS mode
     FROM model_provider_account_defaults WHERE provider = 'openai'`
  ).first<{ connection: string; key: string | null; mode: string }>();
}

function api(path: string, method: string, body?: unknown) {
  return serviceFetch(`https://test.local${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function openai(harness: "codex" | "opencode", unattended: boolean) {
  const auth = await resolveSessionProviderAuth(env.DB, { harness, unattended });
  return auth.find((item) => item.provider === "openai");
}

describe("legacy unattended_mode api_key default awaiting its first key", () => {
  beforeEach(cleanD1TablesWithoutProviders);

  it("keeps the subscription for interactive sessions and sends unattended ones to the API key", async () => {
    await seedLegacyDefault();
    for (const harness of ["codex", "opencode"] as const) {
      expect(await openai(harness, false)).toMatchObject({
        authMode: "provider_account",
        providerAccountId: SUBSCRIPTION_ID,
      });
      expect(await openai(harness, true)).toEqual({
        provider: "openai",
        authMode: "api_key",
        selectionSource: "unattended_policy",
      });
    }
    const defaults = await (
      await api("/model-provider-account-defaults", "GET")
    ).json<{
      defaults: Array<{ providerAccountId: string }>;
    }>();
    expect(defaults.defaults).toMatchObject([{ providerAccountId: SUBSCRIPTION_ID }]);
  });

  it("converts to the first key added through POST /api-keys", async () => {
    await seedLegacyDefault();
    const response = await api("/model-providers/openai/api-keys", "POST", {
      fields: { OPENAI_API_KEY: "sk-first" },
    });
    expect(response.status).toBe(201);
    const { keyId } = await response.json<{ keyId: string }>();
    expect(await row()).toEqual({ connection: keyId, key: keyId, mode: "provider_account" });
    for (const unattended of [false, true]) {
      expect(await openai("codex", unattended)).toMatchObject({
        authMode: "api_key",
        apiKeyAccountId: keyId,
      });
    }
  });

  it("converts to the key created by the secret migration", async () => {
    await seedLegacyDefault();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO global_secrets (key, encrypted_value, created_at, updated_at) VALUES (?, ?, ?, ?)"
    )
      .bind(
        "OPENAI_API_KEY",
        await encryptToken("sk-migrated", env.REPO_SECRETS_ENCRYPTION_KEY as string),
        now,
        now
      )
      .run();
    const response = await api("/admin/model-providers/migrate-secrets", "POST");
    expect(response.status).toBe(200);
    const stored = await row();
    expect(stored?.mode).toBe("provider_account");
    expect(stored?.connection).toBe(stored?.key);
    expect(stored?.key).not.toBeNull();
  });

  it("clears the flag when a default is chosen explicitly", async () => {
    await seedLegacyDefault();
    const { keyId } = await (
      await api("/model-providers/openai/api-keys", "POST", {
        fields: { OPENAI_API_KEY: "sk-first" },
      })
    ).json<{ keyId: string }>();
    const toSubscription = await api("/model-provider-account-defaults/openai", "PUT", {
      providerAccountId: SUBSCRIPTION_ID,
    });
    expect(toSubscription.status).toBe(200);
    expect(await row()).toEqual({
      connection: SUBSCRIPTION_ID,
      key: keyId,
      mode: "provider_account",
    });
    expect(await openai("codex", true)).toMatchObject({
      authMode: "provider_account",
      providerAccountId: SUBSCRIPTION_ID,
    });
  });

  it("clears the flag on Make default for the subscription before any key exists", async () => {
    await seedLegacyDefault();
    const response = await api("/model-provider-account-defaults/openai", "PUT", {
      providerAccountId: SUBSCRIPTION_ID,
    });
    expect(response.status).toBe(200);
    expect((await row())?.mode).toBe("provider_account");
    expect(await openai("codex", true)).toMatchObject({ authMode: "provider_account" });
  });
});
