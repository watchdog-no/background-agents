import { describe, expect, it, vi } from "vitest";
import { TEST_MODELS } from "@open-inspect/shared/models";
import {
  resolveConnectedSessionAgentSettings,
  type ResolveSessionAgentInput,
} from "../model-resolution";
import {
  getModelAvailability,
  MODEL_PREFERENCES_TIMEOUT_MS,
  type ModelAvailability,
} from "../model-availability";
import { describePromptRefusal, describeSessionCreateFailure } from "../launch-admission";
import type { Env } from "../types";

const anthropicModel = "anthropic/claude-sonnet-4-6";
const noopConnection = { id: "noop", apiKey: true, subscription: false } as const;
const availability: ModelAvailability = {
  enabledModels: [anthropicModel, TEST_MODELS.reasoning, TEST_MODELS.default],
  providerConnections: [noopConnection],
};
const input: ResolveSessionAgentInput = {
  envDefaultModel: anthropicModel,
  configModel: anthropicModel,
  configReasoningEffort: null,
  allowUserPreferenceOverride: true,
  allowLabelModelOverride: true,
};

describe("resolveConnectedSessionAgentSettings", () => {
  it("keeps a connected configured model", () => {
    expect(
      resolveConnectedSessionAgentSettings(
        { ...input, configModel: TEST_MODELS.default },
        availability
      )
    ).toMatchObject({ ok: true, model: TEST_MODELS.default });
  });

  it("falls back from a configured default whose provider is not connected", () => {
    expect(resolveConnectedSessionAgentSettings(input, availability)).toMatchObject({
      ok: true,
      harness: "opencode",
      model: TEST_MODELS.reasoning,
    });
  });

  it("prefers the deployment default when falling back", () => {
    expect(
      resolveConnectedSessionAgentSettings(
        { ...input, envDefaultModel: TEST_MODELS.default },
        availability
      )
    ).toMatchObject({ ok: true, model: TEST_MODELS.default });
  });

  it("skips connected models the Codex harness cannot run when falling back", () => {
    expect(
      resolveConnectedSessionAgentSettings(
        {
          ...input,
          configHarness: "codex",
          configModel: "openai/gpt-5.6-sol",
          envDefaultModel: "openai/gpt-5.6-sol",
        },
        {
          enabledModels: ["openai/gpt-5.6-sol", TEST_MODELS.default, TEST_MODELS.codex],
          providerConnections: [noopConnection],
        }
      )
    ).toMatchObject({ ok: true, harness: "codex", model: TEST_MODELS.codex });
  });

  it.each([
    ["model label", { labelModel: anthropicModel, configModel: TEST_MODELS.default }],
    ["model preference", { userModel: anthropicModel, configModel: TEST_MODELS.default }],
  ])("refuses a %s whose provider is not connected instead of swapping it", (choice, overrides) => {
    const result = resolveConnectedSessionAgentSettings({ ...input, ...overrides }, availability);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain("needs Anthropic, which is not connected");
    expect(!result.ok && result.message).toContain(`Change the ${choice}`);
  });

  it("asks an admin to connect a provider when nothing is selectable", () => {
    const result = resolveConnectedSessionAgentSettings(input, {
      ...availability,
      providerConnections: [],
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain(
      "Ask an admin to connect a provider under Settings › Model Providers"
    );
  });

  it.each([
    ["OpenCode", "opencode", TEST_MODELS.reasoning],
    ["Claude Agent", "claude", anthropicModel],
  ] as const)(
    "with only a Claude subscription, %s resolves the Anthropic default to %s",
    (_label, configHarness, model) => {
      expect(
        resolveConnectedSessionAgentSettings(
          { ...input, configHarness },
          {
            ...availability,
            providerConnections: [
              noopConnection,
              { id: "anthropic", apiKey: false, subscription: true },
            ],
          }
        )
      ).toMatchObject({ ok: true, harness: configHarness, model });
    }
  );

  it.each([
    ["unavailable", null],
    ["without connection status", { enabledModels: availability.enabledModels }],
  ])("keeps the resolved model when model preferences are %s", (_case, value) => {
    expect(resolveConnectedSessionAgentSettings(input, value)).toMatchObject({
      ok: true,
      model: anthropicModel,
    });
  });
});

describe("getModelAvailability", () => {
  function envReturning(respond: () => Response | Promise<Response>): Env {
    return {
      INTERNAL_CALLBACK_SECRET: "test-secret",
      SERVICE_AUTH_SECRET: "test-secret",
      CONTROL_PLANE: { fetch: vi.fn(async () => respond()) },
    } as unknown as Env;
  }

  it("reads enabled models and known provider connections", async () => {
    const env = envReturning(() =>
      Response.json({
        enabledModels: [TEST_MODELS.default],
        connectedProviders: ["noop"],
        providerConnections: [
          noopConnection,
          { id: "future-provider", apiKey: true, subscription: false },
        ],
      })
    );
    expect(await getModelAvailability(env)).toEqual({
      enabledModels: [TEST_MODELS.default],
      providerConnections: [noopConnection],
    });
    const fetch = (env.CONTROL_PLANE as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch;
    expect(String(fetch.mock.calls[0][0])).toBe("https://internal/model-preferences?strict=true");
  });

  it("returns null when the control plane is unavailable", async () => {
    expect(
      await getModelAvailability(envReturning(() => new Response("no", { status: 503 })))
    ).toBeNull();
    expect(
      await getModelAvailability(envReturning(() => Promise.reject(new Error("down"))))
    ).toBeNull();
  });

  it("returns null when the read times out", async () => {
    // An already-expired signal stands in for a read slower than the timeout.
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(AbortSignal.abort(new DOMException("timed out", "TimeoutError")));
    try {
      const env = {
        SERVICE_AUTH_SECRET: "test-secret",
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
      expect(await getModelAvailability(env)).toBeNull();
      expect(timeout).toHaveBeenCalledWith(MODEL_PREFERENCES_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
    }
  });
});

describe("describeSessionCreateFailure provider refusals", () => {
  it.each([
    ["provider_not_connected", 400],
    ["provider_selection_unavailable", 404],
  ])("relays the control plane's %s message", (code, status) => {
    const error = "Connect Anthropic under Settings › Model Providers.";
    expect(
      describeSessionCreateFailure({ status, body: JSON.stringify({ error, code }) }, "acme/app")
    ).toBe(`${error} No coding session was created.`);
  });
});

describe("describePromptRefusal", () => {
  it("relays a prompt refused because the model's provider is not connected", () => {
    const error = 'Model "anthropic/claude-sonnet-4-6" needs Anthropic, which is not connected.';
    expect(
      describePromptRefusal(
        JSON.stringify({ error, code: "provider_not_connected", provider: "anthropic" })
      )
    ).toBe(error);
  });

  it.each([
    JSON.stringify({ error: "Cannot run.", code: "HARNESS_MODEL_INCOMPATIBLE" }),
    JSON.stringify({ code: "provider_not_connected" }),
    "not json",
  ])("returns null for any other failure: %s", (body) => {
    expect(describePromptRefusal(body)).toBeNull();
  });
});
