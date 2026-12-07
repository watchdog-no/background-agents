import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { TEST_MODELS } from "@open-inspect/shared/models";
import { MAX_CLASSIFICATION_PROMPT_CHARS } from "@open-inspect/shared/classification";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { IntegrationSettingsStore } from "../../src/db/integration-settings";
import { createProviderApiKey, deleteProviderApiKey } from "../../src/db/provider-api-keys";
import { cleanD1Tables, cleanD1TablesWithoutProviders } from "./cleanup";
import { connectProviderApiKey } from "./connected-providers";
import { serviceFetch, serviceFetchWithBindings } from "./helpers";

const BASE = "https://test.local";
const SUBSCRIPTION_ID = "6".repeat(32);

function putSettings(integration: string, settings: Record<string, unknown>) {
  return serviceFetch(`${BASE}/integration-settings/${integration}`, {
    method: "PUT",
    body: JSON.stringify({ settings }),
  });
}

function classify(
  integration: "slack" | "linear",
  body: unknown,
  service: "slack-bot" | "linear-bot" | "github-bot" | "web" = `${integration}-bot`
) {
  return serviceFetch(`${BASE}/integrations/${integration}/classify`, {
    service,
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function getSettings(integration: string) {
  const response = await serviceFetch(`${BASE}/integration-settings/${integration}`);
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

describe("classify routes", () => {
  beforeEach(cleanD1Tables);

  it("classifies a Slack prompt with the noop provider", async () => {
    expect(
      (await putSettings("slack", { defaults: { classificationModel: TEST_MODELS.default } }))
        .status
    ).toBe(200);

    const hit = await classify("slack", { prompt: "Fix it. noop-classify:acme/api" });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("cache-control")).toContain("no-store");
    expect(await hit.json()).toEqual({
      output: {
        targetId: "acme/api",
        confidence: "high",
        reasoning: expect.any(String),
        alternatives: [],
      },
      provider: "noop",
      model: TEST_MODELS.default,
    });

    const miss = await classify("slack", { prompt: "Fix it." });
    expect(await miss.json()).toMatchObject({
      output: { targetId: null, confidence: "low", alternatives: [] },
    });
  });

  it("classifies a Linear prompt with the Linear tool", async () => {
    await putSettings("linear", { defaults: { classificationModel: TEST_MODELS.default } });
    const response = await classify("linear", { prompt: "noop-classify:acme/web" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      output: { repoId: "acme/web", confidence: "high" },
      provider: "noop",
    });
  });

  it("admits only the integration's own bot", async () => {
    await putSettings("slack", { defaults: { classificationModel: TEST_MODELS.default } });
    for (const service of ["linear-bot", "github-bot", "web"] as const) {
      expect((await classify("slack", { prompt: "p" }, service)).status).toBe(403);
    }
    expect((await classify("linear", { prompt: "p" }, "slack-bot")).status).toBe(403);
  });

  it("refuses a prompt over the cap with invalid_request", async () => {
    const response = await classify("slack", {
      prompt: "x".repeat(MAX_CLASSIFICATION_PROMPT_CHARS + 1),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid_request" });
  });

  it("refuses malformed bodies with invalid_request", async () => {
    for (const body of ["not json", { prompt: "" }, { prompt: "p", model: "anthropic/x" }, {}]) {
      const response = await classify("slack", body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid_request" });
    }
  });

  it("reports an unset classification model as not configured", async () => {
    const response = await classify("linear", { prompt: "p" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("No classification model"),
      code: "classification_not_configured",
    });
  });

  it("reports a stored model whose provider is no longer connected", async () => {
    await cleanD1TablesWithoutProviders();
    await new IntegrationSettingsStore(env.DB).setGlobal("slack", {
      defaults: { classificationModel: TEST_MODELS.default },
    });
    const response = await classify("slack", { prompt: "p" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "provider_not_connected",
      provider: "noop",
    });
  });

  it("refuses a pinned API key that was deleted, without falling back", async () => {
    const pinned = await createProviderApiKey(
      env.DB,
      env,
      "anthropic",
      { ANTHROPIC_API_KEY: "sk-ant-pinned" },
      { userId: null }
    );
    await createProviderApiKey(
      env.DB,
      env,
      "anthropic",
      { ANTHROPIC_API_KEY: "sk-ant-other" },
      { userId: null }
    );
    expect(
      (
        await putSettings("linear", {
          defaults: {
            classificationModel: "anthropic/claude-haiku-5-5",
            providerSelections: { anthropic: { mode: "api_key", accountId: pinned } },
          },
        })
      ).status
    ).toBe(200);
    await deleteProviderApiKey(env.DB, env, "anthropic", pinned);

    const response = await classify("linear", { prompt: "p" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "provider_selection_unavailable",
      provider: "anthropic",
    });
  });

  it("reports a pin to the provider's last, deleted key as the pin on both surfaces", async () => {
    const pinned = await createProviderApiKey(
      env.DB,
      env,
      "anthropic",
      { ANTHROPIC_API_KEY: "sk-ant-pinned" },
      { userId: null }
    );
    await putSettings("linear", {
      defaults: {
        classificationModel: "anthropic/claude-haiku-5-5",
        providerSelections: { anthropic: { mode: "api_key", accountId: pinned } },
      },
    });
    await deleteProviderApiKey(env.DB, env, "anthropic", pinned);

    const response = await classify("linear", { prompt: "p" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "provider_selection_unavailable",
      provider: "anthropic",
    });
    expect((await getSettings("linear")).status).toMatchObject({
      configured: false,
      issues: [{ code: "provider_selection_unavailable", provider: "anthropic" }],
    });
  });
});

describe("classificationModel in integration settings", () => {
  beforeEach(cleanD1Tables);

  it.each(["slack", "linear"] as const)(
    "requires it on every %s global save",
    async (integration) => {
      for (const settings of [{}, { defaults: {} }, { defaults: { model: TEST_MODELS.default } }]) {
        const response = await putSettings(integration, settings);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: expect.stringContaining("classification model"),
          code: "classification_model_required",
        });
      }
    }
  );

  it("does not require it for other integrations", async () => {
    expect((await putSettings("github", { defaults: {} })).status).toBe(200);
  });

  it("refuses unsupported models and providers connected only by subscription", async () => {
    const unsupported = await putSettings("slack", {
      defaults: { classificationModel: "deepseek/deepseek-flash" },
    });
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({ code: "classification_model_unsupported" });

    await new ModelProviderAccountStore(env.DB).create({
      id: SUBSCRIPTION_ID,
      provider: "anthropic",
      displayName: "Claude",
      now: 10,
    });
    const subscriptionOnly = await putSettings("linear", {
      defaults: { classificationModel: "anthropic/claude-haiku-5-5" },
    });
    expect(subscriptionOnly.status).toBe(400);
    expect(await subscriptionOnly.json()).toEqual({
      error: expect.stringContaining("subscriptions can't be used for classification"),
      code: "provider_not_connected",
    });
  });

  it("refuses it at repo level", async () => {
    for (const integration of ["slack", "linear"]) {
      const response = await serviceFetch(
        `${BASE}/integration-settings/${integration}/repos/acme/api`,
        {
          method: "PUT",
          body: JSON.stringify({ settings: { classificationModel: TEST_MODELS.default } }),
        }
      );
      expect(response.status).toBe(400);
    }
  });

  it("keeps an unchanged model saveable after its provider is disconnected", async () => {
    await cleanD1TablesWithoutProviders();
    await new IntegrationSettingsStore(env.DB).setGlobal("slack", {
      defaults: { classificationModel: TEST_MODELS.default },
    });
    const changed = await putSettings("slack", {
      defaults: { classificationModel: TEST_MODELS.reasoning },
    });
    expect(changed.status).toBe(400);
    expect(await changed.json()).toMatchObject({ code: "provider_not_connected" });
    expect(
      (
        await putSettings("slack", {
          defaults: { classificationModel: TEST_MODELS.default, mentionsPolicy: "strip" },
        })
      ).status
    ).toBe(200);
  });

  it("keeps a stored model that became unsupported through a reset, refusing it only when new", async () => {
    // Stored directly: e.g. a noop model saved before ENABLE_NOOP_PROVIDER was turned off.
    await env.DB.prepare(
      "INSERT INTO integration_settings (integration_id, settings, created_at, updated_at) VALUES (?, ?, 1, 1)"
    )
      .bind(
        "slack",
        JSON.stringify({
          defaults: { classificationModel: "deepseek/deepseek-flash", mentionsPolicy: "strip" },
        })
      )
      .run();
    const reset = await putSettings("slack", {
      defaults: { classificationModel: "deepseek/deepseek-flash" },
    });
    expect(reset.status).toBe(200);
    expect((await getSettings("slack")).status).toMatchObject({
      configured: false,
      issues: [{ code: "classification_model_unsupported" }],
    });
    const fresh = await putSettings("linear", {
      defaults: { classificationModel: "deepseek/deepseek-flash" },
    });
    expect(fresh.status).toBe(400);
    expect(await fresh.json()).toMatchObject({ code: "classification_model_unsupported" });
  });

  it("keeps it through a Slack reset that keeps the routing rules", async () => {
    const routingRules = [{ keyword: "api", target: "acme/api" }];
    await putSettings("slack", {
      defaults: { classificationModel: TEST_MODELS.default, routingRules, mentionsPolicy: "strip" },
    });
    const reset = await putSettings("slack", {
      defaults: { classificationModel: TEST_MODELS.default, routingRules },
    });
    expect(reset.status).toBe(200);
    expect((await getSettings("slack")).settings).toEqual({
      defaults: { classificationModel: TEST_MODELS.default, routingRules },
    });
  });

  it("reports the configuration status on GET for Slack and Linear only", async () => {
    expect(await getSettings("slack")).toEqual({
      integrationId: "slack",
      settings: null,
      status: {
        configured: false,
        botDeployed: false,
        issues: [
          {
            code: "classification_not_configured",
            message: expect.stringContaining("No classification model"),
          },
        ],
      },
    });

    await putSettings("linear", { defaults: { classificationModel: TEST_MODELS.default } });
    expect((await getSettings("linear")).status).toEqual({
      configured: true,
      botDeployed: false,
      issues: [],
    });

    // A row stored before the setting existed still reads, and reports not configured.
    await new IntegrationSettingsStore(env.DB).setGlobal("linear", {
      defaults: { model: TEST_MODELS.default },
    });
    expect(await getSettings("linear")).toMatchObject({
      settings: { defaults: { model: TEST_MODELS.default } },
      status: { configured: false },
    });

    expect(await getSettings("github")).not.toHaveProperty("status");
  });

  it("reports botDeployed from the bot's service binding, not its service secret", async () => {
    // The deploy always sets the per-bot service secrets (as this test env does), but binds
    // SLACK_BOT / LINEAR_BOT only for an enabled bot.
    expect(env.SERVICE_AUTH_SECRET_SLACK_BOT).toBeTruthy();
    expect((await getSettings("slack")).status).toMatchObject({ botDeployed: false });

    const bot = { fetch: async () => new Response(null, { status: 204 }) } as unknown as Fetcher;
    for (const [integration, binding] of [
      ["slack", "SLACK_BOT"],
      ["linear", "LINEAR_BOT"],
    ] as const) {
      const response = await serviceFetchWithBindings(
        { [binding]: bot },
        `${BASE}/integration-settings/${integration}`
      );
      expect(((await response.json()) as { status: unknown }).status).toMatchObject({
        configured: false,
        botDeployed: true,
      });
    }
  });

  it("reports a deleted pinned API key, as the classify route refuses it", async () => {
    const pinned = await createProviderApiKey(
      env.DB,
      env,
      "anthropic",
      { ANTHROPIC_API_KEY: "sk-ant-pinned" },
      { userId: null }
    );
    await createProviderApiKey(
      env.DB,
      env,
      "anthropic",
      { ANTHROPIC_API_KEY: "sk-ant-other" },
      { userId: null }
    );
    await putSettings("slack", {
      defaults: {
        classificationModel: "anthropic/claude-haiku-5-5",
        providerSelections: { anthropic: { mode: "api_key", accountId: pinned } },
      },
    });
    expect((await getSettings("slack")).status).toMatchObject({ configured: true, issues: [] });

    await deleteProviderApiKey(env.DB, env, "anthropic", pinned);
    expect((await getSettings("slack")).status).toMatchObject({
      configured: false,
      issues: [{ code: "provider_selection_unavailable", provider: "anthropic" }],
    });
  });

  it("keeps the classifier's API-key pin when the session harness cannot run its provider", async () => {
    const pinned = await createProviderApiKey(
      env.DB,
      env,
      "anthropic",
      { ANTHROPIC_API_KEY: "sk-ant-pinned" },
      { userId: null }
    );
    await createProviderApiKey(
      env.DB,
      env,
      "anthropic",
      { ANTHROPIC_API_KEY: "sk-ant-other" },
      { userId: null }
    );
    await connectProviderApiKey("openai", { OPENAI_API_KEY: "sk-openai" });
    const defaults = (harness: "codex" | "claude") => ({
      harness,
      model: harness === "codex" ? "openai/gpt-6-sol" : "anthropic/claude-sonnet-5-5",
      classificationModel: "anthropic/claude-haiku-5-5",
      providerSelections: { anthropic: { mode: "api_key", accountId: pinned } },
    });
    // Codex runs only OpenAI, yet the Anthropic pin is saved: classification uses it.
    expect((await putSettings("slack", { defaults: defaults("codex") })).status).toBe(200);
    // A harness change revalidates the pins and keeps it, in both directions.
    expect((await putSettings("slack", { defaults: defaults("claude") })).status).toBe(200);
    expect((await putSettings("slack", { defaults: defaults("codex") })).status).toBe(200);
    expect((await getSettings("slack")).settings).toMatchObject({ defaults: defaults("codex") });
    expect((await getSettings("slack")).status).toMatchObject({ configured: true });

    // Classification reads that pin: deleting the key refuses classification.
    await deleteProviderApiKey(env.DB, env, "anthropic", pinned);
    expect((await getSettings("slack")).status).toMatchObject({
      issues: [{ code: "provider_selection_unavailable", provider: "anthropic" }],
    });
  });

  it("keeps saving a stored model after it is retired", async () => {
    await connectProviderApiKey("anthropic", { ANTHROPIC_API_KEY: "sk-ant-key" });
    const retired = "anthropic/claude-sonnet-4-5";
    await new IntegrationSettingsStore(env.DB).setGlobal("linear", {
      defaults: { classificationModel: retired },
    });
    expect((await getSettings("linear")).status).toMatchObject({ configured: true });
    const saved = await putSettings("linear", {
      defaults: { classificationModel: retired, unboundChannels: "reject" },
    });
    expect(saved.status).toBe(200);
    expect((await getSettings("linear")).settings).toMatchObject({
      defaults: { classificationModel: retired },
    });
  });

  it("lets the bot read its own settings and status", async () => {
    const response = await serviceFetch(`${BASE}/integration-settings/slack`, {
      service: "slack-bot",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("status.configured", false);
  });
});

describe("Amazon Bedrock classification model", () => {
  beforeEach(cleanD1Tables);

  const MODEL = "amazon-bedrock/global.amazon.nova-2-lite-v1:0";
  const KEY = "ABSKQmVkcm9ja0FQSUtleS1zZWNyZXQ=";

  it("refuses a Bedrock model while the provider is not connected", async () => {
    const response = await putSettings("slack", { defaults: { classificationModel: MODEL } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "provider_not_connected",
      error: expect.stringContaining("needs an API key for Amazon Bedrock"),
    });
  });

  it("refuses keyless AWS default credentials alone", async () => {
    await new ModelProviderAccountStore(env.DB).create({
      id: SUBSCRIPTION_ID,
      provider: "amazon-bedrock",
      displayName: "AWS default",
      now: 10,
    });
    const response = await putSettings("linear", { defaults: { classificationModel: MODEL } });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("keyless access can't be used for classification"),
      code: "provider_not_connected",
    });
  });

  it("saves and reads back a model id containing ':' once a key is connected", async () => {
    await connectProviderApiKey("amazon-bedrock", { apiKey: KEY, region: "eu-west-1" });
    for (const integration of ["slack", "linear"] as const) {
      expect(
        (await putSettings(integration, { defaults: { classificationModel: MODEL } })).status
      ).toBe(200);
      const settings = (await getSettings(integration)) as {
        settings: { defaults: { classificationModel: string } };
      };
      expect(settings.settings.defaults.classificationModel).toBe(MODEL);
    }
  });

  it("refuses an unknown Bedrock model id", async () => {
    await connectProviderApiKey("amazon-bedrock", { apiKey: KEY, region: "us-east-1" });
    const response = await putSettings("slack", {
      defaults: { classificationModel: "amazon-bedrock/amazon.nova-pro-v9:0" },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "classification_model_unsupported" });
  });

  it("reports a stored Bedrock model whose key was removed as not connected on classify", async () => {
    await connectProviderApiKey("amazon-bedrock", { apiKey: KEY, region: "us-east-1" });
    await putSettings("slack", { defaults: { classificationModel: MODEL } });
    await cleanD1TablesWithoutProviders();
    await new IntegrationSettingsStore(env.DB).setGlobal("slack", {
      defaults: { classificationModel: MODEL },
    });
    const response = await classify("slack", { prompt: "p" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "provider_not_connected",
      provider: "amazon-bedrock",
    });
  });
});
