import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL, TEST_MODELS, type ModelCategory } from "@open-inspect/shared/models";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import {
  describeNoSelectableModel,
  filterModelOptionsForHarness,
  resolveHarnessModelSelection,
  selectableModelOptionsForHarness,
} from "./session-harness";

const OPENAI_MODEL = "openai/gpt-5.4";
const options: ModelCategory[] = [
  { category: "Anthropic", models: [{ id: DEFAULT_MODEL, name: "Default", description: "" }] },
  { category: "OpenAI", models: [{ id: OPENAI_MODEL, name: "GPT-5.4", description: "" }] },
];

describe("filterModelOptionsForHarness", () => {
  it("drops groups the harness empties", () => {
    expect(filterModelOptionsForHarness("claude", options)).toEqual([options[0]]);
    expect(filterModelOptionsForHarness("opencode", options)).toEqual(options);
  });
});

describe("resolveHarnessModelSelection", () => {
  it("holds submission while the enabled set loads and keeps the preference for display", () => {
    const selection = resolveHarnessModelSelection({
      harness: "claude",
      preference: { model: OPENAI_MODEL },
      enabledModels: [],
      enabledModelOptions: [],
      loading: true,
    });
    expect(selection.availability).toEqual({ status: "loading" });
    expect(selection.model).toBe(OPENAI_MODEL);
  });

  it("resolves a preference the harness cannot run to an enabled model it can", () => {
    const selection = resolveHarnessModelSelection({
      harness: "claude",
      preference: { model: OPENAI_MODEL },
      enabledModels: [OPENAI_MODEL, DEFAULT_MODEL],
      enabledModelOptions: options,
      loading: false,
    });
    expect(selection.availability).toEqual({ status: "available" });
    expect(selection.model).toBe(DEFAULT_MODEL);
    expect(selection.options).toEqual([options[0]]);
  });

  it("reports an empty compatible set instead of falling back to a hidden model", () => {
    const selection = resolveHarnessModelSelection({
      harness: "claude",
      preference: { model: OPENAI_MODEL },
      enabledModels: [OPENAI_MODEL],
      enabledModelOptions: [options[1]],
      loading: false,
    });
    expect(selection.availability).toEqual({
      status: "unavailable",
      reason: "harness",
      message: "No enabled models can run on Claude Agent.",
    });
    expect(selection.options).toEqual([]);
  });
});

const NOOP_KEY: ProviderConnection = { id: "noop", apiKey: true, subscription: false };
const ANTHROPIC_SUBSCRIPTION: ProviderConnection = {
  id: "anthropic",
  apiKey: false,
  subscription: true,
};

describe("resolveHarnessModelSelection with connected providers", () => {
  const noopOptions: ModelCategory = {
    category: "Noop",
    models: [
      { id: TEST_MODELS.default, name: "Noop", description: "" },
      { id: TEST_MODELS.reasoning, name: "Noop reasoning", description: "" },
    ],
  };
  const enabledModels = [OPENAI_MODEL, TEST_MODELS.default, TEST_MODELS.reasoning];

  it("hides models from unconnected providers and falls back to a connected one", () => {
    const selection = resolveHarnessModelSelection({
      harness: "opencode",
      preference: { model: OPENAI_MODEL },
      enabledModels,
      enabledModelOptions: [options[1], noopOptions],
      providerConnections: [NOOP_KEY],
      loading: false,
    });
    expect(selection.availability).toEqual({ status: "available" });
    expect(selection.model).toBe(TEST_MODELS.default);
    expect(selection.options).toEqual([noopOptions]);
  });

  it("keeps a connected preference", () => {
    const selection = resolveHarnessModelSelection({
      harness: "opencode",
      preference: { model: TEST_MODELS.reasoning },
      enabledModels,
      enabledModelOptions: [options[1], noopOptions],
      providerConnections: [NOOP_KEY],
      loading: false,
    });
    expect(selection.model).toBe(TEST_MODELS.reasoning);
  });

  it("says when no enabled model has a connected provider", () => {
    const selection = resolveHarnessModelSelection({
      harness: "opencode",
      preference: { model: TEST_MODELS.default },
      enabledModels,
      enabledModelOptions: [options[1], noopOptions],
      providerConnections: [],
      loading: false,
    });
    expect(selection.availability).toMatchObject({
      status: "unavailable",
      reason: "provider_not_connected",
    });
    expect(
      selection.availability.status === "unavailable" && selection.availability.message
    ).toContain("Settings › Model Providers");
    expect(selection.options).toEqual([]);
    // The preference stands for display only.
    expect(selection.model).toBe(TEST_MODELS.default);
  });

  it("reports the harness, not the connection, when the harness can run no enabled model", () => {
    const selection = resolveHarnessModelSelection({
      harness: "claude",
      preference: { model: OPENAI_MODEL },
      enabledModels: [OPENAI_MODEL],
      enabledModelOptions: [options[1]],
      providerConnections: [],
      loading: false,
    });
    expect(selection.availability).toMatchObject({ status: "unavailable", reason: "harness" });
  });

  it("holds an unconnected preference when asked, instead of switching provider", () => {
    const selection = resolveHarnessModelSelection({
      harness: "opencode",
      preference: { model: OPENAI_MODEL },
      enabledModels,
      enabledModelOptions: [options[1], noopOptions],
      providerConnections: [NOOP_KEY],
      holdUnconnectedPreference: true,
      loading: false,
    });
    expect(selection.model).toBe(OPENAI_MODEL);
    expect(selection.availability).toMatchObject({
      status: "unavailable",
      reason: "provider_not_connected",
    });
    expect(
      selection.availability.status === "unavailable" && selection.availability.message
    ).toContain("OpenAI");
    // The picker still offers the connected models to switch to.
    expect(selection.options).toEqual([noopOptions]);
  });

  it("still substitutes a held preference that is disabled, not unconnected", () => {
    const selection = resolveHarnessModelSelection({
      harness: "opencode",
      preference: { model: OPENAI_MODEL },
      enabledModels: [TEST_MODELS.default],
      enabledModelOptions: [noopOptions],
      providerConnections: [NOOP_KEY],
      holdUnconnectedPreference: true,
      loading: false,
    });
    expect(selection.availability).toEqual({ status: "available" });
    expect(selection.model).toBe(TEST_MODELS.default);
  });
});

describe("per-harness provider connections", () => {
  const anthropicOptions = [options[0]];

  it("Claude subscription only: OpenCode hides Anthropic models, the Claude harness shows them", () => {
    expect(
      selectableModelOptionsForHarness("opencode", anthropicOptions, [ANTHROPIC_SUBSCRIPTION])
    ).toEqual([]);
    expect(
      selectableModelOptionsForHarness("claude", anthropicOptions, [ANTHROPIC_SUBSCRIPTION])
    ).toEqual(anthropicOptions);

    const onClaude = resolveHarnessModelSelection({
      harness: "claude",
      preference: { model: DEFAULT_MODEL },
      enabledModels: [DEFAULT_MODEL],
      enabledModelOptions: anthropicOptions,
      providerConnections: [ANTHROPIC_SUBSCRIPTION],
      loading: false,
    });
    expect(onClaude.availability).toEqual({ status: "available" });
    expect(onClaude.model).toBe(DEFAULT_MODEL);

    const onOpenCode = resolveHarnessModelSelection({
      harness: "opencode",
      preference: { model: DEFAULT_MODEL },
      enabledModels: [DEFAULT_MODEL],
      enabledModelOptions: anthropicOptions,
      providerConnections: [ANTHROPIC_SUBSCRIPTION],
      loading: false,
    });
    expect(onOpenCode.availability).toMatchObject({
      status: "unavailable",
      reason: "provider_not_connected",
      subscriptionOnlyProviders: ["Anthropic"],
    });
    expect(
      onOpenCode.availability.status === "unavailable" && onOpenCode.availability.message
    ).toContain("OpenCode cannot use the connected Anthropic subscription: it needs an API key.");
  });

  it("an Anthropic API key serves every harness that runs Anthropic models", () => {
    const apiKey: ProviderConnection = { id: "anthropic", apiKey: true, subscription: false };
    expect(selectableModelOptionsForHarness("opencode", anthropicOptions, [apiKey])).toEqual(
      anthropicOptions
    );
    expect(selectableModelOptionsForHarness("claude", anthropicOptions, [apiKey])).toEqual(
      anthropicOptions
    );
  });

  it("hides nothing while connections are unknown", () => {
    expect(selectableModelOptionsForHarness("opencode", options, undefined)).toEqual(options);
  });
});

describe("describeNoSelectableModel", () => {
  it("blames the harness when it runs no enabled model, whatever is connected", () => {
    expect(
      describeNoSelectableModel({
        harness: "claude",
        enabledModels: [OPENAI_MODEL],
        providerConnections: [ANTHROPIC_SUBSCRIPTION],
      })
    ).toMatchObject({ reason: "harness" });
  });

  it("blames the connection when the harness runs enabled models it cannot reach", () => {
    expect(
      describeNoSelectableModel({
        harness: "opencode",
        enabledModels: [OPENAI_MODEL],
        providerConnections: [],
      })
    ).toMatchObject({ reason: "provider_not_connected", subscriptionOnlyProviders: [] });
  });

  it("returns null when a model is selectable or connections are unknown", () => {
    expect(
      describeNoSelectableModel({
        harness: "claude",
        enabledModels: [DEFAULT_MODEL],
        providerConnections: [ANTHROPIC_SUBSCRIPTION],
      })
    ).toBeNull();
    expect(
      describeNoSelectableModel({
        harness: "opencode",
        enabledModels: [OPENAI_MODEL],
        providerConnections: undefined,
      })
    ).toBeNull();
  });
});

describe("Codex model selection", () => {
  it("shows only catalog-qualified models from the enabled picker options", () => {
    const native: ModelCategory = {
      category: "OpenAI",
      models: [
        { id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol", description: "" },
        ...options[1].models,
      ],
    };
    expect(filterModelOptionsForHarness("codex", [options[0], native])).toEqual([
      { ...native, models: [native.models[0]] },
    ]);
  });
  const request = {
    harness: "codex" as const,
    preference: { model: "openai/gpt-5.6-sol", reasoningEffort: "max" },
    enabledModels: ["openai/gpt-5.6-sol"],
    enabledModelOptions: [],
    loading: false,
  };
  it("keeps the native max selection", () => {
    expect(resolveHarnessModelSelection(request)).toMatchObject({
      availability: { status: "available" },
      reasoningEffort: "max",
    });
  });
  it("never substitutes an unsupported enabled model", () => {
    expect(
      resolveHarnessModelSelection({
        ...request,
        enabledModels: ["openai/gpt-5.4"],
      }).availability.status
    ).toBe("unavailable");
  });
});
