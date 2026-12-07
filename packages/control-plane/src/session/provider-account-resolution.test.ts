import type { SubscriptionProviderId } from "@open-inspect/shared/types/provider-accounts";
import { describe, expect, it, vi } from "vitest";
import type { ModelProviderAccount } from "../db/model-provider-accounts";
import type { ProviderDefault } from "../db/provider-account-defaults";
import { resolveProviderAccountSelections } from "./provider-account-resolution";

const OPENAI_ACCOUNT_ID = "1".repeat(32);
const XAI_ACCOUNT_ID = "2".repeat(32);
const ANTHROPIC_ACCOUNT_ID = "3".repeat(32);
const KEY_ID = "4".repeat(32);

function account(
  id: string,
  provider: SubscriptionProviderId,
  overrides: Partial<ModelProviderAccount> = {}
): ModelProviderAccount {
  return {
    id,
    provider,
    displayName: provider,
    externalAccountId: null,
    status: "active",
    createdBy: null,
    updatedBy: null,
    lastVerifiedAt: null,
    lastUsedAt: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    ...overrides,
  };
}

function providerDefault(
  provider: SubscriptionProviderId,
  providerAccountId: string,
  defaultApiKeyAccountId: string | null = null
): ProviderDefault {
  return {
    provider,
    providerAccountId,
    defaultApiKeyAccountId,
    createdBy: null,
    updatedBy: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function stores(
  options: {
    defaults?: ProviderDefault[];
    accounts?: ModelProviderAccount[];
    apiKeyIds?: string[];
    legacyApiKeyOnly?: Array<"openai" | "xai">;
  } = {}
) {
  const defaults = new Map((options.defaults ?? []).map((item) => [item.provider, item]));
  const accounts = new Map((options.accounts ?? []).map((item) => [item.id, item]));
  return {
    defaults: {
      lookup: vi.fn(async (provider: "openai" | "xai") => ({
        default: defaults.get(provider) ?? null,
        legacyApiKeyOnly: options.legacyApiKeyOnly?.includes(provider) ?? false,
      })),
    },
    accounts: { getById: vi.fn(async (id: string) => accounts.get(id) ?? null) },
    adapters: { get: vi.fn(() => ({})) },
    apiKeys: {
      exists: vi.fn(async (_provider: string, keyId: string) =>
        (options.apiKeyIds ?? []).includes(keyId)
      ),
      hasAny: vi.fn(async () => (options.apiKeyIds ?? []).length > 0),
    },
  };
}

describe("Codex connected-account scope", () => {
  it("falls back to the API key with no selection or default, never legacy OAuth", async () => {
    const fallback = await resolveProviderAccountSelections(
      { harness: "codex", unattended: false },
      stores()
    );
    expect(fallback.find((item) => item.provider === "openai")).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "api_key_fallback",
    });
    const resolved = await resolveProviderAccountSelections(
      { harness: "codex", unattended: false, explicit: { openai: { mode: "api_key" } } },
      stores()
    );
    expect(resolved[0]).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "explicit",
    });
  });
  it("ignores unreachable stale provider selections without validating their accounts", async () => {
    const deps = stores();
    const resolved = await resolveProviderAccountSelections(
      {
        harness: "codex",
        unattended: false,
        explicit: {
          openai: { mode: "api_key" },
          anthropic: { mode: "provider_account", accountId: ANTHROPIC_ACCOUNT_ID },
          xai: { mode: "provider_account", accountId: XAI_ACCOUNT_ID },
        },
      },
      deps
    );
    expect(deps.accounts.getById).not.toHaveBeenCalled();
    expect(resolved).toEqual([
      { provider: "openai", authMode: "api_key", selectionSource: "explicit" },
      { provider: "xai", authMode: "api_key", selectionSource: "harness_fallback" },
      { provider: "anthropic", authMode: "api_key", selectionSource: "harness_fallback" },
    ]);
  });
  it("binds a connected default account for interactive and unattended sessions alike", async () => {
    const deps = stores({
      defaults: [providerDefault("openai", OPENAI_ACCOUNT_ID, KEY_ID)],
      accounts: [account(OPENAI_ACCOUNT_ID, "openai")],
      apiKeyIds: [KEY_ID],
    });
    for (const unattended of [false, true]) {
      const [openai] = await resolveProviderAccountSelections(
        { harness: "codex", unattended },
        deps
      );
      expect(openai).toMatchObject({
        authMode: "provider_account",
        providerAccountId: OPENAI_ACCOUNT_ID,
      });
    }
  });

  it("binds the default connection when it is an API key, recording the key", async () => {
    const deps = stores({
      defaults: [providerDefault("openai", KEY_ID, KEY_ID)],
      apiKeyIds: [KEY_ID],
    });
    const [interactive] = await resolveProviderAccountSelections(
      { harness: "codex", unattended: false },
      deps
    );
    expect(interactive).toEqual({
      provider: "openai",
      authMode: "api_key",
      apiKeyAccountId: KEY_ID,
      selectionSource: "installation_default",
    });
    const [unattended] = await resolveProviderAccountSelections(
      { harness: "codex", unattended: true },
      deps
    );
    expect(unattended).toMatchObject({
      apiKeyAccountId: KEY_ID,
      selectionSource: "unattended_policy",
    });
  });

  it("uses the default API key when the harness cannot use the default account", async () => {
    const deps = stores({
      defaults: [providerDefault("anthropic", ANTHROPIC_ACCOUNT_ID, KEY_ID)],
      accounts: [account(ANTHROPIC_ACCOUNT_ID, "anthropic")],
      apiKeyIds: [KEY_ID],
    });
    const anthropic = (
      await resolveProviderAccountSelections({ harness: "codex", unattended: false }, deps)
    ).find((item) => item.provider === "anthropic");
    expect(anthropic).toEqual({
      provider: "anthropic",
      authMode: "api_key",
      apiKeyAccountId: KEY_ID,
      selectionSource: "harness_fallback",
    });
  });

  it("resolves an explicit API key to the chosen key or the default key", async () => {
    const OTHER_KEY_ID = "5".repeat(32);
    const deps = stores({
      defaults: [providerDefault("openai", OPENAI_ACCOUNT_ID, KEY_ID)],
      accounts: [account(OPENAI_ACCOUNT_ID, "openai")],
      apiKeyIds: [KEY_ID, OTHER_KEY_ID],
    });
    const pick = async (explicit: { mode: "api_key"; accountId?: string }) =>
      (
        await resolveProviderAccountSelections(
          { harness: "codex", unattended: false, explicit: { openai: explicit } },
          deps
        )
      )[0];
    expect(await pick({ mode: "api_key", accountId: OTHER_KEY_ID })).toEqual({
      provider: "openai",
      authMode: "api_key",
      apiKeyAccountId: OTHER_KEY_ID,
      selectionSource: "explicit",
    });
    expect(await pick({ mode: "api_key" })).toMatchObject({ apiKeyAccountId: KEY_ID });
    await expect(pick({ mode: "api_key", accountId: "6".repeat(32) })).rejects.toThrow(
      "API key was not found"
    );
  });

  it("keeps a legacy unattended API-key policy: interactive uses the account, unattended the key", async () => {
    const deps = stores({
      defaults: [providerDefault("openai", OPENAI_ACCOUNT_ID)],
      accounts: [account(OPENAI_ACCOUNT_ID, "openai")],
      legacyApiKeyOnly: ["openai"],
    });
    const [interactive] = await resolveProviderAccountSelections(
      { harness: "codex", unattended: false },
      deps
    );
    expect(interactive).toMatchObject({
      authMode: "provider_account",
      providerAccountId: OPENAI_ACCOUNT_ID,
    });
    const [unattended] = await resolveProviderAccountSelections(
      { harness: "codex", unattended: true },
      deps
    );
    expect(unattended).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "unattended_policy",
    });
  });

  it("sends a legacy unattended policy to the default key when one exists", async () => {
    const deps = stores({
      defaults: [providerDefault("openai", OPENAI_ACCOUNT_ID, KEY_ID)],
      accounts: [account(OPENAI_ACCOUNT_ID, "openai")],
      apiKeyIds: [KEY_ID],
      legacyApiKeyOnly: ["openai"],
    });
    const [unattended] = await resolveProviderAccountSelections(
      { harness: "codex", unattended: true },
      deps
    );
    expect(unattended).toMatchObject({ authMode: "api_key", apiKeyAccountId: KEY_ID });
  });
});

describe("lazy google-vertex snapshot rows", () => {
  const vertex = (resolved: Array<{ provider: string }>) =>
    resolved.filter((item) => item.provider === "google-vertex");

  it("writes no google-vertex row when nothing is selected", async () => {
    const resolved = await resolveProviderAccountSelections(
      { harness: "opencode", unattended: false },
      stores()
    );
    expect(vertex(resolved)).toEqual([]);
    expect(resolved.map((item) => item.provider).sort()).toEqual(["anthropic", "openai", "xai"]);
  });

  it("writes no row for a keyless api_key selection or a default API key", async () => {
    const resolved = await resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: false,
        explicit: { "google-vertex": { mode: "api_key" } },
      },
      stores({ defaults: [providerDefault("google-vertex", KEY_ID, KEY_ID)], apiKeyIds: [KEY_ID] })
    );
    expect(vertex(resolved)).toEqual([]);
  });

  it("writes a row for a keyless provider_account pin", async () => {
    const VERTEX_ACCOUNT_ID = "6".repeat(32);
    const resolved = await resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: false,
        explicit: { "google-vertex": { mode: "provider_account", accountId: VERTEX_ACCOUNT_ID } },
      },
      stores({ accounts: [account(VERTEX_ACCOUNT_ID, "google-vertex")] })
    );
    expect(vertex(resolved)).toEqual([
      {
        provider: "google-vertex",
        authMode: "provider_account",
        providerAccountId: VERTEX_ACCOUNT_ID,
        selectionSource: "explicit",
      },
    ]);
  });

  it("writes a row for an explicitly pinned service account", async () => {
    const resolved = await resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: false,
        explicit: { "google-vertex": { mode: "api_key", accountId: KEY_ID } },
      },
      stores({ apiKeyIds: [KEY_ID] })
    );
    expect(vertex(resolved)).toEqual([
      {
        provider: "google-vertex",
        authMode: "api_key",
        apiKeyAccountId: KEY_ID,
        selectionSource: "explicit",
      },
    ]);
  });
});

describe("lazy amazon-bedrock snapshot rows", () => {
  const bedrock = (resolved: Array<{ provider: string }>) =>
    resolved.filter((item) => item.provider === "amazon-bedrock");
  const ACCOUNT_ID = "7".repeat(32);

  it("writes no amazon-bedrock row by default, nor for an unpinned api_key selection", async () => {
    const none = await resolveProviderAccountSelections(
      { harness: "opencode", unattended: false },
      stores()
    );
    expect(bedrock(none)).toEqual([]);
    const unpinned = await resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: false,
        explicit: { "amazon-bedrock": { mode: "api_key" } },
      },
      stores({ defaults: [providerDefault("amazon-bedrock", KEY_ID, KEY_ID)], apiKeyIds: [KEY_ID] })
    );
    expect(bedrock(unpinned)).toEqual([]);
    expect(unpinned.map((item) => item.provider).sort()).toEqual(["anthropic", "openai", "xai"]);
  });

  it("writes rows for a keyless pin and a pinned key", async () => {
    const keyless = await resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: false,
        explicit: { "amazon-bedrock": { mode: "provider_account", accountId: ACCOUNT_ID } },
      },
      stores({ accounts: [account(ACCOUNT_ID, "amazon-bedrock")] })
    );
    expect(bedrock(keyless)).toEqual([
      {
        provider: "amazon-bedrock",
        authMode: "provider_account",
        providerAccountId: ACCOUNT_ID,
        selectionSource: "explicit",
      },
    ]);
    const pinned = await resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: false,
        explicit: { "amazon-bedrock": { mode: "api_key", accountId: KEY_ID } },
      },
      stores({ apiKeyIds: [KEY_ID] })
    );
    expect(bedrock(pinned)).toEqual([
      {
        provider: "amazon-bedrock",
        authMode: "api_key",
        apiKeyAccountId: KEY_ID,
        selectionSource: "explicit",
      },
    ]);
  });
});
