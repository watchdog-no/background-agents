import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL, TEST_MODELS, getModelProviderId } from "@open-inspect/shared/models";
import type { ModelProviderId, ProviderConnection } from "@open-inspect/shared/model-providers";
import type { SqlDatabase } from "./db/sql-database";
import {
  HarnessAdmissionError,
  harnessErrorResponse,
  resolveHarnessSelection,
  resolveChildHarnessSelection,
  resolveHarnessAutomationUpdate,
  resolveHarnessInitialization,
  validateHarnessExecution,
} from "./harness-admission";

const { getEnabledModels } = vi.hoisted(() => ({ getEnabledModels: vi.fn() }));
vi.mock("./db/model-preferences", () => ({
  ModelPreferencesStore: class {
    getEnabledModels = getEnabledModels;
  },
}));
const db = {} as SqlDatabase;

describe("consolidated selection boundaries", () => {
  it.each(["opencode", "claude"] as const)(
    "does not add deployment revalidation to historical %s executions",
    async (harness) => {
      getEnabledModels.mockRejectedValue(new Error("storage unavailable"));
      await expect(
        validateHarnessExecution(db, { harness, model: DEFAULT_MODEL, reasoningEffort: "invalid" })
      ).resolves.toBeUndefined();
      expect(getEnabledModels).not.toHaveBeenCalled();
      expect(resolveHarnessInitialization(harness, { model: "unknown" })).toEqual({
        model: DEFAULT_MODEL,
        reasoningEffort: undefined,
      });
    }
  );
  it("checks current native model availability and resolved auth again at dispatch", async () => {
    await expect(
      validateHarnessExecution(
        db,
        { harness: "codex", model: "openai/gpt-6.1-sol" },
        { openai: "legacy_scoped_oauth" }
      )
    ).rejects.toThrow("legacy_scoped_oauth");
    getEnabledModels.mockResolvedValue([DEFAULT_MODEL]);
    await expect(
      validateHarnessExecution(db, { harness: "codex", model: "openai/gpt-6.1-sol" })
    ).rejects.toThrow("not enabled");
  });
  it("does not silently repair invalid internal native initialization", () => {
    expect(() => resolveHarnessInitialization("codex", {})).toThrow("cannot run");
    expect(() => resolveHarnessInitialization("codex", { model: "unknown" })).toThrow("cannot run");
    expect(resolveHarnessInitialization("codex", { model: "gpt-6.1-sol" })).toEqual({
      model: "openai/gpt-6.1-sol",
      reasoningEffort: "low",
    });
  });
  it("allows native metadata-only edits even when the enabled catalog is unavailable", async () => {
    getEnabledModels.mockRejectedValue(new Error("storage unavailable"));
    await expect(
      resolveHarnessAutomationUpdate(
        db,
        { model: "openai/gpt-5.6-sol", reasoningEffort: "max" },
        { harness: "codex", executionChanged: false }
      )
    ).resolves.toEqual({ model: "openai/gpt-5.6-sol", reasoningEffort: "max" });
    expect(getEnabledModels).not.toHaveBeenCalled();
    await expect(
      resolveHarnessAutomationUpdate(
        db,
        { model: "openai/gpt-5.6-sol", reasoningEffort: "max" },
        { harness: "codex", executionChanged: true }
      )
    ).rejects.toThrow("storage unavailable");
  });
  it("preserves legacy effort clearing when an automation changes models", async () => {
    await expect(
      resolveHarnessAutomationUpdate(
        db,
        { model: DEFAULT_MODEL, reasoningEffort: "max" },
        { harness: "opencode", model: "openai/gpt-5.4", executionChanged: true }
      )
    ).resolves.toEqual({ model: "openai/gpt-5.4", reasoningEffort: null });
  });
  it("reuses the loaded catalog for native child model and effort inheritance", async () => {
    getEnabledModels.mockRejectedValue(new Error("must not reread the catalog"));
    await expect(
      resolveChildHarnessSelection(
        db,
        { harness: "codex", model: "openai/gpt-5.6-sol", reasoningEffort: "max" },
        {},
        ["openai/gpt-5.6-sol"]
      )
    ).resolves.toEqual({ model: "openai/gpt-5.6-sol", reasoningEffort: "max" });
    expect(getEnabledModels).not.toHaveBeenCalled();
  });
  it("uses a qualified enabled child default and drops incompatible inherited effort", async () => {
    getEnabledModels.mockResolvedValue([DEFAULT_MODEL, "openai/gpt-5.5"]);
    await expect(
      resolveChildHarnessSelection(
        db,
        { harness: "codex", model: "openai/gpt-5.6-sol", reasoningEffort: "max" },
        {},
        [DEFAULT_MODEL, "openai/gpt-5.5"]
      )
    ).resolves.toEqual({ model: "openai/gpt-5.5", reasoningEffort: "medium" });
  });
  it("rejects explicitly incompatible child effort rather than discarding it", async () => {
    await expect(
      resolveChildHarnessSelection(
        db,
        { harness: "opencode", model: DEFAULT_MODEL, reasoningEffort: null },
        { reasoningEffort: "invalid" },
        [DEFAULT_MODEL]
      )
    ).rejects.toThrow("Invalid reasoning effort");
    await expect(
      resolveChildHarnessSelection(
        db,
        { harness: "codex", model: "openai/gpt-6.1-sol", reasoningEffort: null },
        { reasoningEffort: "invalid" },
        ["openai/gpt-6.1-sol"]
      )
    ).rejects.toThrow("Invalid reasoning effort");
  });
});
beforeEach(() => {
  getEnabledModels.mockReset();
  getEnabledModels.mockResolvedValue([
    DEFAULT_MODEL,
    "openai/gpt-5.4",
    "openai/gpt-6.1-sol",
    "openai/gpt-5.6-sol",
  ]);
});

describe("Codex admission", () => {
  it("uses an enabled native default instead of the Anthropic deployment default", async () => {
    await expect(resolveHarnessSelection(db, { harness: "codex" })).resolves.toEqual({
      model: "openai/gpt-6.1-sol",
      reasoningEffort: "low",
    });
  });
  it("accepts native max even when legacy global model config does not", async () => {
    await expect(
      resolveHarnessSelection(db, {
        harness: "codex",
        model: "gpt-5.6-sol",
        reasoningEffort: "max",
      })
    ).resolves.toEqual({ model: "openai/gpt-5.6-sol", reasoningEffort: "max" });
  });
  it.each(["bogus", "anthropic/claude-sonnet-4-6", "openai/gpt-5.4"])(
    "never substitutes explicit incompatible model %s",
    async (model) => {
      await expect(resolveHarnessSelection(db, { harness: "codex", model })).rejects.toThrow(
        "cannot run"
      );
    }
  );
  it("rejects disabled native models and unavailable preference storage", async () => {
    await expect(
      resolveHarnessSelection(db, { harness: "codex", model: "openai/gpt-5.5" })
    ).rejects.toThrow("not enabled");
    getEnabledModels.mockRejectedValue(new Error("storage unavailable"));
    await expect(resolveHarnessSelection(db, { harness: "codex" })).rejects.toThrow(
      "storage unavailable"
    );
  });
  it("preserves omitted OpenCode defaults without reading deployment model policy", async () => {
    await expect(resolveHarnessSelection(db, { harness: "opencode" })).resolves.toEqual({
      model: DEFAULT_MODEL,
      reasoningEffort: null,
    });
    expect(getEnabledModels).not.toHaveBeenCalled();
  });
});

describe("provider connection admission", () => {
  const key = (id: ModelProviderId): ProviderConnection => ({
    id,
    apiKey: true,
    subscription: false,
  });
  const subscription = (id: ModelProviderId): ProviderConnection => ({
    id,
    apiKey: false,
    subscription: true,
  });
  const noopOnly = [key("noop")];
  const defaultProvider = getModelProviderId(DEFAULT_MODEL)!;

  beforeEach(() => {
    getEnabledModels.mockReset();
  });

  it("refuses an explicit model whose provider is not connected, naming the provider", async () => {
    const rejection = resolveHarnessSelection(db, {
      harness: "opencode",
      model: DEFAULT_MODEL,
      providerConnections: noopOnly,
    });
    await expect(rejection).rejects.toBeInstanceOf(HarnessAdmissionError);
    await expect(rejection).rejects.toMatchObject({
      status: 400,
      code: "provider_not_connected",
      provider: defaultProvider,
      message: expect.stringContaining("Settings › Model Providers"),
    });
    expect(getEnabledModels).not.toHaveBeenCalled();
  });

  it("resolves an omitted legacy model to a connected enabled model", async () => {
    getEnabledModels.mockResolvedValue([DEFAULT_MODEL, TEST_MODELS.reasoning, TEST_MODELS.default]);
    await expect(
      resolveHarnessSelection(db, { harness: "opencode", providerConnections: noopOnly })
    ).resolves.toEqual({ model: TEST_MODELS.reasoning, reasoningEffort: null });
  });

  it("keeps the omitted legacy default when its provider is connected", async () => {
    await expect(
      resolveHarnessSelection(db, {
        harness: "opencode",
        providerConnections: [key(defaultProvider)],
      })
    ).resolves.toEqual({ model: DEFAULT_MODEL, reasoningEffort: null });
    expect(getEnabledModels).not.toHaveBeenCalled();
  });

  it("names the default's provider when nothing enabled is connected", async () => {
    getEnabledModels.mockResolvedValue([DEFAULT_MODEL]);
    await expect(
      resolveHarnessSelection(db, { harness: "opencode", providerConnections: [] })
    ).rejects.toMatchObject({ code: "provider_not_connected", provider: defaultProvider });
  });

  it("picks the first connected enabled model for an omitted strict model", async () => {
    getEnabledModels.mockResolvedValue(["openai/gpt-6.1-sol", TEST_MODELS.codex]);
    await expect(
      resolveHarnessSelection(db, { harness: "codex", providerConnections: noopOnly })
    ).resolves.toMatchObject({ model: TEST_MODELS.codex });
  });

  it("refuses a disconnected provider at execution on every harness", async () => {
    for (const harness of ["opencode", "claude"] as const) {
      await expect(
        validateHarnessExecution(db, { harness, model: DEFAULT_MODEL }, undefined, noopOnly)
      ).rejects.toMatchObject({ code: "provider_not_connected" });
      await expect(
        validateHarnessExecution(db, { harness, model: DEFAULT_MODEL }, undefined, [
          key(defaultProvider),
        ])
      ).resolves.toBeUndefined();
    }
  });

  it("checks a child's model against the connected providers", async () => {
    await expect(
      resolveChildHarnessSelection(
        db,
        { harness: "opencode", model: DEFAULT_MODEL, reasoningEffort: null },
        {},
        [DEFAULT_MODEL],
        noopOnly
      )
    ).rejects.toMatchObject({ code: "provider_not_connected" });
  });

  it("counts a subscription only on harnesses that can use it", async () => {
    const anthropicSubscription = [subscription("anthropic")];
    const model = "anthropic/claude-sonnet-4-6";
    // OpenCode reaches Anthropic only through an API key.
    await expect(
      resolveHarnessSelection(db, {
        harness: "opencode",
        model,
        providerConnections: anthropicSubscription,
      })
    ).rejects.toMatchObject({ code: "provider_not_connected", provider: "anthropic" });
    await expect(
      validateHarnessExecution(db, { harness: "opencode", model }, undefined, anthropicSubscription)
    ).rejects.toMatchObject({ code: "provider_not_connected" });
    await expect(
      resolveHarnessSelection(db, {
        harness: "claude",
        model,
        providerConnections: anthropicSubscription,
      })
    ).resolves.toMatchObject({ model });
    await expect(
      resolveHarnessSelection(db, {
        harness: "opencode",
        model,
        providerConnections: [key("anthropic")],
      })
    ).resolves.toMatchObject({ model });
  });

  it("refuses a legacy child whose inherited provider is disconnected instead of substituting", async () => {
    await expect(
      resolveChildHarnessSelection(
        db,
        { harness: "opencode", model: DEFAULT_MODEL, reasoningEffort: null },
        {},
        [DEFAULT_MODEL, TEST_MODELS.default],
        noopOnly
      )
    ).rejects.toMatchObject({ code: "provider_not_connected", provider: defaultProvider });
  });

  it("still substitutes a connected enabled model for a disabled inherited legacy model", async () => {
    await expect(
      resolveChildHarnessSelection(
        db,
        { harness: "opencode", model: TEST_MODELS.reasoning, reasoningEffort: null },
        {},
        [DEFAULT_MODEL, TEST_MODELS.default],
        noopOnly
      )
    ).resolves.toMatchObject({ model: TEST_MODELS.default });
  });

  it("checks automation updates only when the execution changes", async () => {
    const existing = { model: DEFAULT_MODEL, reasoningEffort: null };
    await expect(
      resolveHarnessAutomationUpdate(db, existing, {
        harness: "opencode",
        executionChanged: false,
        providerConnections: noopOnly,
      })
    ).resolves.toEqual(existing);
    await expect(
      resolveHarnessAutomationUpdate(db, existing, {
        harness: "opencode",
        reasoningEffort: null,
        executionChanged: true,
        providerConnections: noopOnly,
      })
    ).rejects.toMatchObject({ code: "provider_not_connected" });
  });

  it("renders provider_not_connected with its code and provider", async () => {
    const response = harnessErrorResponse(
      new HarnessAdmissionError("needs Anthropic", 400, "provider_not_connected", "anthropic")
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "needs Anthropic",
      code: "provider_not_connected",
      provider: "anthropic",
    });
    expect(await harnessErrorResponse(new HarnessAdmissionError("other", 409)).json()).toEqual({
      error: "other",
    });
  });
});
