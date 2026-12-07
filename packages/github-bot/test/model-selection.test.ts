import { describe, expect, it, vi } from "vitest";
import { parseInlinePromptFlags } from "@open-inspect/shared/inline-prompt-flags";
import { TEST_MODELS, type ValidModel } from "@open-inspect/shared/models";
import {
  applyInlineModelOverrides,
  MODEL_PREFERENCES_TIMEOUT_MS,
  resolveModelSelection,
} from "../src/model-selection";
import type { Logger } from "../src/logger";
import type { Env } from "../src/types";

const defaults = { model: "anthropic/claude-sonnet-4-6", reasoningEffort: "low" };
const harness = "opencode";
const enabledModels = [
  "anthropic/claude-sonnet-4-6",
  "anthropic/claude-haiku-4-5",
  "openai/gpt-5.6-sol",
  "opencode/minimax-m3",
] satisfies ValidModel[];

describe("applyInlineModelOverrides", () => {
  it("applies a model and reasoning override together", () => {
    expect(
      applyInlineModelOverrides(
        { model: "openai/gpt-5.6-sol", reasoningEffort: "xhigh" },
        defaults,
        enabledModels,
        harness
      )
    ).toEqual({
      ok: true,
      selection: { model: "openai/gpt-5.6-sol", reasoningEffort: "xhigh" },
    });
  });

  it("accepts a Bedrock model id containing ':' and '.' from the inline flag", () => {
    const parsed = parseInlinePromptFlags("!model:amazon-bedrock/amazon.nova-pro-v1:0 review this");
    expect(parsed).toMatchObject({
      ok: true,
      options: { model: "amazon-bedrock/amazon.nova-pro-v1:0" },
    });
    expect(
      applyInlineModelOverrides(
        { model: "amazon-bedrock/amazon.nova-pro-v1:0" },
        defaults,
        ["amazon-bedrock/amazon.nova-pro-v1:0"],
        harness
      )
    ).toEqual({
      ok: true,
      selection: { model: "amazon-bedrock/amazon.nova-pro-v1:0", reasoningEffort: null },
    });
  });

  it("normalizes bare model ids and keeps a compatible configured effort", () => {
    expect(
      applyInlineModelOverrides({ model: "gpt-5.6-sol" }, defaults, enabledModels, harness)
    ).toEqual({
      ok: true,
      selection: { model: "openai/gpt-5.6-sol", reasoningEffort: "low" },
    });
  });

  it("drops a configured effort the override model does not support", () => {
    expect(
      applyInlineModelOverrides(
        { model: "anthropic/claude-haiku-4-5" },
        defaults,
        enabledModels,
        harness
      )
    ).toEqual({
      ok: true,
      selection: { model: "anthropic/claude-haiku-4-5", reasoningEffort: null },
    });
  });

  it("applies a reasoning-only override to the configured model", () => {
    expect(applyInlineModelOverrides({ reasoningEffort: "max" }, defaults, [], harness)).toEqual({
      ok: true,
      selection: { model: "anthropic/claude-sonnet-4-6", reasoningEffort: "max" },
    });
  });

  it("rejects unknown and disabled models", () => {
    expect(applyInlineModelOverrides({ model: "gpt-9" }, defaults, enabledModels, harness)).toEqual(
      {
        ok: false,
        message: "Unknown model `gpt-9`.",
      }
    );
    expect(
      applyInlineModelOverrides(
        { model: "anthropic/claude-sonnet-4-6" },
        defaults,
        ["openai/gpt-5.6-sol"],
        harness
      )
    ).toEqual({
      ok: false,
      message:
        "Model `anthropic/claude-sonnet-4-6` is not enabled. Enable it under Settings › Models.",
    });
  });

  it("rejects reasoning the effective model does not support", () => {
    expect(applyInlineModelOverrides({ reasoningEffort: "xhigh" }, defaults, [], harness)).toEqual({
      ok: false,
      message:
        "Reasoning effort `xhigh` is not valid for `anthropic/claude-sonnet-4-6`. Supported values: `low`, `medium`, `high`, `max`.",
    });
    expect(
      applyInlineModelOverrides(
        { model: "opencode/minimax-m3", reasoningEffort: "high" },
        defaults,
        enabledModels,
        harness
      )
    ).toEqual({
      ok: false,
      message:
        "Reasoning effort `high` is not valid for `opencode/minimax-m3`. This model does not support reasoning controls.",
    });
  });

  it("keeps backticks in user-supplied values inside the code span", () => {
    expect(applyInlineModelOverrides({ model: "a`b" }, defaults, enabledModels, harness)).toEqual({
      ok: false,
      message: "Unknown model `` a`b ``.",
    });
  });
});

describe("resolveModelSelection compatibility", () => {
  const log: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnThis(),
  };

  it.each(["Review this", "!reasoning:high Review this"])(
    "checks the configured canonical model against the harness (%s)",
    async (prompt) => {
      const env = {
        SERVICE_AUTH_SECRET: "test-secret",
        CONTROL_PLANE: { fetch: vi.fn(async () => Response.json({ enabledModels })) },
      } as unknown as Env;

      expect(
        await resolveModelSelection(
          env,
          log,
          "trace-compatibility",
          { model: "gpt-5.6-sol", harness: "claude", reasoningEffort: null },
          parseInlinePromptFlags(prompt)
        )
      ).toMatchObject({
        ok: false,
        reason: "harness_model_incompatible",
        message: expect.stringContaining(
          'Model "openai/gpt-5.6-sol" cannot run on the Claude Agent harness.'
        ),
      });
    }
  );

  it("allows a compatible inline override to repair incompatible defaults", async () => {
    const env = {
      SERVICE_AUTH_SECRET: "test-secret",
      CONTROL_PLANE: { fetch: vi.fn(async () => Response.json({ enabledModels })) },
    } as unknown as Env;

    expect(
      await resolveModelSelection(
        env,
        log,
        "trace-compatible-override",
        { model: "openai/gpt-5.6-sol", harness: "claude", reasoningEffort: "low" },
        parseInlinePromptFlags("!model:claude-sonnet-4-6 Review this")
      )
    ).toEqual({
      ok: true,
      overridden: true,
      selection: {
        model: "anthropic/claude-sonnet-4-6",
        harness: "claude",
        reasoningEffort: "low",
      },
    });
  });

  it("uses Codex reasoning capabilities for inline overrides", async () => {
    const env = { CONTROL_PLANE: { fetch: vi.fn() } } as unknown as Env;
    const codexDefaults = {
      model: "openai/gpt-5.6-sol",
      harness: "codex" as const,
      reasoningEffort: "low",
    };

    await expect(
      resolveModelSelection(
        env,
        log,
        "trace-codex-max",
        codexDefaults,
        parseInlinePromptFlags("!reasoning:max Review this")
      )
    ).resolves.toMatchObject({
      ok: true,
      selection: { reasoningEffort: "max" },
    });
    await expect(
      resolveModelSelection(
        env,
        log,
        "trace-codex-none",
        codexDefaults,
        parseInlinePromptFlags("!reasoning:none Review this")
      )
    ).resolves.toMatchObject({
      ok: false,
      reason: "invalid_inline_flags",
      message: expect.stringContaining(
        "Supported values: `low`, `medium`, `high`, `xhigh`, `max`."
      ),
    });
  });
});

describe("resolveModelSelection provider connection", () => {
  const log: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnThis(),
  };
  const anthropicModel = "anthropic/claude-sonnet-4-6";
  const noopConnection = { id: "noop", apiKey: true, subscription: false };

  function envWith(body: unknown, status = 200, defaultModel: string = anthropicModel): Env {
    return {
      SERVICE_AUTH_SECRET: "test-secret",
      DEFAULT_MODEL: defaultModel,
      CONTROL_PLANE: { fetch: vi.fn(async () => Response.json(body, { status })) },
    } as unknown as Env;
  }

  const preferences = {
    enabledModels: [anthropicModel, TEST_MODELS.reasoning, TEST_MODELS.default],
    providerConnections: [noopConnection],
  };

  it("falls back from a configured default whose provider is not connected", async () => {
    expect(
      await resolveModelSelection(
        envWith(preferences),
        log,
        "trace-fallback",
        { model: anthropicModel, harness: "opencode", reasoningEffort: null },
        undefined
      )
    ).toMatchObject({ ok: true, selection: { model: TEST_MODELS.reasoning } });
  });

  it("prefers the deployment default when falling back", async () => {
    expect(
      await resolveModelSelection(
        envWith(preferences, 200, TEST_MODELS.default),
        log,
        "trace-fallback-default",
        { model: anthropicModel, harness: "opencode", reasoningEffort: null },
        undefined
      )
    ).toMatchObject({ ok: true, selection: { model: TEST_MODELS.default } });
  });

  it("skips connected models the Codex harness cannot run when falling back", async () => {
    expect(
      await resolveModelSelection(
        envWith({
          enabledModels: ["openai/gpt-5.6-sol", TEST_MODELS.default, TEST_MODELS.codex],
          providerConnections: [noopConnection],
        }),
        log,
        "trace-codex-fallback",
        { model: "openai/gpt-5.6-sol", harness: "codex", reasoningEffort: null },
        undefined
      )
    ).toMatchObject({ ok: true, selection: { model: TEST_MODELS.codex, harness: "codex" } });
  });

  it.each([
    ["high", "high"],
    ["xhigh", null],
  ])(
    "keeps configured effort %s on the fallback only when it supports it",
    async (effort, kept) => {
      expect(
        await resolveModelSelection(
          envWith({
            enabledModels: ["openai/gpt-5.6-sol", TEST_MODELS.reasoning],
            providerConnections: [noopConnection],
          }),
          log,
          "trace-fallback-effort",
          { model: "openai/gpt-5.6-sol", harness: "opencode", reasoningEffort: effort },
          undefined
        )
      ).toMatchObject({
        ok: true,
        selection: { model: TEST_MODELS.reasoning, reasoningEffort: kept },
      });
    }
  );

  it("keeps the configured default when model preferences time out", async () => {
    // An already-expired signal stands in for a read slower than the timeout.
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(AbortSignal.abort(new DOMException("timed out", "TimeoutError")));
    try {
      const env = {
        SERVICE_AUTH_SECRET: "test-secret",
        DEFAULT_MODEL: anthropicModel,
        CONTROL_PLANE: {
          fetch: vi.fn((_url: string, init?: RequestInit) =>
            init?.signal?.aborted
              ? Promise.reject(init.signal.reason)
              : Promise.resolve(
                  Response.json({
                    enabledModels: [TEST_MODELS.default],
                    providerConnections: [noopConnection],
                  })
                )
          ),
        },
      } as unknown as Env;
      expect(
        await resolveModelSelection(
          env,
          log,
          "trace-timeout",
          { model: anthropicModel, harness: "opencode", reasoningEffort: null },
          undefined
        )
      ).toMatchObject({ ok: true, selection: { model: anthropicModel } });
      expect(timeout).toHaveBeenCalledWith(MODEL_PREFERENCES_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
    }
  });

  it("keeps a connected configured default", async () => {
    expect(
      await resolveModelSelection(
        envWith(preferences),
        log,
        "trace-connected",
        { model: TEST_MODELS.default, harness: "opencode", reasoningEffort: null },
        undefined
      )
    ).toMatchObject({ ok: true, selection: { model: TEST_MODELS.default } });
  });

  it("refuses a !model whose provider is not connected instead of swapping it", async () => {
    const result = await resolveModelSelection(
      envWith(preferences),
      log,
      "trace-inline-unconnected",
      { model: TEST_MODELS.default, harness: "opencode", reasoningEffort: null },
      parseInlinePromptFlags(`!model ${anthropicModel} Review this`)
    );
    expect(result).toMatchObject({ ok: false, reason: "invalid_inline_flags" });
    expect(!result.ok && result.message).toContain(
      `Model "${anthropicModel}" needs Anthropic, which is not connected.`
    );
  });

  it("asks an admin to connect a provider when nothing is selectable", async () => {
    const result = await resolveModelSelection(
      envWith({ ...preferences, providerConnections: [] }),
      log,
      "trace-none",
      { model: anthropicModel, harness: "opencode", reasoningEffort: null },
      undefined
    );
    expect(result).toMatchObject({ ok: false, reason: "no_selectable_model" });
    expect(!result.ok && result.message).toContain(
      "Ask an admin to connect a provider under Settings › Model Providers"
    );
  });

  it("keeps the configured default when model preferences are unavailable", async () => {
    expect(
      await resolveModelSelection(
        envWith({ error: "unavailable" }, 503),
        log,
        "trace-unavailable",
        { model: anthropicModel, harness: "opencode", reasoningEffort: null },
        undefined
      )
    ).toMatchObject({ ok: true, selection: { model: anthropicModel } });
  });

  it.each([
    ["OpenCode", "opencode", TEST_MODELS.reasoning],
    ["Claude Agent", "claude", anthropicModel],
  ] as const)(
    "with only a Claude subscription, %s resolves the Anthropic default to %s",
    async (_label, configHarness, model) => {
      expect(
        await resolveModelSelection(
          envWith({
            ...preferences,
            providerConnections: [
              noopConnection,
              { id: "anthropic", apiKey: false, subscription: true },
            ],
          }),
          log,
          "trace-subscription",
          { model: anthropicModel, harness: configHarness, reasoningEffort: null },
          undefined
        )
      ).toMatchObject({ ok: true, selection: { model, harness: configHarness } });
    }
  );

  it("refuses a !model the OpenCode harness can reach only by an unusable subscription", async () => {
    const result = await resolveModelSelection(
      envWith({
        ...preferences,
        providerConnections: [
          noopConnection,
          { id: "anthropic", apiKey: false, subscription: true },
        ],
      }),
      log,
      "trace-subscription-inline",
      { model: TEST_MODELS.default, harness: "opencode", reasoningEffort: null },
      parseInlinePromptFlags(`!model ${anthropicModel} Review this`)
    );
    expect(result).toMatchObject({ ok: false, reason: "invalid_inline_flags" });
    expect(!result.ok && result.message).toContain(
      "cannot use the connected Anthropic subscription"
    );
  });

  it("keeps the configured default when connection status is unknown", async () => {
    expect(
      await resolveModelSelection(
        envWith({ enabledModels: preferences.enabledModels }),
        log,
        "trace-unknown",
        { model: anthropicModel, harness: "opencode", reasoningEffort: null },
        undefined
      )
    ).toMatchObject({ ok: true, selection: { model: anthropicModel } });
  });
});
