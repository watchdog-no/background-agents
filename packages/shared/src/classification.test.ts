import { describe, expect, it } from "vitest";
import {
  CLASSIFICATION_INTEGRATION_IDS,
  CLASSIFICATION_PROVIDER_IDS,
  CLASSIFICATION_REQUEST_TIMEOUT_MS,
  CLASSIFICATION_ROUTE_TIMEOUT_MS,
  CLASSIFICATION_TOOLS,
  CLASSIFY_CONFIGURATION_ERROR_CODES,
  CLASSIFY_ERROR_CODES,
  CLASSIFY_ERROR_STATUS,
  CLASSIFY_RESPONSE_SCHEMAS,
  CLASSIFICATION_OUTPUT_SCHEMAS,
  MAX_CLASSIFICATION_PROMPT_CHARS,
  checkClassificationModel,
  checkClassificationSettings,
  classificationConfigurationIssueSchema,
  pinnedApiKeyUnavailableIssue,
  pinnedClassificationApiKeyId,
  classificationRoutePath,
  classifyErrorResponseSchema,
  classifyRequestSchema,
  filterClassificationModelOptions,
  isClassificationIntegrationId,
  isClassificationModelSelectable,
  isClassifyConfigurationErrorCode,
  linearClassificationOutputSchema,
  noopClassificationOutput,
  selectRelevantCandidates,
  slackClassificationOutputSchema,
} from "./classification";
import type { ProviderConnection } from "./model-providers";
import { getModelOptions, TEST_MODELS } from "./models";

const NOOP_KEY: ProviderConnection = { id: "noop", apiKey: true, subscription: false };
const ANTHROPIC_KEY: ProviderConnection = { id: "anthropic", apiKey: true, subscription: false };
const ANTHROPIC_SUBSCRIPTION: ProviderConnection = {
  id: "anthropic",
  apiKey: false,
  subscription: true,
};

describe("checkClassificationModel", () => {
  it.each([undefined, null, "", "  "])("reports %j as not configured", (model) => {
    expect(checkClassificationModel(model, [NOOP_KEY])).toMatchObject({
      code: "classification_not_configured",
    });
  });

  it("accepts a catalog model whose provider is connected by API key", () => {
    expect(checkClassificationModel(TEST_MODELS.default, [NOOP_KEY])).toBeNull();
    expect(checkClassificationModel("anthropic/claude-haiku-5-5", [ANTHROPIC_KEY])).toBeNull();
    // Bare legacy ids normalize to the catalog id.
    expect(checkClassificationModel("claude-haiku-5-5", [ANTHROPIC_KEY])).toBeNull();
  });

  it("refuses a provider connected only by subscription, and says why", () => {
    const issue = checkClassificationModel("anthropic/claude-haiku-5-5", [ANTHROPIC_SUBSCRIPTION]);
    expect(issue).toMatchObject({ code: "provider_not_connected", provider: "anthropic" });
    expect(issue?.message).toContain("subscriptions can't be used for classification");
    expect(issue?.message).toContain("Settings › Model Providers");
  });

  it("refuses a provider that is not connected at all", () => {
    expect(checkClassificationModel("openai/gpt-6-sol", [ANTHROPIC_KEY])).toMatchObject({
      code: "provider_not_connected",
      provider: "openai",
      message: expect.stringContaining("none is connected"),
    });
    // noop is in the connections only when the control plane enables it.
    expect(checkClassificationModel(TEST_MODELS.default, [])).toMatchObject({
      code: "provider_not_connected",
      provider: "noop",
    });
  });

  it("refuses a provider without a classification client, even with an API key", () => {
    expect(
      checkClassificationModel("deepseek/deepseek-flash", [
        { id: "deepseek", apiKey: true, subscription: false },
      ])
    ).toMatchObject({ code: "classification_model_unsupported", provider: "deepseek" });
  });

  it("refuses ids outside the catalog", () => {
    expect(checkClassificationModel("gpt-5.4-mini", [])).toMatchObject({
      code: "classification_model_unsupported",
    });
  });

  it("refuses noop as unsupported, without naming it, when noop is disabled", () => {
    const issue = checkClassificationModel(TEST_MODELS.default, [NOOP_KEY], {
      noopEnabled: false,
    });
    expect(issue).toMatchObject({ code: "classification_model_unsupported" });
    expect(issue).not.toHaveProperty("provider");
    expect(
      checkClassificationModel(TEST_MODELS.default, [NOOP_KEY], { noopEnabled: true })
    ).toBeNull();
  });

  it("resolves a retired id to its replacement", () => {
    expect(checkClassificationModel("anthropic/claude-sonnet-4-5", [ANTHROPIC_KEY])).toBeNull();
  });
});

describe("pinned classification API keys", () => {
  const KEY = "b".repeat(32);

  it("pin only an api_key selection with an account", () => {
    expect(
      pinnedClassificationApiKeyId("anthropic", { anthropic: { mode: "api_key", accountId: KEY } })
    ).toBe(KEY);
    expect(pinnedClassificationApiKeyId("anthropic", { anthropic: { mode: "api_key" } })).toBe(
      undefined
    );
    expect(
      pinnedClassificationApiKeyId("anthropic", {
        anthropic: { mode: "provider_account", accountId: KEY },
      })
    ).toBeUndefined();
    expect(pinnedClassificationApiKeyId("noop", undefined)).toBeUndefined();
  });

  it("report a gone pin with the route's code", () => {
    const issue = pinnedApiKeyUnavailableIssue("openai");
    expect(issue).toMatchObject({ code: "provider_selection_unavailable", provider: "openai" });
    expect(classificationConfigurationIssueSchema.parse(issue)).toEqual(issue);
  });
});

describe("checkClassificationSettings", () => {
  const KEY = "c".repeat(32);
  const model = "anthropic/claude-haiku-5-5";

  it("reports a pinned key when the provider has no API key left", () => {
    // Adding a key would not help: the pinned (deleted) key is still the one used.
    const pinned = { anthropic: { mode: "api_key" as const, accountId: KEY } };
    expect(
      checkClassificationSettings({ classificationModel: model, providerSelections: pinned }, [])
    ).toEqual(pinnedApiKeyUnavailableIssue("anthropic"));
    expect(
      checkClassificationSettings({ classificationModel: model, providerSelections: pinned }, [
        ANTHROPIC_SUBSCRIPTION,
      ])
    ).toMatchObject({ code: "provider_selection_unavailable" });
  });

  it("keeps the no-key error for the provider default and subscription pins", () => {
    for (const providerSelections of [
      undefined,
      { anthropic: { mode: "api_key" as const } },
      { anthropic: { mode: "provider_account" as const, accountId: KEY } },
    ]) {
      expect(
        checkClassificationSettings({ classificationModel: model, providerSelections }, [])
      ).toMatchObject({ code: "provider_not_connected", provider: "anthropic" });
    }
  });

  it("matches checkClassificationModel otherwise", () => {
    const pinned = { anthropic: { mode: "api_key" as const, accountId: KEY } };
    expect(
      checkClassificationSettings({ classificationModel: model, providerSelections: pinned }, [
        ANTHROPIC_KEY,
      ])
    ).toBeNull();
    expect(checkClassificationSettings(undefined, [ANTHROPIC_KEY])).toMatchObject({
      code: "classification_not_configured",
    });
  });
});

describe("classification model pickers", () => {
  it("offer only models of classification providers connected by API key", () => {
    const options = filterClassificationModelOptions(getModelOptions({ includeHidden: true }), [
      NOOP_KEY,
      ANTHROPIC_SUBSCRIPTION,
      { id: "deepseek", apiKey: true, subscription: false },
    ]);
    const ids = options.flatMap((category) => category.models.map((model) => model.id));
    expect(ids).toContain(TEST_MODELS.default);
    expect(ids.every((id) => id.startsWith("noop/"))).toBe(true);
    expect(options.every((category) => category.models.length > 0)).toBe(true);
  });

  it("isClassificationModelSelectable matches the rule", () => {
    expect(isClassificationModelSelectable(TEST_MODELS.default, [NOOP_KEY])).toBe(true);
    expect(isClassificationModelSelectable("anthropic/claude-haiku-5-5", [NOOP_KEY])).toBe(false);
  });

  it("support exactly the providers with a control-plane client", () => {
    expect(CLASSIFICATION_PROVIDER_IDS).toEqual([
      "anthropic",
      "openai",
      "google-vertex",
      "amazon-bedrock",
      "noop",
    ]);
  });
});

describe("classification tools and output schemas", () => {
  it("define one strict tool per integration", () => {
    expect(CLASSIFICATION_INTEGRATION_IDS).toEqual(["slack", "linear"]);
    expect(CLASSIFICATION_TOOLS.slack.name).toBe("classify_target");
    expect(CLASSIFICATION_TOOLS.linear.name).toBe("classify_repository");
    for (const tool of Object.values(CLASSIFICATION_TOOLS)) {
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("normalize Slack output", () => {
    expect(
      slackClassificationOutputSchema.parse({
        targetId: "  acme/api ",
        confidence: " HIGH ",
        reasoning: " named it ",
        alternatives: ["acme/web", " acme/web "],
      })
    ).toEqual({
      targetId: "acme/api",
      confidence: "high",
      reasoning: "named it",
      alternatives: ["acme/web"],
    });
    expect(
      slackClassificationOutputSchema.parse({
        targetId: " ",
        confidence: "low",
        reasoning: "unclear",
        alternatives: [],
      }).targetId
    ).toBeNull();
  });

  it("drop blank alternatives instead of rejecting the answer", () => {
    for (const schema of [slackClassificationOutputSchema, linearClassificationOutputSchema]) {
      const key = schema === slackClassificationOutputSchema ? "targetId" : "repoId";
      expect(
        schema.parse({
          [key]: "acme/api",
          confidence: "high",
          reasoning: "named it",
          alternatives: ["", "  ", "acme/web"],
        }).alternatives
      ).toEqual(["acme/web"]);
      expect(
        schema.safeParse({
          [key]: "acme/api",
          confidence: "high",
          reasoning: "named it",
          alternatives: [1],
        }).success
      ).toBe(false);
    }
  });

  it("accept a blank Linear reasoning, but not a blank Slack one (Slack shows it)", () => {
    expect(
      linearClassificationOutputSchema.parse({
        repoId: "acme/api",
        confidence: "high",
        reasoning: "  ",
        alternatives: [],
      })
    ).toEqual({ repoId: "acme/api", confidence: "high", reasoning: "", alternatives: [] });
    expect(
      slackClassificationOutputSchema.safeParse({
        targetId: "acme/api",
        confidence: "high",
        reasoning: "  ",
        alternatives: [],
      }).success
    ).toBe(false);
  });

  it("reject malformed output", () => {
    expect(
      linearClassificationOutputSchema.safeParse({
        repoId: "acme/api",
        confidence: "sure",
        reasoning: "x",
        alternatives: [],
      }).success
    ).toBe(false);
    expect(
      slackClassificationOutputSchema.safeParse({ targetId: null, confidence: "low" }).success
    ).toBe(false);
  });

  it("are idempotent, so a bot can re-parse the route's output", () => {
    const once = linearClassificationOutputSchema.parse({
      repoId: " acme/api ",
      confidence: "Medium",
      reasoning: " r ",
      alternatives: ["a", "a"],
    });
    expect(linearClassificationOutputSchema.parse(once)).toEqual(once);
  });
});

describe("noopClassificationOutput", () => {
  it.each(CLASSIFICATION_INTEGRATION_IDS)(
    "returns a null, low-confidence target for %s without the marker",
    (integration) => {
      const output = CLASSIFICATION_OUTPUT_SCHEMAS[integration].parse(
        noopClassificationOutput(integration, "fix the login bug")
      );
      expect(output).toMatchObject({ confidence: "low", alternatives: [] });
      expect(Object.values(output)[0]).toBeNull();
    }
  );

  it("returns the marker's target with high confidence", () => {
    expect(
      slackClassificationOutputSchema.parse(
        noopClassificationOutput("slack", "please noop-classify:acme/api now")
      )
    ).toMatchObject({ targetId: "acme/api", confidence: "high" });
    expect(
      linearClassificationOutputSchema.parse(
        noopClassificationOutput("linear", "noop-classify:acme/web")
      )
    ).toMatchObject({ repoId: "acme/web", confidence: "high" });
  });
});

describe("classify route contract", () => {
  it("has one bot-only path per integration", () => {
    expect(classificationRoutePath("slack")).toBe("/integrations/slack/classify");
    expect(isClassificationIntegrationId("linear")).toBe(true);
    expect(isClassificationIntegrationId("github")).toBe(false);
  });

  it("accepts only a bounded prompt", () => {
    expect(classifyRequestSchema.safeParse({ prompt: "hi" }).success).toBe(true);
    expect(classifyRequestSchema.safeParse({ prompt: "" }).success).toBe(false);
    expect(classifyRequestSchema.safeParse({ prompt: "hi", model: "x" }).success).toBe(false);
    expect(
      classifyRequestSchema.safeParse({ prompt: "x".repeat(MAX_CLASSIFICATION_PROMPT_CHARS + 1) })
        .success
    ).toBe(false);
  });

  it("parses success and error responses", () => {
    expect(
      CLASSIFY_RESPONSE_SCHEMAS.slack.parse({
        output: { targetId: null, confidence: "low", reasoning: "r", alternatives: [] },
        provider: "noop",
        model: TEST_MODELS.default,
      }).provider
    ).toBe("noop");
    expect(
      classifyErrorResponseSchema.parse({
        error: "No classification model is set.",
        code: "classification_not_configured",
      }).code
    ).toBe("classification_not_configured");
  });

  it("maps configuration codes to 409 and every code to a status", () => {
    for (const code of CLASSIFY_ERROR_CODES) {
      expect(CLASSIFY_ERROR_STATUS[code] === 409).toBe(isClassifyConfigurationErrorCode(code));
    }
    expect(CLASSIFY_CONFIGURATION_ERROR_CODES).toHaveLength(6);
    expect(isClassifyConfigurationErrorCode("provider_auth_failed")).toBe(true);
    expect(isClassifyConfigurationErrorCode("classification_model_unavailable")).toBe(true);
    expect(isClassifyConfigurationErrorCode("classification_failed")).toBe(false);
  });

  it("gives bots more time than one upstream request", () => {
    expect(CLASSIFICATION_ROUTE_TIMEOUT_MS).toBeGreaterThan(CLASSIFICATION_REQUEST_TIMEOUT_MS);
  });
});

describe("selectRelevantCandidates", () => {
  const pick = (items: string[], query: string, maxCount: number, maxChars = 1000) =>
    selectRelevantCandidates(
      items,
      query,
      (s) => s,
      (s) => s.length,
      { maxCount, maxChars }
    );

  it("ranks by shared words and keeps the original order among ties", () => {
    const items = ["acme/alpha", "acme/billing-ledger", "acme/beta", "acme/gamma"];
    expect(pick(items, "fix the billing ledger", 4).selected).toEqual([
      "acme/billing-ledger",
      "acme/alpha",
      "acme/beta",
      "acme/gamma",
    ]);
  });

  it("stops at the count and reports the total", () => {
    const result = pick(["a1", "b2", "c3"], "none", 2);
    expect(result).toEqual({ selected: ["a1", "b2"], total: 3 });
  });

  it("skips candidates that do not fit the character budget", () => {
    expect(pick(["aaaaaa", "bb", "cc"], "none", 5, 6).selected).toEqual(["bb", "cc"]);
  });
});
