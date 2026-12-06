import { describe, expect, it } from "vitest";
import {
  MODEL_PROVIDERS,
  getModelProvider,
  getProviderForModelId,
  apiKeyConsoleUrl,
  formatSecretFingerprint,
  modelProviderConnectionStatusSchema,
  type ModelProviderDefinition,
  type ModelProviderId,
} from "./model-providers";
import {
  MODEL_CATALOG,
  MODEL_OPTIONS,
  DEFAULT_MODEL,
  DEFAULT_ENABLED_MODELS,
  TEST_MODELS,
  VALID_MODELS,
  getModelOptions,
  getModelProviderId,
  getReasoningConfig,
  isNoopProviderEnabled,
  isValidModel,
} from "./models";
import { harnessSupportsModel } from "./harnesses";
import { SUBSCRIPTION_PROVIDER_IDS } from "./types/provider-accounts";

describe("model providers", () => {
  it("has unique ids and covers subscription providers", () => {
    const ids = MODEL_PROVIDERS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of SUBSCRIPTION_PROVIDER_IDS) {
      expect(getModelProvider(id)?.subscription).toBeDefined();
    }
  });

  it("marks noop hidden with an API key field", () => {
    const noop = getModelProvider("noop");
    expect(noop?.hidden).toBe(true);
    expect(noop?.apiKey?.fields[0]).toMatchObject({ envVar: "NOOP_API_KEY", type: "secret" });
  });

  it("matches provider by the full prefix segment", () => {
    expect(getProviderForModelId("opencode-go/glm-5.3")?.id).toBe("opencode-go");
    expect(getProviderForModelId("opencode/anything")?.id).toBe("opencode");
    expect(getProviderForModelId("bare-model")).toBeUndefined();
    expect(getProviderForModelId("unknown/x")).toBeUndefined();
  });

  it("maps every catalog model to a provider", () => {
    for (const id of VALID_MODELS) {
      expect(getModelProviderId(id)).toBe(getProviderForModelId(id)?.id);
    }
    expect(getModelProviderId("anthropic/claude-haiku-4-5")).toBe(
      "anthropic" satisfies ModelProviderId
    );
  });
});

describe("noop test models", () => {
  it("are valid but not default, enabled by default, or in MODEL_OPTIONS", () => {
    for (const id of Object.values(TEST_MODELS)) {
      expect(isValidModel(id)).toBe(true);
      expect(DEFAULT_ENABLED_MODELS).not.toContain(id);
      expect(MODEL_OPTIONS.flatMap((g) => g.models.map((m) => m.id))).not.toContain(id);
    }
    expect(DEFAULT_MODEL.startsWith("noop/")).toBe(false);
    expect(MODEL_CATALOG.find((g) => g.category === "Test")?.enabledByDefault).toBe(false);
  });

  it("are listed when hidden groups are included", () => {
    const test = getModelOptions({ includeHidden: true }).find((g) => g.category === "Test");
    expect(test?.models.map((m) => m.id)).toEqual(Object.values(TEST_MODELS));
    expect(test?.models.every((m) => m.provider === "noop")).toBe(true);
  });

  it("has reasoning efforts on reasoning and codex models", () => {
    expect(getReasoningConfig(TEST_MODELS.reasoning)?.efforts).toEqual(["low", "high"]);
    expect(getReasoningConfig(TEST_MODELS.default)).toBeUndefined();
  });

  it("run on every harness", () => {
    for (const harness of ["opencode", "claude", "codex"] as const) {
      expect(harnessSupportsModel(harness, TEST_MODELS.codex)).toBe(true);
    }
    expect(harnessSupportsModel("claude", TEST_MODELS.default)).toBe(true);
    expect(harnessSupportsModel("opencode", TEST_MODELS.default)).toBe(true);
  });
});

describe("isNoopProviderEnabled", () => {
  it("is gated by ENABLE_NOOP_PROVIDER or a test environment", () => {
    expect(isNoopProviderEnabled()).toBe(false);
    expect(isNoopProviderEnabled({})).toBe(false);
    expect(isNoopProviderEnabled({ ENABLE_NOOP_PROVIDER: "false", NODE_ENV: "production" })).toBe(
      false
    );
    expect(isNoopProviderEnabled({ ENABLE_NOOP_PROVIDER: "true" })).toBe(true);
    expect(isNoopProviderEnabled({ NODE_ENV: "test" })).toBe(true);
  });
});

describe("provider platform links", () => {
  it("uses https URLs, and none for the noop provider", () => {
    for (const provider of MODEL_PROVIDERS as readonly ModelProviderDefinition[]) {
      for (const url of [provider.subscription?.manageUrl, provider.apiKey?.consoleUrl]) {
        if (url) expect(new URL(url).protocol).toBe("https:");
      }
    }
    expect(getModelProvider("noop")?.apiKey?.consoleUrl).toBeUndefined();
    expect(getModelProvider("openai")?.subscription?.manageUrl).toBeDefined();
    expect(getModelProvider("deepseek")?.apiKey?.consoleUrl).toBeDefined();
  });
});

describe("secret identity", () => {
  it("marks only the Vertex service account JSON as a structured secret", () => {
    const identities = MODEL_PROVIDERS.flatMap((provider) =>
      (provider.apiKey?.fields ?? []).flatMap((field) =>
        field.type === "secret" && field.identity ? [`${provider.id}.${field.name}`] : []
      )
    );
    expect(identities).toEqual(["google-vertex.serviceAccountJson"]);
  });

  it("keeps keyId through the status schema", () => {
    const parsed = modelProviderConnectionStatusSchema.parse({
      id: "google-vertex",
      subscription: null,
      apiKey: {
        configured: true,
        keys: [
          {
            id: "k1",
            displayName: "svc@proj",
            isDefault: true,
            fields: { serviceAccountJson: { kind: "secret", set: true, keyId: "abc123" } },
          },
        ],
      },
    });
    expect(parsed.apiKey?.keys?.[0].fields.serviceAccountJson).toEqual({
      kind: "secret",
      set: true,
      keyId: "abc123",
    });
  });

  it("formats a key id first, then a hint, then the last 4 characters", () => {
    expect(
      formatSecretFingerprint({ kind: "secret", set: true, keyId: "abc123", last4: "x" })
    ).toBe("key abc123");
    expect(formatSecretFingerprint({ kind: "secret", set: true, hint: "sk-a...zzzz" })).toBe(
      "sk-a...zzzz"
    );
    expect(formatSecretFingerprint({ kind: "secret", set: true, last4: "1234" })).toBe("••••1234");
    expect(
      formatSecretFingerprint({ kind: "secret", set: false, keyId: "abc123" })
    ).toBeUndefined();
  });
});

describe("apiKeyConsoleUrl", () => {
  const vertex = getModelProvider("google-vertex")!;
  const base = vertex.apiKey!.consoleUrl!;

  it("scopes the link to the project a secret reports, URL-encoded", () => {
    expect(
      apiKeyConsoleUrl(vertex, {
        serviceAccountJson: { kind: "secret", set: true, projectId: "my-proj-123" },
      })
    ).toBe(`${base}?project=my-proj-123`);
    expect(
      apiKeyConsoleUrl(vertex, {
        serviceAccountJson: { kind: "secret", set: true, projectId: "a b&c" },
      })
    ).toBe(`${base}?project=a%20b%26c`);
  });

  it("is the plain link without a project, and unchanged for other providers", () => {
    expect(apiKeyConsoleUrl(vertex, { serviceAccountJson: { kind: "secret", set: true } })).toBe(
      base
    );
    const anthropic = getModelProvider("anthropic")!;
    expect(
      apiKeyConsoleUrl(anthropic, {
        ANTHROPIC_API_KEY: { kind: "secret", set: true, last4: "wxyz" },
      })
    ).toBe(anthropic.apiKey!.consoleUrl);
    expect(apiKeyConsoleUrl(getModelProvider("noop")!, {})).toBeUndefined();
  });
});
