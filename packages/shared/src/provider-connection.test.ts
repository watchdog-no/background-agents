import { describe, expect, it } from "vitest";
import {
  checkHarnessCompatibility,
  checkModelProviderConnected,
  filterModelOptionsForProviders,
  isModelSelectable,
  isProviderConnectedForHarness,
  resolveSelectableModel,
} from "./harnesses";
import {
  MODEL_PROVIDERS,
  connectedProviderIds,
  isProviderConnected,
  modelProviderConnectionStatusSchema,
  parseProviderConnections,
  providerConnectionsFromStatuses,
  type ModelProviderConnectionStatus,
  type ProviderConnection,
} from "./model-providers";
import { TEST_MODELS, getModelOptions, getSubscriptionProviderForModel } from "./models";
import { SUBSCRIPTION_PROVIDER_IDS } from "./types/provider-accounts";

describe("provider connection status", () => {
  const statuses: ModelProviderConnectionStatus[] = [
    { id: "openai", subscription: { connected: true, accounts: 1 }, apiKey: { configured: false } },
    {
      id: "anthropic",
      subscription: { connected: false, accounts: 0 },
      apiKey: { configured: false },
    },
    { id: "deepseek", subscription: null, apiKey: { configured: true } },
    { id: "xai", subscription: { connected: false, accounts: 0 }, apiKey: { configured: false } },
  ];

  it("connects through either method", () => {
    expect(statuses.map(isProviderConnected)).toEqual([true, false, true, false]);
    expect(connectedProviderIds(statuses)).toEqual(["openai", "deepseek"]);
  });

  it("validates a keys list and rejects the old single-key shape", () => {
    const keyed = {
      id: "deepseek",
      subscription: null,
      apiKey: {
        configured: true,
        keys: [
          {
            id: "a".repeat(32),
            displayName: "API key",
            isDefault: true,
            fields: { apiKey: { kind: "secret", set: true, last4: "abcd" } },
          },
        ],
      },
    };
    expect(modelProviderConnectionStatusSchema.parse(keyed)).toEqual(keyed);
    expect(
      modelProviderConnectionStatusSchema.parse({
        ...keyed,
        apiKey: { configured: true, displayName: "x", fields: {} },
      }).apiKey
    ).toEqual({ configured: true });
  });

  it("validates the wire shape", () => {
    for (const status of statuses) {
      expect(modelProviderConnectionStatusSchema.parse(status)).toEqual(status);
    }
    expect(
      modelProviderConnectionStatusSchema.safeParse({ ...statuses[0], id: "nope" }).success
    ).toBe(false);
  });
});

describe("catalog-derived subscription providers", () => {
  it("matches the catalog entries with a subscription method", () => {
    expect([...SUBSCRIPTION_PROVIDER_IDS]).toEqual(
      MODEL_PROVIDERS.filter((p) => "subscription" in p).map((p) => p.id)
    );
    expect(getSubscriptionProviderForModel(TEST_MODELS.default)).toBeNull();
    expect(getSubscriptionProviderForModel("anthropic/claude-sonnet-5-5")).toBe("anthropic");
  });
});

const noop: ProviderConnection = { id: "noop", apiKey: true, subscription: false };
const noopOnly: ProviderConnection[] = [noop];
const anthropicKey: ProviderConnection = { id: "anthropic", apiKey: true, subscription: false };
const anthropicSubscription: ProviderConnection = {
  id: "anthropic",
  apiKey: false,
  subscription: true,
};
const openaiSubscription: ProviderConnection = { id: "openai", apiKey: false, subscription: true };

describe("providerConnectionsFromStatuses", () => {
  it("lists only connected providers with both methods", () => {
    expect(
      providerConnectionsFromStatuses([
        {
          id: "openai",
          subscription: { connected: true, accounts: 1 },
          apiKey: { configured: true },
        },
        {
          id: "anthropic",
          subscription: { connected: false, accounts: 0 },
          apiKey: { configured: false },
        },
        { id: "deepseek", subscription: null, apiKey: { configured: true } },
      ])
    ).toEqual([
      { id: "openai", apiKey: true, subscription: true },
      { id: "deepseek", apiKey: true, subscription: false },
    ]);
  });

  it("parses the wire value leniently and reports a missing one as unknown", () => {
    expect(parseProviderConnections(undefined)).toBeUndefined();
    expect(parseProviderConnections(["openai"])).toEqual([]);
    expect(
      parseProviderConnections([
        { id: "openai", apiKey: false, subscription: true },
        { id: "nope", apiKey: true, subscription: false },
        { id: "xai", apiKey: "yes", subscription: false },
      ])
    ).toEqual([{ id: "openai", apiKey: false, subscription: true }]);
  });
});

describe("isProviderConnectedForHarness", () => {
  it("accepts an API key on every harness that runs the provider", () => {
    expect(isProviderConnectedForHarness("opencode", "anthropic", [anthropicKey])).toBe(true);
    expect(isProviderConnectedForHarness("claude", "anthropic", [anthropicKey])).toBe(true);
  });

  it("accepts a subscription only where the harness can select the account", () => {
    expect(isProviderConnectedForHarness("claude", "anthropic", [anthropicSubscription])).toBe(
      true
    );
    // OpenCode reaches Anthropic only through an API key.
    expect(isProviderConnectedForHarness("opencode", "anthropic", [anthropicSubscription])).toBe(
      false
    );
    expect(isProviderConnectedForHarness("opencode", "openai", [openaiSubscription])).toBe(true);
    expect(isProviderConnectedForHarness("codex", "openai", [openaiSubscription])).toBe(true);
  });

  it("rejects unknown or absent providers", () => {
    expect(isProviderConnectedForHarness("opencode", undefined, noopOnly)).toBe(false);
    expect(isProviderConnectedForHarness("opencode", "openai", noopOnly)).toBe(false);
  });
});

describe("model selectability", () => {
  it("requires the provider to be connected for the harness", () => {
    expect(isModelSelectable(TEST_MODELS.default, "opencode", noopOnly)).toBe(true);
    expect(isModelSelectable(TEST_MODELS.default, "opencode", [])).toBe(false);
    expect(isModelSelectable("anthropic/claude-sonnet-5-5", "opencode", noopOnly)).toBe(false);
    expect(isModelSelectable("anthropic/claude-sonnet-5-5", "opencode", [anthropicKey])).toBe(true);
    expect(
      isModelSelectable("anthropic/claude-sonnet-5-5", "opencode", [anthropicSubscription])
    ).toBe(false);
    expect(
      isModelSelectable("anthropic/claude-sonnet-5-5", "claude", [anthropicSubscription])
    ).toBe(true);
  });

  it("requires a catalog model the harness can run", () => {
    expect(isModelSelectable("noop/missing", "opencode", noopOnly)).toBe(false);
    expect(isModelSelectable("anthropic/claude-sonnet-5-5", "codex", [anthropicKey])).toBe(false);
  });

  it("filters options to providers the harness can reach and drops empty categories", () => {
    const all = getModelOptions({ includeHidden: true });
    const filtered = filterModelOptionsForProviders(all, "opencode", noopOnly);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every((c) => c.models.length > 0)).toBe(true);
    expect(filtered.flatMap((c) => c.models).every((m) => m.provider === "noop")).toBe(true);
    expect(filterModelOptionsForProviders(all, "opencode", [])).toEqual([]);
    const anthropicModels = (harness: "opencode" | "claude") =>
      filterModelOptionsForProviders(all, harness, [anthropicSubscription]).flatMap(
        (c) => c.models
      );
    expect(anthropicModels("opencode")).toEqual([]);
    expect(anthropicModels("claude").length).toBeGreaterThan(0);
  });
});

describe("checkHarnessCompatibility provider_not_connected", () => {
  it("is not checked when providerConnections is omitted", () => {
    expect(checkHarnessCompatibility("opencode", "anthropic/claude-sonnet-5-5")).toBeNull();
  });

  it("names the provider when it is not connected", () => {
    const error = checkHarnessCompatibility(
      "opencode",
      "anthropic/claude-sonnet-5-5",
      undefined,
      undefined,
      noopOnly
    );
    expect(error?.code).toBe("provider_not_connected");
    expect(error?.provider).toBe("anthropic");
    expect(error?.message).toContain("Anthropic");
    expect(error?.message).toContain("Settings › Model Providers");
  });

  it("reports an unsupported model before an unconnected provider", () => {
    expect(
      checkHarnessCompatibility("codex", "anthropic/claude-sonnet-5-5", undefined, undefined, [])
        ?.code
    ).toBe("model");
  });

  it("passes when connected", () => {
    expect(
      checkHarnessCompatibility("opencode", TEST_MODELS.default, undefined, undefined, noopOnly)
    ).toBeNull();
  });
});

describe("checkModelProviderConnected", () => {
  it("passes a connected provider and names an unconnected one", () => {
    expect(checkModelProviderConnected("opencode", TEST_MODELS.default, noopOnly)).toBeNull();
    expect(checkModelProviderConnected("opencode", TEST_MODELS.default, [])).toMatchObject({
      code: "provider_not_connected",
      provider: "noop",
    });
  });

  it("explains a subscription the harness cannot use", () => {
    const error = checkModelProviderConnected("opencode", "anthropic/claude-sonnet-5-5", [
      anthropicSubscription,
    ]);
    expect(error?.code).toBe("provider_not_connected");
    expect(error?.message).toContain("API key");
    expect(error?.message).toContain("OpenCode");
    expect(
      checkModelProviderConnected("claude", "anthropic/claude-sonnet-5-5", [anthropicSubscription])
    ).toBeNull();
  });

  it("normalizes bare model ids in the message", () => {
    expect(checkModelProviderConnected("opencode", "claude-sonnet-5-5", [])?.message).toContain(
      '"anthropic/claude-sonnet-5-5"'
    );
  });
});

describe("resolveSelectableModel", () => {
  it("keeps a desired model that is enabled, connected and runnable", () => {
    expect(
      resolveSelectableModel({
        model: TEST_MODELS.reasoning,
        enabledModels: [TEST_MODELS.default, TEST_MODELS.reasoning],
        providerConnections: noopOnly,
        harness: "opencode",
      })
    ).toBe(TEST_MODELS.reasoning);
  });

  it("falls back to the first connected enabled model when the default is not connected", () => {
    expect(
      resolveSelectableModel({
        model: "anthropic/claude-sonnet-5-5",
        enabledModels: ["anthropic/claude-sonnet-5-5", TEST_MODELS.reasoning, TEST_MODELS.default],
        providerConnections: noopOnly,
        harness: "opencode",
      })
    ).toBe(TEST_MODELS.reasoning);
  });

  it("skips a model whose only connection the harness cannot use", () => {
    const enabledModels = ["anthropic/claude-sonnet-5-5", TEST_MODELS.default];
    const providerConnections = [anthropicSubscription, noop];
    expect(
      resolveSelectableModel({
        model: "anthropic/claude-sonnet-5-5",
        enabledModels,
        providerConnections,
        harness: "opencode",
      })
    ).toBe(TEST_MODELS.default);
    expect(
      resolveSelectableModel({
        model: "anthropic/claude-sonnet-5-5",
        enabledModels,
        providerConnections,
        harness: "claude",
      })
    ).toBe("anthropic/claude-sonnet-5-5");
  });

  it("prefers the fallback model over list order", () => {
    expect(
      resolveSelectableModel({
        model: "anthropic/claude-sonnet-5-5",
        fallbackModel: TEST_MODELS.default,
        enabledModels: [TEST_MODELS.reasoning, TEST_MODELS.default],
        providerConnections: noopOnly,
        harness: "opencode",
      })
    ).toBe(TEST_MODELS.default);
  });

  it("only picks models the harness can run", () => {
    expect(
      resolveSelectableModel({
        enabledModels: [TEST_MODELS.default, TEST_MODELS.codex],
        providerConnections: noopOnly,
        harness: "codex",
      })
    ).toBe(TEST_MODELS.codex);
  });

  it("returns null when no enabled model is connected", () => {
    expect(
      resolveSelectableModel({
        model: TEST_MODELS.default,
        enabledModels: ["anthropic/claude-sonnet-5-5"],
        providerConnections: noopOnly,
        harness: "opencode",
      })
    ).toBeNull();
    expect(resolveSelectableModel({ providerConnections: [], harness: "opencode" })).toBeNull();
  });

  it("does not filter by connection when the status is unknown", () => {
    expect(
      resolveSelectableModel({
        model: "anthropic/claude-sonnet-5-5",
        enabledModels: ["anthropic/claude-sonnet-5-5"],
        harness: "opencode",
      })
    ).toBe("anthropic/claude-sonnet-5-5");
  });

  it("searches the whole catalog when no enabled list is given", () => {
    expect(resolveSelectableModel({ providerConnections: noopOnly, harness: "opencode" })).toBe(
      TEST_MODELS.default
    );
  });
});
