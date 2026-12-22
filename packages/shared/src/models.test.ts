import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ENABLED_MODELS,
  DEFAULT_MODEL,
  MODEL_CATALOG,
  MODEL_OPTIONS,
  MODEL_REASONING_CONFIG,
  VALID_MODELS,
  applyModelPreferenceChanges,
  extractProviderAndModel,
  getCodexReasoningConfig,
  getSubscriptionProviderForModel,
  getDefaultReasoningEffort,
  getReasoningConfig,
  getValidModelOrDefault,
  getValidModelOrReplacement,
  isValidModel,
  isValidReasoningEffort,
  normalizeModelId,
  normalizeValidModels,
  resolveEnabledModel,
  supportsReasoning,
} from "./models";

const ANTHROPIC_MODELS = [
  "anthropic/claude-haiku-4-5",
  "anthropic/claude-haiku-5-5",
  "anthropic/claude-sonnet-4-6",
  "anthropic/claude-sonnet-5",
  "anthropic/claude-sonnet-5-5",
  "anthropic/claude-sonnet-5-6",
  "anthropic/claude-opus-4-6",
  "anthropic/claude-opus-4-7",
  "anthropic/claude-opus-4-8",
  "anthropic/claude-opus-5",
  "anthropic/claude-opus-5-5",
  "anthropic/claude-opus-5-6",
  "anthropic/claude-fable-5",
  "anthropic/claude-fable-5-1",
  "anthropic/claude-fable-5-2",
] as const;

const OPENAI_MODELS = [
  "openai/gpt-5.4",
  "openai/gpt-5.5",
  "openai/gpt-5.6-sol",
  "openai/gpt-5.6-terra",
  "openai/gpt-5.6-luna",
  "openai/gpt-6-astra",
  "openai/gpt-6-sol",
  "openai/gpt-6.1-sol",
  "openai/gpt-6.1-terra",
  "openai/gpt-6.2-astra",
  "openai/gpt-6.2-sol",
  "openai/gpt-6.3-astra",
  "openai/gpt-6-luna",
] as const;

const XAI_MODELS = ["xai/grok-4.5", "xai/grok-4.6", "xai/grok-4.7", "xai/grok-build-0.1"] as const;

const ZEN_MODELS = [
  "opencode/kimi-k3",
  "opencode/kimi-k3.1-pro",
  "opencode/kimi-k3.1-pro-fast",
  "opencode/minimax-m3",
  "opencode/minimax-m3.1-flash",
  "opencode/qwen3.8-max",
  "opencode/qwen3.8-flash",
  "opencode/qwen3.8-omni-flash",
  "opencode/glm-5.3",
  "opencode/glm-5.3-fast",
  "opencode/glm-5.3-flash",
  "opencode/deepseek-v4.1-flash",
  "opencode/deepseek-v4.1-flash-fast",
  "opencode/deepseek-v4.1-flash-ultra-fast",
  "opencode/mistral-large-4",
  "opencode/muse-ember-1.0",
  "opencode/muse-wonder-1.0",
  "opencode/muse-spark-1.3",
  "opencode/gemini-4-neon",
  "opencode/gemini-4-hydrogen",
  "opencode/gemini-4-carbon",
  "opencode/gemini-3.8-flash",
  "opencode/amazon-ergo-1.0",
  "opencode/hy4",
  "opencode/nemotron-3.5-super-vl",
] as const;

const GO_MODELS = [
  "opencode-go/grok-4.7",
  "opencode-go/gpt-6-luna",
  "opencode-go/gpt-5.6-luna",
  "opencode-go/claude-haiku-5-5",
  "opencode-go/glm-5.4",
  "opencode-go/glm-5.3-fast",
  "opencode-go/glm-5.3-flash",
  "opencode-go/glm-5.3",
  "opencode-go/kimi-k3.1-pro",
  "opencode-go/kimi-k3.1-pro-fast",
  "opencode-go/kimi-k3",
  "opencode-go/longcat-2.5",
  "opencode-go/deepseek-v4.1-flash",
  "opencode-go/deepseek-v4.1-flash-fast",
  "opencode-go/deepseek-v4-pro",
  "opencode-go/mimo-v2.6-pro",
  "opencode-go/mimo-v2.6-flash",
  "opencode-go/minimax-m4",
  "opencode-go/minimax-m3.1-flash",
  "opencode-go/minimax-m3",
  "opencode-go/qwen4-max",
  "opencode-go/qwen3.8-max",
  "opencode-go/qwen3.8-flash",
  "opencode-go/qwen3.7-plus",
  "opencode-go/hy4",
  "opencode-go/hy4-flash",
  "opencode-go/step-5",
] as const;

const DEEPSEEK_MODELS = ["deepseek/deepseek-flash", "deepseek/deepseek-v4-pro"] as const;
const KIMI_CODE_PLAN_MODELS = [
  "kimi-code-plan-global/k3.1-pro",
  "kimi-code-plan-global/k3.1-pro-highspeed",
  "kimi-code-plan-global/kimi-for-coding",
  "kimi-code-plan-global/kimi-for-coding-highspeed",
] as const;
const ZAI_CODING_PLAN_MODELS = [
  "zai-coding-plan/glm-5.3",
  "zai-coding-plan/glm-5.3-flash",
  "zai-coding-plan/glm-5.4",
] as const;

it("keeps the OpenCode gateway effort fixture aligned with the catalog", () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL(
        "../../sandbox-runtime/tests/fixtures/opencode-gateway-efforts.json",
        import.meta.url
      ),
      "utf8"
    )
  );
  const expected = Object.fromEntries(
    MODEL_CATALOG.flatMap((group) => group.models)
      .filter(
        (model) =>
          (model.id.startsWith("opencode/") || model.id.startsWith("opencode-go/")) &&
          "reasoning" in model
      )
      .map((model) => [model.id, [...model.reasoning.efforts]])
  );
  expect(fixture).toEqual(expected);
});

it.each([
  "../../../docs/AVAILABLE_MODELS.md",
  "../../../packages/docs/content/docs/models/choosing-a-model.mdx",
])("keeps the model inventory in %s aligned with the catalog", (file) => {
  const rows = readFileSync(new URL(file, import.meta.url), "utf8")
    .split("\n")
    .filter((line) => /^\| `[^`]+`/.test(line))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim())
    );
  // Hidden test groups (noop) are intentionally undocumented.
  const models = MODEL_CATALOG.filter((group) => !("hidden" in group && group.hidden)).flatMap(
    (group) => group.models
  );

  expect(rows.map(([id]) => id).sort()).toEqual(models.map(({ id }) => `\`${id}\``).sort());
  for (const model of models) {
    const row = rows.find(([id]) => id === `\`${model.id}\``);
    expect(row?.[1]).toBe(model.name);
    if (file.endsWith("AVAILABLE_MODELS.md")) {
      expect(row?.[2]).toBe(model.description);
    }
    if ("reasoning" in model) {
      expect(row?.at(-2)).toBe(model.reasoning.efforts.join(", "));
      expect(row?.at(-1)).toBe(model.reasoning.default ?? "Not set");
    } else {
      expect(row?.at(-1)).toBe("N/A");
    }
  }
});

it("keeps the Codex effort table in choosing-a-model.mdx aligned with the catalog", () => {
  const lines = readFileSync(
    new URL("../../../packages/docs/content/docs/models/choosing-a-model.mdx", import.meta.url),
    "utf8"
  ).split("\n");
  const header = lines.findIndex(
    (line) => line.startsWith("| Display name") && line.includes("Codex efforts")
  );
  const body = lines.slice(header + 2);
  const end = body.findIndex((line) => !line.startsWith("|"));
  const rows = body.slice(0, end === -1 ? undefined : end).map((line) =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim())
  );
  const openAiModels = MODEL_CATALOG.flatMap((group) => group.models).filter(({ id }) =>
    id.startsWith("openai/")
  );

  expect(header).toBeGreaterThan(-1);
  expect(rows.map(([name]) => name)).toEqual(openAiModels.map(({ name }) => name));
  for (const model of openAiModels) {
    const row = rows.find(([name]) => name === model.name);
    const codex = getCodexReasoningConfig(model.id);
    expect(row?.[1]).toBe(codex ? codex.efforts.join(", ") : "Not on Codex");
    expect(row?.[2]).toBe(codex ? (codex.default ?? "Not set") : "N/A");
  }
});

describe("model utilities", () => {
  it("derives every public model view from the authoritative catalog", () => {
    const catalogModels = MODEL_CATALOG.flatMap((group) => group.models);

    expect(VALID_MODELS).toEqual(catalogModels.map((model) => model.id));
    expect(MODEL_OPTIONS).toEqual(
      MODEL_CATALOG.filter((group) => !("hidden" in group && group.hidden)).map((group) => ({
        category: group.category,
        models: group.models.map(({ id, name, description }) => ({
          id,
          name,
          description,
          provider: id.slice(0, id.indexOf("/")),
        })),
      }))
    );
    expect(DEFAULT_ENABLED_MODELS).toEqual(
      MODEL_CATALOG.filter((group) => group.enabledByDefault).flatMap((group) =>
        group.models.map((model) => model.id)
      )
    );

    const defaultModels = catalogModels.filter((model) => "default" in model && model.default);
    expect(defaultModels).toHaveLength(1);
    expect(DEFAULT_MODEL).toBe(defaultModels[0]?.id);

    expect(MODEL_REASONING_CONFIG).toEqual(
      Object.fromEntries(
        catalogModels.flatMap((model) =>
          "reasoning" in model
            ? [
                [
                  model.id,
                  { efforts: [...model.reasoning.efforts], default: model.reasoning.default },
                ],
              ]
            : []
        )
      )
    );
  });

  it("keeps DEFAULT_MODEL valid", () => {
    expect(isValidModel(DEFAULT_MODEL)).toBe(true);
  });

  it("validates all supported provider-prefixed models", () => {
    for (const model of [
      ...ANTHROPIC_MODELS,
      ...OPENAI_MODELS,
      ...XAI_MODELS,
      ...ZEN_MODELS,
      ...GO_MODELS,
      ...KIMI_CODE_PLAN_MODELS,
      ...ZAI_CODING_PLAN_MODELS,
      ...DEEPSEEK_MODELS,
    ]) {
      expect(isValidModel(model)).toBe(true);
    }
  });

  it("normalizes and validates bare Claude and GPT model names", () => {
    expect(normalizeModelId("claude-sonnet-4-6")).toBe("anthropic/claude-sonnet-4-6");
    expect(normalizeModelId("claude-opus-4-8")).toBe("anthropic/claude-opus-4-8");
    expect(normalizeModelId("claude-opus-5")).toBe("anthropic/claude-opus-5");
    expect(normalizeModelId("claude-sonnet-5-5")).toBe("anthropic/claude-sonnet-5-5");
    expect(normalizeModelId("claude-sonnet-5-6")).toBe("anthropic/claude-sonnet-5-6");
    expect(normalizeModelId("claude-opus-5-6")).toBe("anthropic/claude-opus-5-6");
    expect(normalizeModelId("claude-fable-5")).toBe("anthropic/claude-fable-5");
    expect(normalizeModelId("claude-fable-5-1")).toBe("anthropic/claude-fable-5-1");
    expect(normalizeModelId("claude-fable-5-2")).toBe("anthropic/claude-fable-5-2");
    expect(normalizeModelId("claude-haiku-5-5")).toBe("anthropic/claude-haiku-5-5");
    expect(normalizeModelId("gpt-6-sol")).toBe("openai/gpt-6-sol");
    expect(normalizeModelId("gpt-6.3-astra")).toBe("openai/gpt-6.3-astra");
    expect(normalizeModelId("gpt-5.6-sol")).toBe("openai/gpt-5.6-sol");
    expect(isValidModel("claude-sonnet-4-6")).toBe(true);
    expect(isValidModel("claude-opus-4-8")).toBe(true);
    expect(isValidModel("claude-opus-5")).toBe(true);
    expect(isValidModel("claude-sonnet-5-5")).toBe(true);
    expect(isValidModel("claude-sonnet-5-6")).toBe(true);
    expect(isValidModel("claude-opus-5-6")).toBe(true);
    expect(isValidModel("claude-fable-5")).toBe(true);
    expect(isValidModel("claude-fable-5-1")).toBe(true);
    expect(isValidModel("claude-fable-5-2")).toBe(true);
    expect(isValidModel("claude-haiku-5-5")).toBe(true);
    expect(isValidModel("gpt-6-sol")).toBe(true);
    expect(isValidModel("gpt-6.3-astra")).toBe(true);
    expect(isValidModel("gpt-5.6-sol")).toBe(true);
  });

  it("normalizes, filters, and deduplicates model lists", () => {
    expect(
      normalizeValidModels([
        "openai/gpt-5.4",
        "gpt-5.3-codex",
        "openai/gpt-5.2",
        "openai/gpt-5.3-codex-spark",
        "unknown/model",
        "anthropic/claude-sonnet-4-6",
      ])
    ).toEqual(["openai/gpt-5.4", "anthropic/claude-sonnet-4-6"]);
    expect(normalizeValidModels(["openai/gpt-5.2", "unknown/model"])).toEqual([]);
    expect(normalizeValidModels([])).toEqual([]);
  });

  it("applies model preference changes as an ordered set", () => {
    expect(
      applyModelPreferenceChanges(
        ["openai/gpt-5.4", "anthropic/claude-sonnet-4-6"],
        [
          { modelId: "openai/gpt-5.4", enabled: false },
          { modelId: "anthropic/claude-haiku-4-5", enabled: true },
          { modelId: "openai/gpt-5.4", enabled: true },
        ]
      )
    ).toEqual(["anthropic/claude-sonnet-4-6", "anthropic/claude-haiku-4-5", "openai/gpt-5.4"]);
  });

  it("keeps enabled no-op changes in their existing position", () => {
    expect(
      applyModelPreferenceChanges(
        ["openai/gpt-5.4", "anthropic/claude-sonnet-4-6"],
        [{ modelId: "openai/gpt-5.4", enabled: true }]
      )
    ).toEqual(["openai/gpt-5.4", "anthropic/claude-sonnet-4-6"]);
  });

  it("resolves models using the shared enabled-model fallback policy", () => {
    expect(
      resolveEnabledModel({
        model: "openai/gpt-5.3-codex-spark",
        fallbackModel: "anthropic/claude-sonnet-4-6",
        enabledModels: DEFAULT_ENABLED_MODELS,
      })
    ).toBe("openai/gpt-6-sol");
    expect(
      resolveEnabledModel({
        model: "anthropic/claude-sonnet-4-5",
        fallbackModel: "anthropic/claude-sonnet-4-6",
        enabledModels: DEFAULT_ENABLED_MODELS,
      })
    ).toBe("anthropic/claude-sonnet-5-5");
    expect(getValidModelOrReplacement("anthropic/claude-opus-4-5")).toBe(
      "anthropic/claude-opus-5-5"
    );
    for (const [retired, replacement] of [
      ["opencode/qwen3.7-max", "opencode/qwen3.8-max"],
      ["opencode/minimax-m2.5", "opencode/minimax-m3"],
      ["opencode/gemini-4-argon", "opencode/gemini-4-carbon"],
      ["opencode-go/grok-4.6", "opencode-go/grok-4.7"],
      ["opencode-go/glm-5.1", "opencode-go/glm-5.3"],
      ["opencode-go/kimi-k2.6", "opencode-go/kimi-k3"],
      ["opencode-go/deepseek-v4-flash", "opencode-go/deepseek-v4.1-flash"],
      ["opencode-go/deepseek-v4-flash-vision-exp", "opencode-go/deepseek-v4.1-flash"],
      ["opencode-go/qwen3.7-max", "opencode-go/qwen3.8-max"],
      ["opencode-go/qwen3.6-plus", "opencode-go/qwen3.7-plus"],
      ["opencode-go/kimi-k2.7-code", "opencode-go/kimi-k3"],
      ["opencode-go/hy4-preview", "opencode-go/hy4"],
      ["opencode-go/hy3", "opencode-go/hy4"],
      ["kimi-code-plan-global/k3", "kimi-code-plan-global/kimi-for-coding"],
      ["kimi-code-plan-global/k3-256k", "kimi-code-plan-global/kimi-for-coding"],
    ] as const) {
      expect(isValidModel(retired)).toBe(false);
      expect(getValidModelOrReplacement(retired)).toBe(replacement);
    }
    for (const unmappedRetired of [
      "opencode-go/gemini-4-argon",
      "opencode-go/muse-spark-1.3-contributor",
      "opencode-go/muse-spark-1.2-contributor",
    ]) {
      expect(isValidModel(unmappedRetired)).toBe(false);
      expect(getValidModelOrReplacement(unmappedRetired)).toBeUndefined();
      expect(getValidModelOrDefault(unmappedRetired)).toBe(DEFAULT_MODEL);
    }
    expect(getValidModelOrReplacement("opencode-go/mimo-v2.5")).toBeUndefined();
    // Inherited object keys are not retired models.
    expect(getValidModelOrReplacement("constructor")).toBeUndefined();
    expect(getValidModelOrDefault("constructor")).toBe(DEFAULT_MODEL);
    expect(getValidModelOrDefault("opencode-go/mimo-v2.5")).toBe(DEFAULT_MODEL);
    expect(
      resolveEnabledModel({
        model: "claude-opus-4-8",
        fallbackModel: "gpt-5.4",
        enabledModels: ["openai/gpt-5.2", "anthropic/claude-opus-4-8", "openai/gpt-5.4"],
      })
    ).toBe("anthropic/claude-opus-4-8");
    expect(
      resolveEnabledModel({
        model: "anthropic/claude-opus-4-8",
        fallbackModel: "gpt-5.4",
        enabledModels: ["openai/gpt-5.2", "openai/gpt-5.4"],
      })
    ).toBe("openai/gpt-5.4");
    expect(
      resolveEnabledModel({
        model: "anthropic/claude-opus-4-8",
        fallbackModel: "anthropic/claude-sonnet-4-6",
        enabledModels: ["openai/gpt-5.2", "gpt-5.5"],
      })
    ).toBe("openai/gpt-5.5");
    expect(
      resolveEnabledModel({
        model: "anthropic/claude-opus-4-8",
        fallbackModel: "openai/gpt-5.4",
        enabledModels: ["openai/gpt-5.2"],
      })
    ).toBe("openai/gpt-5.4");
    expect(
      resolveEnabledModel({
        model: "anthropic/claude-opus-4-8",
        fallbackModel: "openai/gpt-5.4",
      })
    ).toBe("anthropic/claude-opus-4-8");
    expect(
      resolveEnabledModel({
        model: "anthropic/claude-opus-4-8",
        fallbackModel: "openai/gpt-5.4",
        enabledModels: [],
      })
    ).toBe("openai/gpt-5.4");
  });

  it("rejects invalid, legacy, empty, and case-mismatched models", () => {
    for (const model of [
      "gpt-4",
      "gpt-5.2",
      "openai/gpt-5.2",
      "gpt-5.2-codex",
      "openai/gpt-5.2-codex",
      "gpt-5.3-codex",
      "openai/gpt-5.3-codex",
      "gpt-5.3-codex-spark",
      "openai/gpt-5.3-codex-spark",
      "claude-3-opus",
      "claude-3-haiku",
      "haiku",
      "",
      "invalid",
    ]) {
      expect(isValidModel(model)).toBe(false);
    }
    expect(isValidModel("Claude-Haiku-4-5")).toBe(false);
  });

  it("extracts providers and model names after normalization", () => {
    expect(extractProviderAndModel("anthropic/claude-sonnet-4-6")).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
    expect(extractProviderAndModel("claude-opus-4-8")).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-8",
    });
    expect(extractProviderAndModel("anthropic/claude-opus-5")).toEqual({
      provider: "anthropic",
      model: "claude-opus-5",
    });
    expect(extractProviderAndModel("openai/gpt-6-sol")).toEqual({
      provider: "openai",
      model: "gpt-6-sol",
    });
    expect(extractProviderAndModel("provider/model/version")).toEqual({
      provider: "provider",
      model: "model/version",
    });
    expect(extractProviderAndModel("unknown-model")).toEqual({
      provider: "anthropic",
      model: "unknown-model",
    });
  });

  it("strictly derives subscription providers from canonical catalog routes", () => {
    expect(getSubscriptionProviderForModel("openai/gpt-5.6-sol")).toBe("openai");
    expect(getSubscriptionProviderForModel("xai/grok-4.6")).toBe("xai");
    expect(getSubscriptionProviderForModel("anthropic/claude-sonnet-4-6")).toBe("anthropic");
    expect(getSubscriptionProviderForModel("deepseek/deepseek-v4-pro")).toBeNull();
  });

  it("rejects bare, malformed, and unknown billing model routes", () => {
    for (const model of [
      "gpt-5.6-sol",
      "claude-sonnet-4-6",
      "openai",
      "/gpt-5.6-sol",
      "openai/",
      "openai/gpt-5.6-sol/extra",
      "OpenAI/gpt-5.6-sol",
      "openai/not-in-catalog",
      "unknown/model",
      "",
    ]) {
      expect(() => getSubscriptionProviderForModel(model)).toThrow();
    }
  });

  it("recognizes valid and retired selections without substituting a default", () => {
    expect(getValidModelOrReplacement("gpt-5.4")).toBe("openai/gpt-5.4");
    for (const model of ["openai/gpt-5.3-codex", "gpt-5.3-codex-spark"]) {
      expect(getValidModelOrReplacement(model)).toBe("openai/gpt-6-sol");
    }
    for (const model of ["openai/gpt-5.2", "invalid-model", "", null, undefined]) {
      expect(getValidModelOrReplacement(model)).toBeUndefined();
    }
  });

  it("returns canonical valid models or the default fallback", () => {
    expect(getValidModelOrDefault("claude-sonnet-4-6")).toBe("anthropic/claude-sonnet-4-6");
    for (const model of [
      "gpt-5.3-codex",
      "openai/gpt-5.3-codex",
      "gpt-5.3-codex-spark",
      "openai/gpt-5.3-codex-spark",
    ]) {
      expect(getValidModelOrDefault(model)).toBe("openai/gpt-6-sol");
    }
    expect(getValidModelOrDefault("gpt-5.2-codex")).toBe(DEFAULT_MODEL);
    expect(getValidModelOrDefault("invalid-model")).toBe(DEFAULT_MODEL);
    expect(getValidModelOrDefault(undefined)).toBe(DEFAULT_MODEL);
    expect(getValidModelOrDefault(null)).toBe(DEFAULT_MODEL);
    expect(getValidModelOrDefault("")).toBe(DEFAULT_MODEL);
  });

  it("reports reasoning support and default efforts", () => {
    expect(supportsReasoning("anthropic/claude-sonnet-4-6")).toBe(true);
    expect(supportsReasoning("claude-opus-4-8")).toBe(true);
    expect(supportsReasoning("openai/gpt-5.4")).toBe(true);
    expect(supportsReasoning("openai/gpt-5.6-terra")).toBe(true);
    expect(supportsReasoning("xai/grok-build-0.1")).toBe(false);
    expect(supportsReasoning("deepseek/deepseek-flash")).toBe(false);
    expect(supportsReasoning("invalid")).toBe(false);

    expect(getDefaultReasoningEffort("anthropic/claude-haiku-4-5")).toBe("max");
    expect(getDefaultReasoningEffort("anthropic/claude-sonnet-4-6")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-opus-4-8")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-sonnet-5")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-sonnet-5-5")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-sonnet-5-6")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-opus-5")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-opus-5-5")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-opus-5-6")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-fable-5")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-fable-5-1")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-fable-5-2")).toBe("high");
    expect(getDefaultReasoningEffort("anthropic/claude-haiku-5-5")).toBe("high");
    expect(getDefaultReasoningEffort("openai/gpt-5.3-codex")).toBeUndefined();
    expect(getDefaultReasoningEffort("openai/gpt-5.5")).toBeUndefined();
    expect(getDefaultReasoningEffort("openai/gpt-5.6-sol")).toBe("medium");
    expect(getDefaultReasoningEffort("openai/gpt-5.6-terra")).toBe("medium");
    expect(getDefaultReasoningEffort("openai/gpt-5.6-luna")).toBe("medium");
    expect(getDefaultReasoningEffort("xai/grok-build-0.1")).toBeUndefined();
    expect(getDefaultReasoningEffort("deepseek/deepseek-v4-pro")).toBeUndefined();
  });

  it("returns reasoning configurations for supported model families", () => {
    expect(getReasoningConfig("anthropic/claude-haiku-4-5")).toEqual({
      efforts: ["high", "max"],
      default: "max",
    });
    expect(getReasoningConfig("anthropic/claude-sonnet-4-6")).toEqual({
      efforts: ["low", "medium", "high", "max"],
      default: "high",
    });
    expect(getReasoningConfig("anthropic/claude-sonnet-5")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      default: "high",
    });
    expect(getReasoningConfig("anthropic/claude-sonnet-5-5")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      default: "high",
    });
    expect(getReasoningConfig("anthropic/claude-opus-4-8")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      default: "high",
    });
    expect(getReasoningConfig("anthropic/claude-opus-5")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      default: "high",
    });
    expect(getReasoningConfig("anthropic/claude-opus-5-5")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      default: "high",
    });
    for (const model of [
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-sonnet-5-6",
      "anthropic/claude-opus-5-6",
      "anthropic/claude-fable-5-1",
      "anthropic/claude-fable-5-2",
    ]) {
      expect(getReasoningConfig(model)).toEqual({
        efforts: ["low", "medium", "high", "xhigh", "max"],
        default: "high",
      });
    }
    expect(getReasoningConfig("openai/gpt-5.4")).toEqual({
      efforts: ["none", "low", "medium", "high", "xhigh"],
      default: undefined,
    });
    expect(getReasoningConfig("openai/gpt-6-astra")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    expect(getReasoningConfig("openai/gpt-6-sol")).toEqual({
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    expect(getReasoningConfig("openai/gpt-6-luna")).toEqual({
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    expect(getReasoningConfig("openai/gpt-6.1-sol")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    expect(getReasoningConfig("openai/gpt-6.1-terra")).toEqual({
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    for (const model of ["openai/gpt-6.2-astra", "openai/gpt-6.2-sol", "openai/gpt-6.3-astra"]) {
      expect(getReasoningConfig(model)).toEqual({
        efforts: ["low", "medium", "high", "xhigh", "max"],
        default: "medium",
      });
    }
    expect(getReasoningConfig("openai/gpt-5.6-sol")).toEqual({
      efforts: ["none", "low", "medium", "high", "xhigh"],
      default: "medium",
    });
    expect(getReasoningConfig("openai/gpt-5.6-terra")).toEqual({
      efforts: ["none", "low", "medium", "high", "xhigh"],
      default: "medium",
    });
    expect(getReasoningConfig("openai/gpt-5.6-luna")).toEqual({
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
      default: "medium",
    });
    expect(getReasoningConfig("openai/gpt-5.3-codex")).toBeUndefined();
    expect(getReasoningConfig("xai/grok-4.5")).toEqual({
      efforts: ["low", "medium", "high"],
      default: "high",
    });
    expect(getReasoningConfig("xai/grok-4.6")).toEqual({
      efforts: ["low", "medium", "high", "xhigh"],
      default: "high",
    });
    expect(getReasoningConfig("xai/grok-4.7")).toEqual({
      efforts: ["low", "medium", "high", "xhigh"],
      default: "high",
    });
    expect(getReasoningConfig("xai/grok-build-0.1")).toBeUndefined();
    expect(getReasoningConfig("deepseek/deepseek-flash")).toBeUndefined();
    expect(getReasoningConfig("deepseek/deepseek-flash")).toBeUndefined();
    for (const model of ["opencode/gemini-4-neon", "opencode/gemini-4-hydrogen"]) {
      expect(getReasoningConfig(model)).toEqual({
        efforts: ["low", "medium", "high", "xhigh"],
        default: "high",
      });
    }
    expect(getReasoningConfig("opencode/qwen3.8-omni-flash")).toEqual({
      efforts: ["none", "low", "medium", "xhigh"],
      default: undefined,
    });
    expect(getReasoningConfig("opencode/amazon-ergo-1.0")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      default: undefined,
    });
    for (const model of [
      "opencode/kimi-k3.1-pro-fast",
      "opencode/glm-5.3-fast",
      "opencode/deepseek-v4.1-flash-fast",
      "opencode-go/glm-5.3-fast",
      "opencode-go/kimi-k3.1-pro-fast",
      "opencode-go/deepseek-v4.1-flash-fast",
    ]) {
      expect(getReasoningConfig(model)).toEqual({
        efforts: ["low", "high", "max"],
        default: undefined,
      });
    }
    expect(getReasoningConfig("opencode/minimax-m3.1-flash")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      default: undefined,
    });
    expect(getReasoningConfig("opencode/hy4")).toEqual({
      efforts: ["none", "high"],
      default: undefined,
    });
    expect(getReasoningConfig("opencode/nemotron-3.5-super-vl")).toBeUndefined();
    expect(getReasoningConfig("opencode/minimax-m3")).toBeUndefined();
    expect(getReasoningConfig("opencode-go/longcat-2.5")).toBeUndefined();
  });

  it("validates reasoning efforts per model", () => {
    expect(isValidReasoningEffort("anthropic/claude-haiku-4-5", "high")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-haiku-4-5", "low")).toBe(false);
    expect(isValidReasoningEffort("anthropic/claude-opus-4-8", "xhigh")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-opus-4-8", "none")).toBe(false);
    expect(isValidReasoningEffort("anthropic/claude-sonnet-5", "xhigh")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-sonnet-5-5", "max")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-sonnet-5-5", "none")).toBe(false);
    expect(isValidReasoningEffort("anthropic/claude-sonnet-5-6", "max")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-sonnet-5-6", "none")).toBe(false);
    expect(isValidReasoningEffort("anthropic/claude-opus-5", "xhigh")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-opus-5", "none")).toBe(false);
    expect(isValidReasoningEffort("anthropic/claude-opus-5-5", "xhigh")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-opus-5-5", "none")).toBe(false);
    expect(isValidReasoningEffort("anthropic/claude-opus-5-6", "xhigh")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-opus-5-6", "none")).toBe(false);
    expect(isValidReasoningEffort("anthropic/claude-fable-5", "max")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-fable-5-1", "max")).toBe(true);
    expect(isValidReasoningEffort("anthropic/claude-fable-5-1", "none")).toBe(false);
    expect(isValidReasoningEffort("openai/gpt-5.4", "none")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6-astra", "max")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6-astra", "ultra")).toBe(false);
    expect(isValidReasoningEffort("openai/gpt-6-astra", "none")).toBe(false);
    expect(isValidReasoningEffort("openai/gpt-6-sol", "none")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6-sol", "max")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6.1-sol", "max")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6.1-sol", "none")).toBe(false);
    expect(isValidReasoningEffort("openai/gpt-6.1-terra", "none")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6.1-terra", "max")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6.2-astra", "max")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6.2-astra", "none")).toBe(false);
    expect(isValidReasoningEffort("openai/gpt-6.2-sol", "max")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6.2-sol", "none")).toBe(false);
    expect(isValidReasoningEffort("openai/gpt-6.3-astra", "max")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6.3-astra", "none")).toBe(false);
    expect(isValidReasoningEffort("openai/gpt-6-luna", "none")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-6-luna", "max")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-5.6-sol", "xhigh")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-5.6-sol", "max")).toBe(false);
    expect(isValidReasoningEffort("openai/gpt-5.6-luna", "max")).toBe(true);
    expect(isValidReasoningEffort("openai/gpt-5.3-codex", "high")).toBe(false);
    expect(isValidReasoningEffort("xai/grok-4.6", "high")).toBe(true);
    expect(isValidReasoningEffort("xai/grok-4.6", "xhigh")).toBe(true);
    expect(isValidReasoningEffort("xai/grok-4.6", "max")).toBe(false);
    expect(isValidReasoningEffort("xai/grok-4.7", "xhigh")).toBe(true);
    expect(isValidReasoningEffort("xai/grok-4.7", "max")).toBe(false);
    expect(isValidReasoningEffort("xai/grok-4.5", "xhigh")).toBe(false);
    expect(isValidReasoningEffort("xai/grok-build-0.1", "high")).toBe(false);
    expect(isValidReasoningEffort("xai/grok-build-0.1", "xhigh")).toBe(false);
    expect(isValidReasoningEffort("deepseek/deepseek-v4-pro", "high")).toBe(false);
    expect(isValidReasoningEffort("invalid", "high")).toBe(false);
    expect(isValidReasoningEffort("anthropic/claude-haiku-4-5", "")).toBe(false);
  });

  it("groups display options and excludes opt-in providers from default enabled models", () => {
    expect(
      MODEL_OPTIONS.find((group) => group.category === "Anthropic")?.models.map((m) => m.id)
    ).toEqual(ANTHROPIC_MODELS);
    expect(
      MODEL_OPTIONS.find((group) => group.category === "OpenAI")?.models.map((m) => m.id)
    ).toEqual(OPENAI_MODELS);
    expect(
      MODEL_OPTIONS.find((group) => group.category === "xAI / SuperGrok")?.models.map((m) => m.id)
    ).toEqual(XAI_MODELS);
    expect(
      MODEL_OPTIONS.find((group) => group.category === "OpenCode Zen")?.models.map((m) => m.id)
    ).toEqual(ZEN_MODELS);
    expect(
      MODEL_OPTIONS.find((group) => group.category === "OpenCode Go")?.models.map((m) => m.id)
    ).toEqual(GO_MODELS);
    expect(
      MODEL_OPTIONS.find((group) => group.category === "Kimi Coding Plan")?.models.map((m) => m.id)
    ).toEqual(KIMI_CODE_PLAN_MODELS);
    expect(
      MODEL_OPTIONS.find((group) => group.category === "Z.AI Coding Plan")?.models.map((m) => m.id)
    ).toEqual(ZAI_CODING_PLAN_MODELS);
    expect(
      MODEL_OPTIONS.find((group) => group.category === "DeepSeek")?.models.map((m) => m.id)
    ).toEqual(DEEPSEEK_MODELS);

    expect(DEFAULT_ENABLED_MODELS).toEqual([...ANTHROPIC_MODELS, ...OPENAI_MODELS]);
    for (const optInModel of [
      ...XAI_MODELS,
      ...ZEN_MODELS,
      ...GO_MODELS,
      ...KIMI_CODE_PLAN_MODELS,
      ...ZAI_CODING_PLAN_MODELS,
      ...DEEPSEEK_MODELS,
    ]) {
      expect(DEFAULT_ENABLED_MODELS).not.toContain(optInModel);
    }
  });
});

describe("Google Vertex reasoning efforts", () => {
  it("maps the retired Vertex gemini-4-argon id to its replacement", () => {
    const replacement = getValidModelOrReplacement("google-vertex/gemini-4-argon");
    expect(replacement).toBe("google-vertex/gemini-4-carbon");
    expect(isValidModel(replacement!)).toBe(true);
    expect(isValidModel("google-vertex/gemini-4-argon")).toBe(false);
  });

  it("lists a default effort that is among the model's efforts", () => {
    const models = MODEL_CATALOG.flatMap((group) => group.models).filter((model) =>
      model.id.startsWith("google-vertex/")
    );
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      if (!("reasoning" in model) || !model.reasoning) continue;
      expect(model.reasoning.efforts).toContain(model.reasoning.default);
    }
  });
});
