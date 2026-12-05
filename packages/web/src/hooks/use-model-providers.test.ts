import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/browser-api-fetch", () => ({ browserApiFetch: vi.fn() }));
vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({ hasPermission: () => true }),
}));

import { browserApiFetch } from "@/lib/browser-api-fetch";
import {
  addProviderApiKey,
  migrateProviderSecrets,
  removeProviderApiKey,
  renameProviderApiKey,
  updateProviderApiKey,
  verifyProviderApiKey,
} from "./use-model-providers";

const KEY_ID = "k".repeat(32);
const status = {
  id: "deepseek",
  subscription: null,
  apiKey: {
    configured: true,
    keys: [{ id: KEY_ID, displayName: "API key", isDefault: true, fields: {} }],
  },
};

function lastCall() {
  const [path, init] = vi.mocked(browserApiFetch).mock.calls.at(-1)!;
  return {
    path,
    method: init?.method,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  };
}

describe("model provider API key requests", () => {
  beforeEach(() => vi.resetAllMocks());

  it("adds a key with POST and returns its id", async () => {
    vi.mocked(browserApiFetch).mockResolvedValue(
      Response.json({ provider: status, keyId: KEY_ID }, { status: 201 })
    );
    await expect(
      addProviderApiKey("deepseek", { DEEPSEEK_API_KEY: "sk" }, "Prod")
    ).resolves.toEqual({
      provider: status,
      keyId: KEY_ID,
    });
    expect(lastCall()).toEqual({
      path: "/api/model-providers/deepseek/api-keys",
      method: "POST",
      body: { fields: { DEEPSEEK_API_KEY: "sk" }, displayName: "Prod" },
    });
  });

  it("updates, renames and removes one key by id", async () => {
    vi.mocked(browserApiFetch).mockImplementation(async () => Response.json({ provider: status }));
    await updateProviderApiKey("deepseek", KEY_ID, { project: "p" });
    expect(lastCall()).toMatchObject({
      path: `/api/model-providers/deepseek/api-keys/${KEY_ID}`,
      method: "PATCH",
      body: { fields: { project: "p" } },
    });
    await renameProviderApiKey("deepseek", KEY_ID, "CI");
    expect(lastCall().body).toEqual({ displayName: "CI" });

    vi.mocked(browserApiFetch).mockResolvedValue(new Response(null, { status: 204 }));
    await removeProviderApiKey("deepseek", KEY_ID);
    expect(lastCall()).toMatchObject({
      path: `/api/model-providers/deepseek/api-keys/${KEY_ID}`,
      method: "DELETE",
    });
  });

  it("verifies an unsaved key or a stored key by id", async () => {
    vi.mocked(browserApiFetch).mockImplementation(async () => Response.json({ ok: true }));
    await verifyProviderApiKey("deepseek", { fields: { DEEPSEEK_API_KEY: "sk" } });
    expect(lastCall()).toMatchObject({
      path: "/api/model-providers/deepseek/api-keys/verify",
      method: "POST",
      body: { fields: { DEEPSEEK_API_KEY: "sk" } },
    });
    await verifyProviderApiKey("deepseek", { keyId: KEY_ID });
    expect(lastCall()).toMatchObject({
      path: `/api/model-providers/deepseek/api-keys/${KEY_ID}/verify`,
      body: {},
    });
  });
});

describe("migrateProviderSecrets", () => {
  beforeEach(() => vi.resetAllMocks());
  const report = {
    dryRun: true,
    migrated: [],
    skipped: [],
    conflicts: [],
    deleted: [],
    leftovers: [],
  };

  it("posts a preview with dryRun and returns the parsed report", async () => {
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json(report));
    await expect(migrateProviderSecrets({ dryRun: true })).resolves.toEqual(report);
    expect(lastCall()).toEqual({
      path: "/api/admin/model-providers/migrate-secrets?dryRun=true",
      method: "POST",
      body: undefined,
    });
  });

  it("posts a real run without a query", async () => {
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json({ ...report, dryRun: false }));
    await migrateProviderSecrets({ dryRun: false });
    expect(lastCall().path).toBe("/api/admin/model-providers/migrate-secrets");
  });

  it("keeps the legacy OAuth subscription outcomes", async () => {
    const subscriptions = [{ provider: "openai", outcome: "connect_failed" }];
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json({ ...report, subscriptions }));
    await expect(migrateProviderSecrets({ dryRun: true })).resolves.toEqual({
      ...report,
      subscriptions,
    });
  });

  it("surfaces the API error message", async () => {
    vi.mocked(browserApiFetch).mockResolvedValue(
      Response.json({ error: "Forbidden" }, { status: 403 })
    );
    await expect(migrateProviderSecrets({ dryRun: false })).rejects.toThrow("Forbidden");
  });

  it("rejects a malformed report", async () => {
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json({ nope: true }));
    await expect(migrateProviderSecrets({ dryRun: true })).rejects.toThrow(
      "Invalid model provider response"
    );
  });
});
