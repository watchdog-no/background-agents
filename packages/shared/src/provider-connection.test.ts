import { describe, expect, it } from "vitest";
import { checkHarnessCompatibility, isModelSelectable } from "./harnesses";
import {
  MODEL_PROVIDERS,
  connectedProviderIds,
  isProviderConnected,
  modelProviderConnectionStatusSchema,
  type ModelProviderConnectionStatus,
} from "./model-providers";
import {
  TEST_MODELS,
  filterModelOptionsForProviders,
  getModelOptions,
  getSubscriptionProviderForModel,
} from "./models";
import { SUBSCRIPTION_PROVIDER_IDS } from "./types/provider-accounts";

const noopOnly = new Set(["noop"] as const);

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

describe("model selectability", () => {
  it("requires the provider to be connected", () => {
    expect(isModelSelectable(TEST_MODELS.default, "opencode", noopOnly)).toBe(true);
    expect(isModelSelectable(TEST_MODELS.default, "opencode", ["noop"])).toBe(true);
    expect(isModelSelectable(TEST_MODELS.default, "opencode", [])).toBe(false);
    expect(isModelSelectable("anthropic/claude-sonnet-5-5", "opencode", noopOnly)).toBe(false);
    expect(isModelSelectable("anthropic/claude-sonnet-5-5", "opencode", ["anthropic"])).toBe(true);
  });

  it("requires a catalog model the harness can run", () => {
    expect(isModelSelectable("noop/missing", "opencode", noopOnly)).toBe(false);
    expect(isModelSelectable("anthropic/claude-sonnet-5-5", "codex", ["anthropic"])).toBe(false);
  });

  it("filters options to connected providers and drops empty categories", () => {
    const all = getModelOptions({ includeHidden: true });
    const filtered = filterModelOptionsForProviders(all, noopOnly);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every((c) => c.models.length > 0)).toBe(true);
    expect(filtered.flatMap((c) => c.models).every((m) => m.provider === "noop")).toBe(true);
    expect(filterModelOptionsForProviders(all, [])).toEqual([]);
  });
});

describe("checkHarnessCompatibility provider_not_connected", () => {
  it("is not checked when connectedProviders is omitted", () => {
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
    expect(error?.message).toContain("Anthropic");
  });

  it("passes when connected", () => {
    expect(
      checkHarnessCompatibility("opencode", TEST_MODELS.default, undefined, undefined, noopOnly)
    ).toBeNull();
  });
});
