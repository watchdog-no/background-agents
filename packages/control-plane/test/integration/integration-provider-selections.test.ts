import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { TEST_MODELS } from "@open-inspect/shared/models";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { ProviderDefaultStore } from "../../src/db/provider-account-defaults";
import { SessionIndexStore } from "../../src/db/session-index";
import { cleanD1Tables } from "./cleanup";
import { connectProviderApiKey } from "./connected-providers";
import { enrollSlackActor, serviceFetch, withClassificationModel } from "./helpers";

const BASE = "https://test.local";
const SLACK_ACTOR = "slack:U0PROVIDERS";
const SUBSCRIPTION_ID = "5".repeat(32);

async function putSlackSettings(defaults: Record<string, unknown>): Promise<Response> {
  return serviceFetch(`${BASE}/integration-settings/slack`, {
    method: "PUT",
    body: JSON.stringify({ settings: withClassificationModel({ defaults }) }),
  });
}

async function createSlackSession(body: Record<string, unknown>): Promise<Response> {
  return serviceFetch(`${BASE}/sessions`, {
    service: "slack-bot",
    actor: SLACK_ACTOR,
    method: "POST",
    body: JSON.stringify({ title: "Slack session", ...body }),
  });
}

describe("provider connection enforcement and integration provider selections", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await enrollSlackActor(SLACK_ACTOR);
  });

  it("refuses an unconnected model on session create and integration save", async () => {
    const session = await createSlackSession({ model: "anthropic/claude-sonnet-5-5" });
    expect(session.status).toBe(400);
    expect(await session.json()).toEqual({
      error: expect.stringContaining("Settings › Model Providers"),
      code: "provider_not_connected",
      provider: "anthropic",
    });

    const save = await putSlackSettings({ model: "anthropic/claude-sonnet-5-5" });
    expect(save.status).toBe(400);
    expect(await save.json()).toMatchObject({ code: "provider_not_connected" });

    expect((await putSlackSettings({ model: TEST_MODELS.default })).status).toBe(200);
    expect((await createSlackSession({ model: TEST_MODELS.default })).status).toBe(201);
  });

  it("runs an integration pinned to the API key on it, though the default is a subscription", async () => {
    await new ModelProviderAccountStore(env.DB).create({
      id: SUBSCRIPTION_ID,
      provider: "anthropic",
      displayName: "Claude",
      now: 10,
    });
    await connectProviderApiKey("anthropic", { ANTHROPIC_API_KEY: "sk-ant-integration-key" });
    await new ProviderDefaultStore(env.DB).set("anthropic", SUBSCRIPTION_ID, null, 20);

    const saved = await putSlackSettings({
      harness: "claude",
      model: TEST_MODELS.default,
      providerSelections: { anthropic: { mode: "api_key" } },
    });
    expect(saved.status).toBe(200);

    const created = await createSlackSession({ harness: "claude", model: TEST_MODELS.default });
    expect(created.status).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const auth = await new SessionIndexStore(env.DB).getProviderAuth(sessionId);
    // The API-key pin names no key, so it writes no row: a missing row is the default API key,
    // never the subscription default.
    expect(auth.find((entry) => entry.provider === "anthropic")).toBeUndefined();

    // Without the pin the subscription default applies.
    expect((await putSlackSettings({ harness: "claude", model: TEST_MODELS.default })).status).toBe(
      200
    );
    const unpinned = await createSlackSession({ harness: "claude", model: TEST_MODELS.default });
    const unpinnedId = ((await unpinned.json()) as { sessionId: string }).sessionId;
    expect(
      (await new SessionIndexStore(env.DB).getProviderAuth(unpinnedId)).find(
        (entry) => entry.provider === "anthropic"
      )
    ).toMatchObject({ authMode: "provider_account", providerAccountId: SUBSCRIPTION_ID });
  });

  it("refuses a removed pin for the session model's provider instead of falling back", async () => {
    await new ModelProviderAccountStore(env.DB).create({
      id: SUBSCRIPTION_ID,
      provider: "anthropic",
      displayName: "Claude",
      now: 10,
    });
    expect(
      (
        await putSlackSettings({
          harness: "claude",
          model: "anthropic/claude-sonnet-5-5",
          providerSelections: {
            anthropic: { mode: "provider_account", accountId: SUBSCRIPTION_ID },
          },
        })
      ).status
    ).toBe(200);
    await env.DB.prepare("DELETE FROM model_provider_accounts WHERE id = ?")
      .bind(SUBSCRIPTION_ID)
      .run();
    // Anthropic stays connected by API key, so only the pin can refuse the session.
    await connectProviderApiKey("anthropic", { ANTHROPIC_API_KEY: "sk-ant-integration-key" });

    const created = await createSlackSession({
      harness: "claude",
      model: "anthropic/claude-sonnet-5-5",
    });
    expect(created.status).toBe(404);
    expect(await created.json()).toMatchObject({ code: "provider_selection_unavailable" });

    // A session on another provider's model is not blocked by the stale Anthropic pin.
    expect(
      (await createSlackSession({ harness: "claude", model: TEST_MODELS.default })).status
    ).toBe(201);
  });

  it("counts a subscription as connected only for harnesses that can use it", async () => {
    await new ModelProviderAccountStore(env.DB).create({
      id: SUBSCRIPTION_ID,
      provider: "anthropic",
      displayName: "Claude",
      now: 10,
    });
    // OpenCode reaches Anthropic only through an API key.
    const opencode = await createSlackSession({ model: "anthropic/claude-sonnet-5-5" });
    expect(opencode.status).toBe(400);
    expect(await opencode.json()).toMatchObject({
      code: "provider_not_connected",
      provider: "anthropic",
      error: expect.stringContaining("API key"),
    });
    expect(
      (await createSlackSession({ harness: "claude", model: "anthropic/claude-sonnet-5-5" })).status
    ).toBe(201);
  });

  it("rejects a pin the integration's harness cannot use, and unknown accounts", async () => {
    await new ModelProviderAccountStore(env.DB).create({
      id: SUBSCRIPTION_ID,
      provider: "anthropic",
      displayName: "Claude",
      now: 10,
    });
    const wrongHarness = await putSlackSettings({
      model: TEST_MODELS.default,
      providerSelections: { anthropic: { mode: "provider_account", accountId: SUBSCRIPTION_ID } },
    });
    expect(wrongHarness.status).toBe(400);
    expect(((await wrongHarness.json()) as { error: string }).error).toContain("OpenCode harness");

    const unknown = await putSlackSettings({
      harness: "claude",
      model: TEST_MODELS.default,
      providerSelections: { anthropic: { mode: "provider_account", accountId: "6".repeat(32) } },
    });
    expect(unknown.status).toBe(400);
  });
});
