import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ENABLED_MODELS } from "@open-inspect/shared/models";
import { MODEL_PROVIDERS } from "@open-inspect/shared/model-providers";
import { createProviderApiKey } from "../../src/db/provider-api-keys";
import { cleanD1TablesWithoutProviders } from "./cleanup";
import { serviceFetch, serviceFetchWithBindings, sqlDatabase } from "./helpers";

interface ProviderStatus {
  id: string;
  subscription: { connected: boolean; accounts: number } | null;
  apiKey: { configured: boolean; keys?: Array<Record<string, unknown>> } | null;
}

async function insertAccount(id: string, provider: string, status: string, archivedAt?: number) {
  await env.DB.prepare(
    `INSERT INTO model_provider_accounts
       (id, provider, display_name, status, created_at, updated_at, archived_at)
     VALUES (?, ?, ?, ?, 1, 1, ?)`
  )
    .bind(id, provider, `Account ${id}`, status, archivedAt ?? null)
    .run();
}

async function providers(): Promise<ProviderStatus[]> {
  const response = await serviceFetch("https://test.local/model-providers");
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  return (await response.json<{ providers: ProviderStatus[] }>()).providers;
}

describe("GET /model-providers", () => {
  beforeEach(cleanD1TablesWithoutProviders);

  it("requires authentication", async () => {
    expect((await SELF.fetch("https://test.local/model-providers")).status).toBe(401);
  });

  it("lists every catalog provider except hidden noop, all disconnected when empty", async () => {
    const hidden = await serviceFetchWithBindings(
      { ENABLE_NOOP_PROVIDER: undefined },
      "https://test.local/model-providers"
    );
    expect(hidden.status).toBe(200);
    expect(
      (await hidden.json<{ providers: ProviderStatus[] }>()).providers.map((p) => p.id)
    ).toEqual(MODEL_PROVIDERS.filter((p) => p.id !== "noop").map((p) => p.id));

    // The integration environment enables noop (ENABLE_NOOP_PROVIDER).
    const list = await providers();
    expect(list.map((p) => p.id)).toEqual(MODEL_PROVIDERS.map((p) => p.id));
    expect(list.every((p) => !p.subscription?.connected && !p.apiKey?.configured)).toBe(true);
    expect(list.find((p) => p.id === "deepseek")).toEqual({
      id: "deepseek",
      subscription: null,
      apiKey: { configured: false },
    });
  });

  it("counts only active, unarchived accounts", async () => {
    await insertAccount("a1", "openai", "active");
    await insertAccount("a2", "openai", "active");
    await insertAccount("a3", "openai", "disabled");
    await insertAccount("a4", "openai", "reconnect_required");
    await insertAccount("a5", "openai", "active", 5);
    await insertAccount("a6", "xai", "disabled");

    const list = await providers();
    expect(list.find((p) => p.id === "openai")?.subscription).toEqual({
      connected: true,
      accounts: 2,
    });
    expect(list.find((p) => p.id === "xai")?.subscription).toEqual({
      connected: false,
      accounts: 0,
    });
  });

  it("detects stored provider API keys without returning secret values", async () => {
    await createProviderApiKey(
      sqlDatabase(env.DB),
      env,
      "deepseek",
      { DEEPSEEK_API_KEY: "sk-super-secret-value" },
      { userId: null }
    );
    const response = await serviceFetch("https://test.local/model-providers");
    const text = await response.text();
    expect(text).not.toContain("sk-super-secret-value");
    const list = (JSON.parse(text) as { providers: ProviderStatus[] }).providers;
    expect(list.find((p) => p.id === "deepseek")?.apiKey).toEqual({
      configured: true,
      keys: [
        {
          id: expect.any(String),
          displayName: "API key",
          isDefault: true,
          createdAt: expect.any(Number),
          fields: { DEEPSEEK_API_KEY: { kind: "secret", set: true, last4: "alue" } },
        },
      ],
    });
    expect(list.find((p) => p.id === "openai")?.apiKey).toEqual({ configured: false });
  });

  it("omits the key list for callers without provider_accounts.read", async () => {
    await createProviderApiKey(
      sqlDatabase(env.DB),
      env,
      "deepseek",
      { DEEPSEEK_API_KEY: "sk-super-secret-value" },
      { userId: null }
    );
    const response = await serviceFetch("https://test.local/model-providers", {
      as: { userId: "66666666666666666666666666666666", role: "viewer" },
    });
    expect(response.status).toBe(200);
    const list = (await response.json<{ providers: ProviderStatus[] }>()).providers;
    expect(list.find((p) => p.id === "deepseek")?.apiKey).toEqual({ configured: true });
  });

  it("is readable by the bots that read model preferences", async () => {
    expect(
      (await serviceFetch("https://test.local/model-providers", { service: "slack-bot" })).status
    ).toBe(200);
  });
});

describe("GET /model-preferences connectedProviders", () => {
  beforeEach(cleanD1TablesWithoutProviders);

  it("is empty with no connected provider", async () => {
    const response = await serviceFetch("https://test.local/model-preferences");
    expect(await response.json()).toEqual({
      enabledModels: DEFAULT_ENABLED_MODELS,
      revision: 0,
      connectedProviders: [],
      providerConnections: [],
    });
  });

  it("lists providers connected by subscription or API key", async () => {
    await insertAccount("a1", "openai", "active");
    await createProviderApiKey(
      sqlDatabase(env.DB),
      env,
      "deepseek",
      { DEEPSEEK_API_KEY: "sk-x" },
      { userId: null }
    );
    const response = await serviceFetch("https://test.local/model-preferences?strict=true");
    expect(response.status).toBe(200);
    const body = await response.json<{
      connectedProviders: string[];
      providerConnections: unknown[];
    }>();
    expect(body.connectedProviders.sort()).toEqual(["deepseek", "openai"]);
    // Per credential kind, so a harness can tell whether it can use the connection.
    expect(body.providerConnections).toEqual([
      { id: "openai", apiKey: false, subscription: true },
      { id: "deepseek", apiKey: true, subscription: false },
    ]);
  });
});
