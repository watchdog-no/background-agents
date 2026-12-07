import { beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_MODELS } from "@open-inspect/shared/models";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import {
  ClassificationUpstreamError,
  createClassificationClients,
  type ClassifierClient,
} from "./clients";
import { classifyForIntegration, type ClassifyDeps } from "./service";

const mocks = vi.hoisted(() => ({
  getGlobal: vi.fn(),
  getProviderConnections: vi.fn(),
  readProviderApiKey: vi.fn(),
}));

vi.mock("../db/integration-settings", () => ({
  IntegrationSettingsStore: class {
    getGlobal = mocks.getGlobal;
  },
}));
vi.mock("../model-providers/connection-status", () => ({
  getProviderConnections: mocks.getProviderConnections,
}));
vi.mock("../db/provider-api-keys", () => ({
  readProviderApiKey: mocks.readProviderApiKey,
}));

const PINNED_KEY = "b".repeat(32);
const SUBSCRIPTION = "c".repeat(32);
const ANTHROPIC_KEY: ProviderConnection = { id: "anthropic", apiKey: true, subscription: true };
const OUTPUT = { repoId: " acme/api ", confidence: "High", reasoning: "named", alternatives: [] };

function clientsReturning(output: unknown) {
  const anthropic = vi.fn<ClassifierClient>(async () => output);
  const openai = vi.fn<ClassifierClient>(async () => output);
  const noop = vi.fn<ClassifierClient>(async () => output);
  const googleVertex = vi.fn<ClassifierClient>(async () => output);
  const amazonBedrock = vi.fn<ClassifierClient>(async () => output);
  return {
    anthropic,
    openai,
    noop,
    "google-vertex": googleVertex,
    "amazon-bedrock": amazonBedrock,
  };
}

function deps(clients = clientsReturning(OUTPUT)): ClassifyDeps & {
  clients: ReturnType<typeof clientsReturning>;
} {
  return {
    db: {} as ClassifyDeps["db"],
    env: { PROVIDER_ACCOUNTS_ENCRYPTION_KEY: "k", ENABLE_NOOP_PROVIDER: "true" },
    clients,
  };
}

function settings(defaults: Record<string, unknown> | undefined) {
  mocks.getGlobal.mockResolvedValue(defaults === undefined ? null : { defaults });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderConnections.mockResolvedValue([ANTHROPIC_KEY]);
  mocks.readProviderApiKey.mockImplementation(async (_db, _env, provider, keyId) => ({
    id: keyId ?? "default-key",
    displayName: "API key",
    fields: { ANTHROPIC_API_KEY: `sk-${keyId ?? "default"}`, NOOP_API_KEY: "noop" },
    provider,
  }));
});

describe("classifyForIntegration", () => {
  it("classifies with the default API key and returns normalized output", async () => {
    settings({ classificationModel: "anthropic/claude-haiku-5-5" });
    const d = deps();
    const result = await classifyForIntegration(d, "linear", "prompt");
    expect(result).toEqual({
      ok: true,
      output: { repoId: "acme/api", confidence: "high", reasoning: "named", alternatives: [] },
      provider: "anthropic",
      model: "anthropic/claude-haiku-5-5",
    });
    expect(mocks.readProviderApiKey).toHaveBeenCalledWith(d.db, d.env, "anthropic", undefined);
    expect(d.clients.anthropic).toHaveBeenCalledWith({
      integration: "linear",
      model: "claude-haiku-5-5",
      credential: { fields: { ANTHROPIC_API_KEY: "sk-default", NOOP_API_KEY: "noop" } },
      prompt: "prompt",
      tool: expect.objectContaining({ name: "classify_repository" }),
    });
  });

  it("uses an API-key pin with an account", async () => {
    settings({
      classificationModel: "anthropic/claude-haiku-5-5",
      providerSelections: { anthropic: { mode: "api_key", accountId: PINNED_KEY } },
    });
    const d = deps();
    await classifyForIntegration(d, "linear", "prompt");
    expect(mocks.readProviderApiKey).toHaveBeenCalledWith(d.db, d.env, "anthropic", PINNED_KEY);
    expect(d.clients.anthropic.mock.calls[0][0].credential.fields.ANTHROPIC_API_KEY).toBe(
      `sk-${PINNED_KEY}`
    );
  });

  it("ignores a subscription pin and uses the default API key", async () => {
    settings({
      classificationModel: "anthropic/claude-haiku-5-5",
      providerSelections: { anthropic: { mode: "provider_account", accountId: SUBSCRIPTION } },
    });
    const d = deps();
    expect((await classifyForIntegration(d, "linear", "p")).ok).toBe(true);
    expect(mocks.readProviderApiKey).toHaveBeenCalledWith(d.db, d.env, "anthropic", undefined);
  });

  it("refuses a pinned key that is gone", async () => {
    settings({
      classificationModel: "anthropic/claude-haiku-5-5",
      providerSelections: { anthropic: { mode: "api_key", accountId: PINNED_KEY } },
    });
    mocks.readProviderApiKey.mockResolvedValue(null);
    expect(await classifyForIntegration(deps(), "linear", "p")).toMatchObject({
      ok: false,
      status: 409,
      code: "provider_selection_unavailable",
      provider: "anthropic",
    });
  });

  it("reports a pin to the provider's last, deleted key as the pin, not as a missing key", async () => {
    settings({
      classificationModel: "anthropic/claude-haiku-5-5",
      providerSelections: { anthropic: { mode: "api_key", accountId: PINNED_KEY } },
    });
    mocks.getProviderConnections.mockResolvedValue([]);
    const d = deps();
    expect(await classifyForIntegration(d, "linear", "p")).toMatchObject({
      ok: false,
      status: 409,
      code: "provider_selection_unavailable",
      provider: "anthropic",
    });
    expect(mocks.readProviderApiKey).not.toHaveBeenCalled();
    expect(d.clients.anthropic).not.toHaveBeenCalled();
  });

  it("refuses when no key can be read though one was listed", async () => {
    settings({ classificationModel: "anthropic/claude-haiku-5-5" });
    mocks.readProviderApiKey.mockResolvedValue(null);
    expect(await classifyForIntegration(deps(), "linear", "p")).toMatchObject({
      status: 409,
      code: "provider_not_connected",
    });
  });

  it.each([
    [undefined, "classification_not_configured"],
    [{}, "classification_not_configured"],
    [{ classificationModel: "deepseek/deepseek-flash" }, "classification_model_unsupported"],
    [{ classificationModel: "openai/gpt-6-sol" }, "provider_not_connected"],
  ])("reports configuration %j as %s with 409", async (defaults, code) => {
    settings(defaults);
    const d = deps();
    expect(await classifyForIntegration(d, "slack", "p")).toMatchObject({
      ok: false,
      status: 409,
      code,
    });
    expect(d.clients.anthropic).not.toHaveBeenCalled();
  });

  it("refuses a subscription-only provider", async () => {
    settings({ classificationModel: "anthropic/claude-haiku-5-5" });
    mocks.getProviderConnections.mockResolvedValue([
      { id: "anthropic", apiKey: false, subscription: true },
    ]);
    const result = await classifyForIntegration(deps(), "slack", "p");
    expect(result).toMatchObject({ status: 409, code: "provider_not_connected" });
    expect(!result.ok && result.error).toContain("subscriptions can't be used");
  });

  it("maps an upstream failure to 502", async () => {
    settings({ classificationModel: "anthropic/claude-haiku-5-5" });
    const clients = clientsReturning(OUTPUT);
    clients.anthropic.mockRejectedValue(
      new ClassificationUpstreamError("Anthropic returned HTTP 529", "http_status", 529)
    );
    expect(await classifyForIntegration(deps(clients), "linear", "p")).toMatchObject({
      ok: false,
      status: 502,
      code: "classification_failed",
      provider: "anthropic",
    });
  });

  it.each([401, 403])("maps a provider HTTP %i to a 409 provider_auth_failed", async (status) => {
    settings({ classificationModel: "anthropic/claude-haiku-5-5" });
    const clients = clientsReturning(OUTPUT);
    clients.anthropic.mockRejectedValue(
      new ClassificationUpstreamError(`Anthropic returned HTTP ${status}`, "http_status", status)
    );
    const result = await classifyForIntegration(deps(clients), "linear", "p");
    expect(result).toEqual({
      ok: false,
      status: 409,
      code: "provider_auth_failed",
      provider: "anthropic",
      error: `Anthropic rejected the API key (HTTP ${status}). Replace it under Settings › Model Providers, or choose another key in this integration's Authentication settings.`,
    });
  });

  it("maps a provider HTTP 404 (unknown or inaccessible model) to a 409 configuration error", async () => {
    settings({ classificationModel: "openai/gpt-6-sol" });
    mocks.getProviderConnections.mockResolvedValue([
      { id: "openai", apiKey: true, subscription: false },
    ]);
    mocks.readProviderApiKey.mockResolvedValue({
      id: "k",
      displayName: "API key",
      fields: { OPENAI_API_KEY: "sk-proj-wxyz" },
    });
    const clients = createClassificationClients({
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: "model_not_found: secret detail" } }), {
          status: 404,
        }),
    });
    const result = await classifyForIntegration({ ...deps(), clients }, "slack", "p");
    expect(result).toEqual({
      ok: false,
      status: 409,
      code: "classification_model_unavailable",
      provider: "openai",
      error:
        'OpenAI has no model "openai/gpt-6-sol" for this API key (HTTP 404). Choose another classification model in the integration\'s settings, or use a key with access to it.',
    });
    expect(JSON.stringify(result)).not.toContain("secret detail");
  });

  it("keeps the provider's 401 body out of the auth failure", async () => {
    settings({ classificationModel: "openai/gpt-6-sol" });
    mocks.getProviderConnections.mockResolvedValue([
      { id: "openai", apiKey: true, subscription: false },
    ]);
    mocks.readProviderApiKey.mockResolvedValue({
      id: "k",
      displayName: "API key",
      fields: { OPENAI_API_KEY: "sk-proj-revoked-wxyz" },
    });
    const clients = createClassificationClients({
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: "Incorrect API key: sk-****wxyz" } }), {
          status: 401,
        }),
    });
    const result = await classifyForIntegration({ ...deps(), clients }, "slack", "p");
    expect(result).toMatchObject({ status: 409, code: "provider_auth_failed" });
    expect(JSON.stringify(result)).not.toContain("wxyz");
  });

  it("maps malformed tool output to 502", async () => {
    settings({ classificationModel: "anthropic/claude-haiku-5-5" });
    expect(
      await classifyForIntegration(deps(clientsReturning({ repoId: 1 })), "linear", "p")
    ).toMatchObject({ status: 502, code: "classification_failed" });
  });

  it("maps storage failures to 503", async () => {
    mocks.getGlobal.mockRejectedValue(new Error("D1 down"));
    expect(await classifyForIntegration(deps(), "slack", "p")).toMatchObject({
      status: 503,
      code: "classification_unavailable",
    });
    settings({ classificationModel: "anthropic/claude-haiku-5-5" });
    mocks.readProviderApiKey.mockRejectedValue(new Error("decrypt failed"));
    expect(await classifyForIntegration(deps(), "slack", "p")).toMatchObject({
      status: 503,
      code: "classification_unavailable",
    });
  });

  it("refuses noop as unsupported when the noop provider is disabled", async () => {
    settings({ classificationModel: TEST_MODELS.default });
    mocks.getProviderConnections.mockResolvedValue([]);
    const d = { ...deps(), env: { PROVIDER_ACCOUNTS_ENCRYPTION_KEY: "k" } };
    expect(await classifyForIntegration(d, "slack", "p")).toMatchObject({
      status: 409,
      code: "classification_model_unsupported",
    });
  });

  it("runs the noop provider when it is connected", async () => {
    settings({ classificationModel: TEST_MODELS.default });
    mocks.getProviderConnections.mockResolvedValue([
      { id: "noop", apiKey: true, subscription: false },
    ]);
    const d = deps(
      clientsReturning({
        targetId: "acme/api",
        confidence: "high",
        reasoning: "r",
        alternatives: [],
      })
    );
    expect(await classifyForIntegration(d, "slack", "p")).toMatchObject({
      ok: true,
      provider: "noop",
      model: TEST_MODELS.default,
      output: { targetId: "acme/api" },
    });
    expect(d.clients.noop.mock.calls[0][0].model).toBe("default");
  });

  describe("google-vertex", () => {
    const SERVICE_ACCOUNT_FIELDS = {
      serviceAccountJson: '{"type":"service_account"}',
      project: "demo-project",
      location: "us-east5",
      labels: { team: "platform" },
    };

    function storeVertexKey(fields: Record<string, unknown> = SERVICE_ACCOUNT_FIELDS) {
      mocks.readProviderApiKey.mockResolvedValue({
        id: "vertex-key",
        displayName: "Service account",
        fields,
        provider: "google-vertex",
      });
    }

    it("hands the client every stored field, not just the first", async () => {
      settings({ classificationModel: "google-vertex/gemini-4-hydrogen" });
      mocks.getProviderConnections.mockResolvedValue([
        { id: "google-vertex", apiKey: true, subscription: false },
      ]);
      storeVertexKey();
      const d = deps();
      const result = await classifyForIntegration(d, "linear", "prompt");
      expect(result).toMatchObject({ ok: true, provider: "google-vertex" });
      expect(d.clients["google-vertex"]).toHaveBeenCalledWith({
        integration: "linear",
        model: "gemini-4-hydrogen",
        credential: { fields: SERVICE_ACCOUNT_FIELDS },
        prompt: "prompt",
        tool: expect.objectContaining({ name: "classify_repository" }),
      });
    });

    it("passes the Claude model id with its @ suffix", async () => {
      settings({ classificationModel: "google-vertex/claude-sonnet-5-5@default" });
      mocks.getProviderConnections.mockResolvedValue([
        { id: "google-vertex", apiKey: true, subscription: false },
      ]);
      storeVertexKey();
      const d = deps();
      await classifyForIntegration(d, "linear", "prompt");
      expect(d.clients["google-vertex"].mock.calls[0][0].model).toBe("claude-sonnet-5-5@default");
    });

    it("refuses keyless-only Vertex as not connected, in the credential's own words", async () => {
      settings({ classificationModel: "google-vertex/gemini-4-hydrogen" });
      mocks.getProviderConnections.mockResolvedValue([
        { id: "google-vertex", apiKey: false, subscription: true },
      ]);
      const d = deps();
      const result = await classifyForIntegration(d, "slack", "prompt");
      expect(result).toMatchObject({
        ok: false,
        status: 409,
        code: "provider_not_connected",
        provider: "google-vertex",
        error: expect.stringContaining("needs a service account for Google Vertex AI"),
      });
      expect(d.clients["google-vertex"]).not.toHaveBeenCalled();
    });

    it("treats a stored credential missing a required field as unreadable", async () => {
      settings({ classificationModel: "google-vertex/gemini-4-hydrogen" });
      mocks.getProviderConnections.mockResolvedValue([
        { id: "google-vertex", apiKey: true, subscription: false },
      ]);
      storeVertexKey({ serviceAccountJson: '{"type":"service_account"}' });
      expect(await classifyForIntegration(deps(), "slack", "p")).toMatchObject({
        status: 503,
        code: "classification_unavailable",
        error: "The stored Google Vertex AI service account is unreadable.",
      });
    });

    it("words provider rejection and a missing model for a service account", async () => {
      settings({ classificationModel: "google-vertex/gemini-4-hydrogen" });
      mocks.getProviderConnections.mockResolvedValue([
        { id: "google-vertex", apiKey: true, subscription: false },
      ]);
      storeVertexKey();
      const rejected = deps();
      rejected.clients["google-vertex"].mockRejectedValue(
        new ClassificationUpstreamError("x", "http_status", 401)
      );
      expect(await classifyForIntegration(rejected, "slack", "p")).toMatchObject({
        code: "provider_auth_failed",
        error: expect.stringContaining("Google Vertex AI rejected the service account (HTTP 401)"),
      });
      const missing = deps();
      missing.clients["google-vertex"].mockRejectedValue(
        new ClassificationUpstreamError("x", "http_status", 404)
      );
      expect(await classifyForIntegration(missing, "slack", "p")).toMatchObject({
        code: "classification_model_unavailable",
        error: expect.stringContaining("for this service account (HTTP 404)"),
      });
    });

    it("says a missing pinned key is a service account", async () => {
      settings({
        classificationModel: "google-vertex/gemini-4-hydrogen",
        providerSelections: { "google-vertex": { mode: "api_key", accountId: PINNED_KEY } },
      });
      mocks.getProviderConnections.mockResolvedValue([
        { id: "google-vertex", apiKey: true, subscription: false },
      ]);
      mocks.readProviderApiKey.mockResolvedValue(null);
      expect(await classifyForIntegration(deps(), "slack", "p")).toMatchObject({
        code: "provider_selection_unavailable",
        error: expect.stringContaining("Google Vertex AI service account this integration"),
      });
    });
  });
  describe("amazon-bedrock", () => {
    const MODEL = "amazon-bedrock/global.amazon.nova-2-lite-v1:0";
    const CONNECTED = [{ id: "amazon-bedrock", apiKey: true, subscription: false }];

    function storeBedrockKey(
      fields: Record<string, unknown> = { apiKey: "ABSKx", region: "eu-west-1" }
    ) {
      mocks.readProviderApiKey.mockResolvedValue({
        id: "bedrock-key",
        displayName: "API key",
        fields,
        provider: "amazon-bedrock",
      });
    }

    it("hands the client the stored fields and the model id with its ':'", async () => {
      settings({ classificationModel: MODEL });
      mocks.getProviderConnections.mockResolvedValue(CONNECTED);
      storeBedrockKey();
      const d = deps();
      const result = await classifyForIntegration(d, "linear", "prompt");
      expect(result).toMatchObject({ ok: true, provider: "amazon-bedrock" });
      expect(d.clients["amazon-bedrock"]).toHaveBeenCalledWith({
        integration: "linear",
        model: "global.amazon.nova-2-lite-v1:0",
        credential: { fields: { apiKey: "ABSKx", region: "eu-west-1" } },
        prompt: "prompt",
        tool: expect.objectContaining({ name: "classify_repository" }),
      });
    });

    it("rejects a stored key without a region, which the schema requires", async () => {
      settings({ classificationModel: MODEL });
      mocks.getProviderConnections.mockResolvedValue(CONNECTED);
      storeBedrockKey({ apiKey: "ABSKx" });
      expect(await classifyForIntegration(deps(), "linear", "p")).toMatchObject({
        ok: false,
        status: 503,
      });
    });

    it("never classifies with keyless-only Bedrock", async () => {
      settings({ classificationModel: MODEL });
      mocks.getProviderConnections.mockResolvedValue([
        { id: "amazon-bedrock", apiKey: false, subscription: true },
      ]);
      const d = deps();
      expect(await classifyForIntegration(d, "slack", "prompt")).toMatchObject({
        ok: false,
        status: 409,
        code: "provider_not_connected",
        provider: "amazon-bedrock",
        error: expect.stringContaining("keyless access can't be used for classification"),
      });
      expect(d.clients["amazon-bedrock"]).not.toHaveBeenCalled();
    });

    it("words provider rejection and a missing or invalid model", async () => {
      settings({ classificationModel: MODEL });
      mocks.getProviderConnections.mockResolvedValue(CONNECTED);
      storeBedrockKey();
      const rejected = deps();
      rejected.clients["amazon-bedrock"].mockRejectedValue(
        new ClassificationUpstreamError("x", "http_status", 403)
      );
      expect(await classifyForIntegration(rejected, "slack", "p")).toMatchObject({
        code: "provider_auth_failed",
        error: expect.stringContaining("Amazon Bedrock rejected the API key (HTTP 403)"),
      });
      for (const error of [
        new ClassificationUpstreamError("x", "http_status", 404),
        new ClassificationUpstreamError("x", "model_unavailable", 400),
        new ClassificationUpstreamError("x", "model_unavailable", 403),
      ]) {
        const missing = deps();
        missing.clients["amazon-bedrock"].mockRejectedValue(error);
        expect(await classifyForIntegration(missing, "slack", "p")).toMatchObject({
          code: "classification_model_unavailable",
        });
      }
      const throttled = deps();
      throttled.clients["amazon-bedrock"].mockRejectedValue(
        new ClassificationUpstreamError("x", "http_status", 429)
      );
      expect(await classifyForIntegration(throttled, "slack", "p")).toMatchObject({
        code: "classification_failed",
      });
    });
  });
});
