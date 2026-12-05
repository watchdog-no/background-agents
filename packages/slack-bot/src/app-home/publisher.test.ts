import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ENABLED_MODELS, TEST_MODELS } from "@open-inspect/shared/models";
import type { HarnessId } from "@open-inspect/shared/harnesses";
import { publishView } from "@open-inspect/shared/slack";
import type * as SlackModule from "@open-inspect/shared/slack";
import type * as BranchPreferencesModule from "../branch-preferences";
import type { Env } from "../types";
import type { AppHomeView } from "./slack-types";
import { publishAppHome } from "./publisher";

vi.mock("@open-inspect/shared/slack", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackModule>()),
  publishView: vi.fn(),
}));
vi.mock("../branch-preferences", async (importOriginal) => ({
  ...(await importOriginal<typeof BranchPreferencesModule>()),
  getUserRepoBranchPreferences: vi.fn(async () => new Map()),
}));
vi.mock("../classifier/repos", () => ({ getAvailableRepos: vi.fn(async () => []) }));
vi.mock("../slack-settings", () => ({
  getSlackSettings: vi.fn(async () => ({ harness: "opencode" })),
}));

describe("publishAppHome model availability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(publishView).mockResolvedValue({ ok: true });
  });

  it.each(["enabled", "disabled", "HTTP error", "non-strict fallback"])(
    "renders an opt-in preference with %s model preferences",
    async (state) => {
      const preferences = {
        userId: "U123",
        model: "xai/grok-4.6",
        reasoningEffort: "high",
        updatedAt: 1,
      };
      const fetch = vi.fn(async (input: RequestInfo | URL) => {
        if (state === "non-strict fallback" && !String(input).includes("strict=true")) {
          return Response.json({ enabledModels: DEFAULT_ENABLED_MODELS });
        }
        if (state === "HTTP error" || state === "non-strict fallback") {
          return new Response("unavailable", { status: 503 });
        }
        return Response.json({
          enabledModels: state === "enabled" ? [preferences.model] : ["anthropic/claude-haiku-4-5"],
        });
      });
      const env = {
        SLACK_BOT_TOKEN: "xoxb-test",
        SERVICE_AUTH_SECRET: "test-secret",
        CONTROL_PLANE: { fetch },
        SLACK_KV: { get: vi.fn(async () => preferences) },
      } as unknown as Env;

      await publishAppHome(env, "U123");

      expect(fetch).toHaveBeenCalledOnce();
      expect(String(fetch.mock.calls[0][0])).toBe("https://internal/model-preferences?strict=true");
      const view = vi.mocked(publishView).mock.calls[0][2] as AppHomeView;
      const texts = view.blocks
        .flatMap((block) =>
          block.type === "section"
            ? [block.text.text]
            : block.type === "context"
              ? block.elements.map((element) => element.text)
              : []
        )
        .join(" ");
      const reasoning = view.blocks.find(
        (block) => block.type === "actions" && block.block_id === "reasoning_selection"
      );
      const model = view.blocks.find(
        (block) => block.type === "actions" && block.block_id === "model_selection"
      );

      if (state === "disabled") {
        expect(texts).toContain("Your model `xai/grok-4.6` is no longer enabled");
        expect(texts).toContain("model needs replacement");
        expect(reasoning).toBeUndefined();
      } else {
        expect(texts).not.toContain("is no longer enabled");
        expect(texts).not.toContain("model needs replacement");
        expect(texts).toContain("Grok");
        expect(reasoning).toBeDefined();
        if (state === "enabled") {
          expect(model).toEqual(
            expect.objectContaining({
              elements: [
                expect.objectContaining({
                  initial_option: expect.objectContaining({ value: preferences.model }),
                }),
              ],
            })
          );
          expect(texts).not.toContain("Model preferences are temporarily unavailable");
        } else {
          expect(model).toBeUndefined();
          expect(texts).toContain("Model preferences are temporarily unavailable");
          expect(texts).toContain("Your model `xai/grok-4.6` has not been changed");
        }
      }
    }
  );
});

describe("publishAppHome provider connection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(publishView).mockResolvedValue({ ok: true });
  });

  const noop = { id: "noop", apiKey: true, subscription: false };
  const claudeSubscription = { id: "anthropic", apiKey: false, subscription: true };

  async function render(
    preferredModel: string | null,
    providerConnections: unknown[],
    harness?: HarnessId
  ) {
    const fetch = vi.fn(async () =>
      Response.json({
        enabledModels: ["anthropic/claude-haiku-4-5", TEST_MODELS.default, TEST_MODELS.reasoning],
        providerConnections,
      })
    );
    const env = {
      SLACK_BOT_TOKEN: "xoxb-test",
      SERVICE_AUTH_SECRET: "test-secret",
      CONTROL_PLANE: { fetch },
      DEFAULT_MODEL: "anthropic/claude-haiku-4-5",
      SLACK_KV: {
        get: vi.fn(async () =>
          preferredModel || harness
            ? { userId: "U123", model: preferredModel ?? undefined, harness, updatedAt: 1 }
            : null
        ),
      },
    } as unknown as Env;
    await publishAppHome(env, "U123");
    const view = vi.mocked(publishView).mock.calls[0][2] as AppHomeView;
    const texts = view.blocks
      .flatMap((block) =>
        block.type === "section"
          ? [block.text.text]
          : block.type === "context"
            ? block.elements.map((element) => element.text)
            : []
      )
      .join(" ");
    const modelBlock = view.blocks.find(
      (block) => block.type === "actions" && block.block_id === "model_selection"
    );
    const select = modelBlock?.type === "actions" ? modelBlock.elements[0] : undefined;
    const options =
      select && "options" in select ? select.options.map((option) => option.value) : undefined;
    return { texts, options };
  }

  it("offers only enabled models from connected providers", async () => {
    const { texts, options } = await render(TEST_MODELS.default, [noop]);
    expect(options).toEqual([TEST_MODELS.default, TEST_MODELS.reasoning]);
    expect(texts).not.toContain("not connected");
  });

  it("explains a preferred model whose provider is not connected", async () => {
    const { texts, options } = await render("anthropic/claude-haiku-4-5", [noop]);
    expect(options).toEqual([TEST_MODELS.default, TEST_MODELS.reasoning]);
    expect(texts).toContain(
      "Your model `anthropic/claude-haiku-4-5` needs Anthropic, which is not connected"
    );
  });

  it("shows the fallback a launch uses for a default whose provider is not connected", async () => {
    const { texts } = await render(null, [noop]);
    expect(texts).toContain(
      "Your default model `anthropic/claude-haiku-4-5` needs Anthropic, which is not connected; requests use `noop/default`."
    );
    expect(texts).not.toContain("new requests are refused");
    expect(texts).not.toContain("model needs replacement");
  });

  it("lists Anthropic for a Claude subscription only on a harness that can use it", async () => {
    const openCode = await render("anthropic/claude-haiku-4-5", [noop, claudeSubscription]);
    expect(openCode.options).toEqual([TEST_MODELS.default, TEST_MODELS.reasoning]);
    expect(openCode.texts).toContain(
      "Your model `anthropic/claude-haiku-4-5` needs Anthropic connected by API key, because OpenCode cannot use the Anthropic subscription"
    );

    vi.mocked(publishView).mockClear();
    const claude = await render("anthropic/claude-haiku-4-5", [noop, claudeSubscription], "claude");
    expect(claude.options).toContain("anthropic/claude-haiku-4-5");
    expect(claude.texts).not.toContain("needs Anthropic");
  });

  it("asks for an admin to connect a provider when none is connected", async () => {
    const { texts, options } = await render(TEST_MODELS.default, []);
    expect(options).toBeUndefined();
    expect(texts).toContain("Ask an admin to connect a provider under Settings › Model Providers");
  });
});
