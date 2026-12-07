import { describe, expect, it } from "vitest";
import {
  apiKeyCredentialName,
  apiKeyFieldsSchema,
  credentialFieldsSchema,
  getModelProvider,
  getProviderForModelId,
  withIndefiniteArticle,
} from "./model-providers";
import {
  extractProviderAndModel,
  getModelProviderId,
  getSubscriptionProviderForModel,
  isValidModel,
  normalizeModelId,
  VALID_MODELS,
  DEFAULT_ENABLED_MODELS,
} from "./models";
import {
  checkHarnessCompatibility,
  checkModelProviderConnected,
  getHarnessesForProvider,
  getHarnessesForProviderAuth,
  harnessSupportsProviderAuth,
  isProviderConnectedForHarness,
} from "./harnesses";
import {
  checkClassificationModel,
  filterClassificationModelOptions,
  isClassificationProvider,
  pinnedApiKeyUnavailableIssue,
} from "./classification";
import { getModelOptions } from "./models";
import {
  connectModelProviderAccountRequestSchema,
  isKeylessSubscriptionProvider,
  keylessSubscriptionFields,
  modelProviderAccountConnectionMethod,
  modelProviderSelectionsSchema,
  reconnectModelProviderAccountRequestSchema,
} from "./types/provider-accounts";
import type { ProviderConnection } from "./model-providers";

const SERVICE_ACCOUNT: ProviderConnection = {
  id: "google-vertex",
  apiKey: true,
  subscription: false,
};
const KEYLESS: ProviderConnection = { id: "google-vertex", apiKey: false, subscription: true };
// Derived from the catalog so these tests survive model churn: any Vertex model with an @ version
// suffix, and any one without it.
const ALL_VERTEX = VALID_MODELS.filter((id) => id.startsWith("google-vertex/"));
const CLAUDE = ALL_VERTEX.find((id) => id.includes("@"))!;
const GEMINI = ALL_VERTEX.find((id) => !id.includes("@"))!;

describe("google-vertex catalog entry", () => {
  const vertex = getModelProvider("google-vertex")!;

  it("is a service account (apiKey) and a keyless subscription", () => {
    expect(vertex.apiKey?.credentialName).toBe("service account");
    expect(vertex.apiKey?.fields.map((field) => field.name)).toEqual([
      "serviceAccountJson",
      "project",
      "location",
      "labels",
    ]);
    expect(vertex.apiKey?.fields[0]).toMatchObject({ type: "secret", multiline: true });
    expect(vertex.subscription?.kind).toBe("application_default_credentials");
    expect(keylessSubscriptionFields("google-vertex").map((field) => field.name)).toEqual([
      "project",
      "location",
      "labels",
    ]);
    expect(keylessSubscriptionFields("google-vertex").some((f) => f.type === "secret")).toBe(false);
    expect(modelProviderAccountConnectionMethod("google-vertex")).toBe("configure");
    expect(isKeylessSubscriptionProvider("google-vertex")).toBe(true);
    expect(isKeylessSubscriptionProvider("openai")).toBe(false);
  });

  it("names the env vars the sandbox reads", () => {
    expect(vertex.apiKey?.fields.map((field) => field.envVar)).toEqual([
      "GOOGLE_VERTEX_CREDENTIALS_JSON",
      "GOOGLE_VERTEX_PROJECT",
      "GOOGLE_VERTEX_LOCATION",
      "GOOGLE_VERTEX_LABELS_JSON",
    ]);
  });
});

describe("apiKeyCredentialName", () => {
  it("defaults to API key and honours the catalog name", () => {
    expect(apiKeyCredentialName("anthropic")).toBe("API key");
    expect(apiKeyCredentialName("unknown-provider")).toBe("API key");
    expect(apiKeyCredentialName("google-vertex")).toBe("service account");
    expect(withIndefiniteArticle("API key")).toBe("an API key");
    expect(withIndefiniteArticle("service account")).toBe("a service account");
  });
});

describe("vertex field validation", () => {
  const replace = apiKeyFieldsSchema(getModelProvider("google-vertex")!, "replace");
  const base = { serviceAccountJson: "{}", project: "my-project" };

  it("requires the secret and project; location and labels are optional", () => {
    expect(replace.safeParse(base).success).toBe(true);
    expect(replace.safeParse({ project: "p" }).success).toBe(false);
    expect(replace.safeParse({ serviceAccountJson: "{}" }).success).toBe(false);
  });

  it("accepts a custom location and rejects an empty required value", () => {
    expect(replace.safeParse({ ...base, location: "europe-west9" }).success).toBe(true);
    expect(replace.safeParse({ ...base, project: "" }).success).toBe(false);
  });

  it("enforces GCP label key and value rules and the partner-model cap", () => {
    expect(replace.safeParse({ ...base, labels: { team: "a-b_1", empty: "" } }).success).toBe(true);
    expect(replace.safeParse({ ...base, labels: { Team: "a" } }).success).toBe(false);
    expect(replace.safeParse({ ...base, labels: { team: "Upper" } }).success).toBe(false);
    expect(replace.safeParse({ ...base, labels: { team: "has space" } }).success).toBe(false);
    expect(replace.safeParse({ ...base, labels: { team: "x".repeat(64) } }).success).toBe(false);
    const labels = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, "v"]));
    expect(replace.safeParse({ ...base, labels: labels(32) }).success).toBe(true);
    expect(replace.safeParse({ ...base, labels: labels(33) }).success).toBe(false);
  });
});

describe("keyless connect schemas", () => {
  it("connects with the non-secret fields only", () => {
    const body = {
      provider: "google-vertex",
      displayName: "Prod ADC",
      fields: { project: "p", location: "global", labels: { team: "a" } },
    };
    expect(connectModelProviderAccountRequestSchema.safeParse(body).success).toBe(true);
    expect(
      connectModelProviderAccountRequestSchema.safeParse({
        ...body,
        fields: { project: "p", serviceAccountJson: "{}" },
      }).success
    ).toBe(false);
    expect(
      connectModelProviderAccountRequestSchema.safeParse({ ...body, fields: {} }).success
    ).toBe(false);
  });

  it("reconnect replaces the configuration", () => {
    expect(
      reconnectModelProviderAccountRequestSchema.safeParse({
        provider: "google-vertex",
        fields: { project: "p2" },
      }).success
    ).toBe(true);
  });

  it("accepts a provider selection for google-vertex", () => {
    expect(
      modelProviderSelectionsSchema.safeParse({ "google-vertex": { mode: "api_key" } }).success
    ).toBe(true);
  });

  it("uses the credential fields schema directly", () => {
    const schema = credentialFieldsSchema(keylessSubscriptionFields("google-vertex"), "merge");
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ unknown: "x" }).success).toBe(false);
  });
});

describe("vertex models", () => {
  const vertexModels = VALID_MODELS.filter((id) => id.startsWith("google-vertex/"));

  it("ships Vertex ids, all disabled by default", () => {
    expect(vertexModels.length).toBeGreaterThan(0);
    expect(DEFAULT_ENABLED_MODELS.some((id) => id.startsWith("google-vertex/"))).toBe(false);
  });

  it("ships only models Vertex accepts request labels for", () => {
    // Google models and the Anthropic and Mistral partner models; nothing else takes labels.
    for (const id of vertexModels) {
      expect(id).toMatch(/^google-vertex\/(claude-|mistral-|codestral-|gemini-)/);
    }
  });

  it("resolves ids containing @ through the id helpers", () => {
    expect(isValidModel(CLAUDE)).toBe(true);
    expect(normalizeModelId(CLAUDE)).toBe(CLAUDE);
    expect(getModelProviderId(CLAUDE)).toBe("google-vertex");
    expect(getProviderForModelId(CLAUDE)?.id).toBe("google-vertex");
    expect(extractProviderAndModel(CLAUDE)).toEqual({
      provider: "google-vertex",
      model: CLAUDE.slice("google-vertex/".length),
    });
    expect(getSubscriptionProviderForModel(CLAUDE)).toBe("google-vertex");
  });
});

describe("vertex harness rules", () => {
  it("runs only on OpenCode, with a service account or keyless access", () => {
    expect(getHarnessesForProvider("google-vertex")).toEqual(["opencode"]);
    expect(getHarnessesForProviderAuth("google-vertex", "api_key")).toEqual(["opencode"]);
    expect(getHarnessesForProviderAuth("google-vertex", "provider_account")).toEqual(["opencode"]);
    expect(harnessSupportsProviderAuth("claude", "google-vertex", "provider_account")).toBe(false);
    expect(checkHarnessCompatibility("claude", CLAUDE)?.code).toBe("model");
    expect(checkHarnessCompatibility("codex", GEMINI)?.code).toBe("model");
    expect(
      checkHarnessCompatibility("opencode", CLAUDE, { "google-vertex": "provider_account" })
    ).toBeNull();
  });

  it("counts a service account or keyless configuration as connected for OpenCode", () => {
    expect(isProviderConnectedForHarness("opencode", "google-vertex", [SERVICE_ACCOUNT])).toBe(
      true
    );
    expect(isProviderConnectedForHarness("opencode", "google-vertex", [KEYLESS])).toBe(true);
    expect(isProviderConnectedForHarness("claude", "google-vertex", [KEYLESS])).toBe(false);
    expect(checkModelProviderConnected("opencode", GEMINI, [])?.message).toContain(
      "Google Vertex AI, which is not connected"
    );
  });
});

describe("vertex classification", () => {
  it("supports Vertex models with a service account only", () => {
    expect(isClassificationProvider("google-vertex")).toBe(true);
    expect(checkClassificationModel(GEMINI, [SERVICE_ACCOUNT])).toBeNull();
    expect(checkClassificationModel(CLAUDE, [SERVICE_ACCOUNT])).toBeNull();
    const keylessOnly = checkClassificationModel(GEMINI, [KEYLESS]);
    expect(keylessOnly?.code).toBe("provider_not_connected");
    expect(keylessOnly?.message).toContain("needs a service account for Google Vertex AI");
    expect(keylessOnly?.message).toContain("keyless access can't be used for classification");
    expect(keylessOnly?.message).toContain("Add a service account for Google Vertex AI");
    expect(keylessOnly?.message).not.toContain("API key for Google");
  });

  it("uses the credential noun when nothing is connected and in pin messages", () => {
    expect(checkClassificationModel(GEMINI, [])?.message).toContain(
      "needs a service account for Google Vertex AI, and none is connected"
    );
    expect(pinnedApiKeyUnavailableIssue("google-vertex").message).toContain(
      "Google Vertex AI service account this integration is pinned to"
    );
    expect(pinnedApiKeyUnavailableIssue("anthropic").message).toContain(
      "Anthropic API key this integration is pinned to"
    );
  });

  it("keeps API-key wording for other providers", () => {
    const anthropic = VALID_MODELS.find((id) => id.startsWith("anthropic/"))!;
    expect(checkClassificationModel(anthropic, [])?.message).toContain(
      "needs an API key for Anthropic, and none is connected"
    );
  });

  it("offers Vertex models in the picker only with a service account", () => {
    const options = getModelOptions();
    const names = (connections: ProviderConnection[]) =>
      filterClassificationModelOptions(options, connections).map((c) => c.category);
    expect(names([SERVICE_ACCOUNT])).toContain("Google Vertex AI");
    expect(names([KEYLESS])).not.toContain("Google Vertex AI");
  });
});

describe("eager and lazy subscription providers", () => {
  it("splits the subscription providers with google-vertex lazy", async () => {
    const {
      EAGER_SUBSCRIPTION_PROVIDER_IDS,
      LAZY_SUBSCRIPTION_PROVIDER_IDS,
      SUBSCRIPTION_PROVIDER_IDS,
    } = await import("./types/provider-accounts");
    expect([...LAZY_SUBSCRIPTION_PROVIDER_IDS]).toEqual(["google-vertex", "amazon-bedrock"]);
    expect([...EAGER_SUBSCRIPTION_PROVIDER_IDS].sort()).toEqual(["anthropic", "openai", "xai"]);
    expect([...EAGER_SUBSCRIPTION_PROVIDER_IDS, ...LAZY_SUBSCRIPTION_PROVIDER_IDS].sort()).toEqual(
      [...SUBSCRIPTION_PROVIDER_IDS].sort()
    );
  });
});
