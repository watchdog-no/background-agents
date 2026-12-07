import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BEDROCK_REGION_PATTERN,
  apiKeyConsoleUrl,
  apiKeyCredentialName,
  apiKeyFieldsSchema,
  bedrockConsoleUrl,
  bedrockInferenceModelId,
  getModelProvider,
  getProviderForModelId,
  type ProviderConnection,
} from "./model-providers";
import {
  DEFAULT_ENABLED_MODELS,
  MODEL_CATALOG,
  VALID_MODELS,
  extractProviderAndModel,
  getModelProviderId,
  getSubscriptionProviderForModel,
  isValidModel,
  isValidReasoningEffort,
  normalizeModelId,
} from "./models";
import {
  checkHarnessCompatibility,
  getHarnessesForProvider,
  getHarnessesForProviderAuth,
  harnessSupportsProviderAuth,
  isProviderConnectedForHarness,
} from "./harnesses";
import { checkClassificationModel, isClassificationProvider } from "./classification";
import {
  EAGER_SUBSCRIPTION_PROVIDER_IDS,
  LAZY_SUBSCRIPTION_PROVIDER_IDS,
  connectModelProviderAccountRequestSchema,
  isKeylessSubscriptionProvider,
  keylessSubscriptionFields,
  modelProviderAccountConnectionMethod,
  modelProviderSelectionsSchema,
  reconnectModelProviderAccountRequestSchema,
} from "./types/provider-accounts";

const API_KEY: ProviderConnection = { id: "amazon-bedrock", apiKey: true, subscription: false };
const KEYLESS: ProviderConnection = { id: "amazon-bedrock", apiKey: false, subscription: true };
const ERGO = "amazon-bedrock/global.amazon.ergo-1.0";
const NOVA_LITE = "amazon-bedrock/global.amazon.nova-2-lite-v1:0";
const NOVA_PRO = "amazon-bedrock/amazon.nova-pro-v1:0";
const NOVA_MICRO = "amazon-bedrock/amazon.nova-micro-v1:0";

describe("amazon-bedrock catalog entry", () => {
  const bedrock = getModelProvider("amazon-bedrock")!;

  it("has an API key with a key and a region, and a keyless region-only kind", () => {
    expect(bedrock.displayName).toBe("Amazon Bedrock");
    expect(apiKeyCredentialName("amazon-bedrock")).toBe("API key");
    expect(bedrock.apiKey?.fields.map((f) => [f.name, f.type, f.envVar])).toEqual([
      ["apiKey", "secret", "AWS_BEARER_TOKEN_BEDROCK"],
      ["region", "select", "AWS_BEDROCK_REGION"],
    ]);
    expect(bedrock.subscription?.kind).toBe("aws_default_credentials");
    expect(keylessSubscriptionFields("amazon-bedrock").map((f) => f.name)).toEqual(["region"]);
    expect(modelProviderAccountConnectionMethod("amazon-bedrock")).toBe("configure");
    expect(isKeylessSubscriptionProvider("amazon-bedrock")).toBe(true);
  });

  it("never names a generic AWS_* variable", () => {
    const names = [
      ...(bedrock.apiKey?.fields ?? []),
      ...(bedrock.subscription?.fields ?? []),
    ].flatMap((f) => (f.envVar ? [f.envVar] : []));
    expect(names.sort()).toEqual(
      ["AWS_BEARER_TOKEN_BEDROCK", "AWS_BEDROCK_REGION", "AWS_BEDROCK_REGION"].sort()
    );
  });

  it("is lazy", () => {
    expect([...LAZY_SUBSCRIPTION_PROVIDER_IDS]).toContain("amazon-bedrock");
    expect([...EAGER_SUBSCRIPTION_PROVIDER_IDS]).not.toContain("amazon-bedrock");
  });
});

describe("bedrock field validation", () => {
  const replace = apiKeyFieldsSchema(getModelProvider("amazon-bedrock")!, "replace");

  it("requires the key and a region from the list", () => {
    expect(replace.safeParse({ apiKey: "ABSKabc", region: "eu-west-1" }).success).toBe(true);
    expect(replace.safeParse({ apiKey: "ABSKabc", region: "us-gov-west-1" }).success).toBe(true);
    expect(replace.safeParse({ apiKey: "ABSKabc" }).success).toBe(false);
    expect(replace.safeParse({ apiKey: "ABSKabc", region: "" }).success).toBe(false);
    expect(replace.safeParse({ apiKey: "ABSKabc", region: "mars-north-1" }).success).toBe(false);
    expect(replace.safeParse({ region: "us-east-1" }).success).toBe(false);
    expect(replace.safeParse({ apiKey: "ABSKabc", other: "x" }).success).toBe(false);
  });

  it("matches the region pattern", () => {
    for (const ok of ["us-east-1", "eu-central-1", "ap-southeast-2", "us-gov-west-1"]) {
      expect(BEDROCK_REGION_PATTERN.test(ok)).toBe(true);
    }
    for (const bad of ["", "us-east", "US-EAST-1", "us-east-1.evil.com", "a/b-1", "us-east-1\n"]) {
      expect(BEDROCK_REGION_PATTERN.test(bad)).toBe(false);
    }
  });
});

describe("bedrock connect schemas", () => {
  it("accepts region-only keyless connect and reconnect", () => {
    expect(
      connectModelProviderAccountRequestSchema.safeParse({
        provider: "amazon-bedrock",
        displayName: "Prod",
        fields: { region: "us-west-2" },
      }).success
    ).toBe(true);
    expect(
      connectModelProviderAccountRequestSchema.safeParse({
        provider: "amazon-bedrock",
        displayName: "Prod",
        fields: { region: "us-west-2", apiKey: "x" },
      }).success
    ).toBe(false);
    expect(
      reconnectModelProviderAccountRequestSchema.safeParse({
        provider: "amazon-bedrock",
        fields: { region: "eu-west-1" },
      }).success
    ).toBe(true);
    expect(
      reconnectModelProviderAccountRequestSchema.safeParse({
        provider: "amazon-bedrock",
        fields: {},
      }).success
    ).toBe(false);
    expect(
      connectModelProviderAccountRequestSchema.safeParse({
        provider: "amazon-bedrock",
        displayName: "Prod",
        fields: { region: "mars-north-1" },
      }).success
    ).toBe(false);
    expect(
      modelProviderSelectionsSchema.safeParse({ "amazon-bedrock": { mode: "api_key" } }).success
    ).toBe(true);
  });
});

describe("bedrock models", () => {
  const models = VALID_MODELS.filter((id) => id.startsWith("amazon-bedrock/"));

  it("ships the four Amazon models, disabled by default", () => {
    expect(models).toEqual([ERGO, NOVA_LITE, NOVA_PRO, NOVA_MICRO]);
    expect(DEFAULT_ENABLED_MODELS.some((id) => id.startsWith("amazon-bedrock/"))).toBe(false);
  });

  it("lists the efforts per model: Ergo never none, Nova Pro and Micro none at all", () => {
    const byId = Object.fromEntries(
      MODEL_CATALOG.flatMap((g) => g.models).map((m) => [m.id, m])
    ) as Record<string, { reasoning?: { efforts: readonly string[]; default: string } }>;
    expect(byId[ERGO].reasoning?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(byId[NOVA_LITE].reasoning?.efforts).toEqual(["none", "low", "medium", "high"]);
    expect(byId[NOVA_PRO].reasoning).toBeUndefined();
    expect(byId[NOVA_MICRO].reasoning).toBeUndefined();
    expect(isValidReasoningEffort(ERGO, "none")).toBe(false);
    expect(isValidReasoningEffort(NOVA_LITE, "none")).toBe(true);
  });

  it("resolves ids containing ':' and '.' through every id helper", () => {
    for (const id of models) {
      expect(isValidModel(id)).toBe(true);
      expect(normalizeModelId(id)).toBe(id);
      expect(getModelProviderId(id)).toBe("amazon-bedrock");
      expect(getProviderForModelId(id)?.id).toBe("amazon-bedrock");
      expect(getSubscriptionProviderForModel(id)).toBe("amazon-bedrock");
    }
    expect(extractProviderAndModel(NOVA_LITE)).toEqual({
      provider: "amazon-bedrock",
      model: "global.amazon.nova-2-lite-v1:0",
    });
    expect(extractProviderAndModel(ERGO).model).toBe("global.amazon.ergo-1.0");
  });
});

describe("bedrock harness and classification rules", () => {
  it("runs only on OpenCode, with an API key or keyless access", () => {
    expect(getHarnessesForProvider("amazon-bedrock")).toEqual(["opencode"]);
    expect(getHarnessesForProviderAuth("amazon-bedrock", "provider_account")).toEqual(["opencode"]);
    expect(harnessSupportsProviderAuth("claude", "amazon-bedrock", "api_key")).toBe(false);
    expect(checkHarnessCompatibility("claude", NOVA_PRO)?.code).toBe("model");
    expect(isProviderConnectedForHarness("opencode", "amazon-bedrock", [KEYLESS])).toBe(true);
    expect(isProviderConnectedForHarness("opencode", "amazon-bedrock", [API_KEY])).toBe(true);
  });

  it("classifies with an API key only", () => {
    expect(isClassificationProvider("amazon-bedrock")).toBe(true);
    expect(checkClassificationModel(NOVA_LITE, [API_KEY])).toBeNull();
    const keyless = checkClassificationModel(NOVA_LITE, [KEYLESS]);
    expect(keyless?.code).toBe("provider_not_connected");
    expect(keyless?.message).toContain("keyless access can't be used for classification");
    expect(keyless?.message).toContain("needs an API key for Amazon Bedrock");
  });
});

describe("bedrock console link", () => {
  it("opens the key's region and falls back for an invalid one", () => {
    expect(bedrockConsoleUrl({ kind: "value", value: "eu-west-1" })).toBe(
      "https://console.aws.amazon.com/bedrock/home?region=eu-west-1#/api-keys"
    );
    expect(bedrockConsoleUrl(undefined)).toContain("region=us-east-1#/api-keys");
    expect(bedrockConsoleUrl({ kind: "value", value: "x/../y" })).toContain("region=us-east-1#");
    expect(
      apiKeyConsoleUrl(getModelProvider("amazon-bedrock")!, {
        region: { kind: "value", value: "ap-northeast-1" },
      })
    ).toContain("region=ap-northeast-1#/api-keys");
  });
});

describe("bedrockInferenceModelId", () => {
  // Shared with the sandbox runtime's Python test: one table, two implementations.
  const fixture = JSON.parse(
    readFileSync(
      path.resolve(import.meta.dirname, "../test-fixtures/bedrock-inference-model-ids.json"),
      "utf8"
    )
  ) as {
    inputs: Record<string, string>;
    cases: Array<Record<string, string>>;
  };

  it("matches the shared region table for every model", () => {
    expect(fixture.cases.length).toBeGreaterThan(10);
    for (const entry of fixture.cases) {
      for (const [name, id] of Object.entries(fixture.inputs)) {
        expect(bedrockInferenceModelId(id, entry.region), `${name} in ${entry.region}`).toBe(
          entry[name]
        );
      }
    }
  });

  it("covers every region family and passthrough in the table", () => {
    const regions = fixture.cases.map((entry) => entry.region);
    for (const prefix of ["us-east", "eu-", "ap-", "us-gov-", "ca-central-1", "sa-east-1"]) {
      expect(regions.some((region) => region.startsWith(prefix))).toBe(true);
    }
  });

  it("applies the per-model rules AWS documents", () => {
    const pro = "amazon.nova-pro-v1:0";
    const micro = "amazon.nova-micro-v1:0";
    // In-region wins over a profile, including the default region.
    expect(bedrockInferenceModelId(pro, "us-east-1")).toBe(pro);
    expect(bedrockInferenceModelId(micro, "us-east-1")).toBe(micro);
    // London serves both directly and is no EU profile source.
    expect(bedrockInferenceModelId(pro, "eu-west-2")).toBe(pro);
    expect(bedrockInferenceModelId(micro, "eu-west-2")).toBe(micro);
    // Tokyo: Pro has an apac. profile, Micro has none at all.
    expect(bedrockInferenceModelId(pro, "ap-northeast-1")).toBe(`apac.${pro}`);
    expect(bedrockInferenceModelId(micro, "ap-northeast-1")).toBe(micro);
    // Neither in-region nor a source region: the base id, so AWS reports it.
    expect(bedrockInferenceModelId(pro, "sa-east-1")).toBe(pro);
    expect(bedrockInferenceModelId(pro, "us-gov-east-1")).toBe(pro);
  });

  it("leaves a profile id unchanged", () => {
    expect(bedrockInferenceModelId("eu.amazon.nova-pro-v1:0", "ap-northeast-1")).toBe(
      "eu.amazon.nova-pro-v1:0"
    );
  });
});
