import { describe, expect, it } from "vitest";
import { TEST_MODELS, type ValidModel } from "@open-inspect/shared/models";
import {
  normalizeModelSelection,
  resolveInlinePromptOptions,
  sessionLaunchPlanSchema,
} from "./inline-flags";

const noop = { id: "noop", apiKey: true, subscription: false } as const;
const claudeSubscription = { id: "anthropic", apiKey: false, subscription: true } as const;

describe("resolveInlinePromptOptions", () => {
  const defaults = { model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high" };
  const enabledModels = [
    "anthropic/claude-sonnet-4-6",
    "openai/gpt-5.6-sol",
  ] satisfies ValidModel[];
  const sessionDefaults = {
    model: "anthropic/claude-sonnet-4-6",
    reasoningEffort: "high",
  };

  it("resolves combined overrides against the inline model", () => {
    expect(
      resolveInlinePromptOptions(
        { model: "openai/gpt-5.6-sol", reasoningEffort: "xhigh" },
        defaults,
        enabledModels
      )
    ).toEqual({
      ok: true,
      turnPlan: {
        sessionDefaults,
        promptOverrides: { model: "openai/gpt-5.6-sol", reasoningEffort: "xhigh" },
        effective: { model: "openai/gpt-5.6-sol", reasoningEffort: "xhigh" },
      },
    });
  });

  it("normalizes bare model ids and preserves a compatible default effort", () => {
    expect(resolveInlinePromptOptions({ model: "gpt-5.6-sol" }, defaults, enabledModels)).toEqual({
      ok: true,
      turnPlan: {
        sessionDefaults,
        promptOverrides: { model: "openai/gpt-5.6-sol", reasoningEffort: "high" },
        effective: { model: "openai/gpt-5.6-sol", reasoningEffort: "high" },
      },
    });
  });

  it("keeps a disabled session model when applying a reasoning override", () => {
    expect(
      resolveInlinePromptOptions(
        { reasoningEffort: "high" },
        { model: "openai/gpt-5.6-sol", reasoningEffort: "xhigh" },
        ["anthropic/claude-sonnet-4-6"]
      )
    ).toEqual({
      ok: true,
      turnPlan: {
        sessionDefaults: { model: "openai/gpt-5.6-sol", reasoningEffort: "xhigh" },
        promptOverrides: { reasoningEffort: "high" },
        effective: { model: "openai/gpt-5.6-sol", reasoningEffort: "high" },
      },
    });
  });

  it("rejects disabled models and incompatible reasoning", () => {
    expect(
      resolveInlinePromptOptions({ model: "openai/gpt-5.5" }, defaults, enabledModels)
    ).toEqual({ ok: false, error: 'Model "openai/gpt-5.5" is not enabled.' });
    expect(resolveInlinePromptOptions({ reasoningEffort: "max" }, defaults, enabledModels)).toEqual(
      {
        ok: true,
        turnPlan: {
          sessionDefaults,
          promptOverrides: { reasoningEffort: "max" },
          effective: { model: "anthropic/claude-sonnet-4-6", reasoningEffort: "max" },
        },
      }
    );
    expect(
      resolveInlinePromptOptions(
        { model: "openai/gpt-5.6-sol", reasoningEffort: "max" },
        defaults,
        enabledModels
      )
    ).toEqual({
      ok: false,
      error:
        'Reasoning effort "max" is not valid for "openai/gpt-5.6-sol". Supported values: none, low, medium, high, xhigh.',
    });
  });

  it("refuses a !model whose provider is not connected instead of swapping it", () => {
    const result = resolveInlinePromptOptions(
      { model: "openai/gpt-5.6-sol" },
      { model: TEST_MODELS.default },
      [TEST_MODELS.default, "openai/gpt-5.6-sol"],
      { providerConnections: [noop], harness: "opencode" }
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(
      'Model "openai/gpt-5.6-sol" needs OpenAI, which is not connected.'
    );
  });

  it("accepts a !model from a connected provider", () => {
    expect(
      resolveInlinePromptOptions(
        { model: TEST_MODELS.reasoning },
        { model: TEST_MODELS.default },
        [TEST_MODELS.default, TEST_MODELS.reasoning],
        { providerConnections: [noop], harness: "opencode" }
      )
    ).toMatchObject({ ok: true, turnPlan: { effective: { model: TEST_MODELS.reasoning } } });
  });

  it.each([
    ["OpenCode", "opencode", false],
    ["Claude Agent", "claude", true],
    ["an unknown harness", undefined, true],
  ] as const)(
    "with only a Claude subscription, a !model Anthropic request on %s: accepted %s",
    (_label, harness, accepted) => {
      const result = resolveInlinePromptOptions(
        { model: "anthropic/claude-haiku-4-5" },
        { model: TEST_MODELS.default },
        [TEST_MODELS.default, "anthropic/claude-haiku-4-5"],
        { providerConnections: [noop, claudeSubscription], harness }
      );
      expect(result.ok).toBe(accepted);
      if (!accepted) {
        expect(!result.ok && result.error).toContain(
          "the OpenCode harness cannot use the connected Anthropic subscription"
        );
      }
    }
  );

  it("escapes Slack control tokens in validation errors", () => {
    expect(resolveInlinePromptOptions({ model: "<!channel>" }, defaults, enabledModels)).toEqual({
      ok: false,
      error: 'Unknown model "&lt;!channel&gt;".',
    });
    expect(
      resolveInlinePromptOptions({ reasoningEffort: "<@U123>" }, defaults, enabledModels)
    ).toEqual({
      ok: false,
      error:
        'Reasoning effort "&lt;@U123&gt;" is not valid for "anthropic/claude-sonnet-4-6". Supported values: low, medium, high, max.',
    });
  });
});

describe("normalizeModelSelection", () => {
  it("parses valid stored reasoning efforts and falls back for malformed values", () => {
    expect(
      normalizeModelSelection({ model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high" })
    ).toEqual({ model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high" });
    expect(
      normalizeModelSelection({ model: "anthropic/claude-sonnet-4-6", reasoningEffort: "ultra" })
    ).toEqual({ model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high" });
  });
});

describe("sessionLaunchPlanSchema", () => {
  it("drops an opening-prompt override saved before overrides were removed", () => {
    expect(
      sessionLaunchPlanSchema.parse({
        sessionDefaults: { model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high" },
        promptOverrides: { model: "openai/gpt-5.4" },
      })
    ).toEqual({
      sessionDefaults: { model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high" },
    });
  });
});
