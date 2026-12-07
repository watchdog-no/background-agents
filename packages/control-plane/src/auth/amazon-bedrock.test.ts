import { describe, expect, it } from "vitest";
import {
  BEDROCK_API_KEY_MAX_LENGTH,
  bedrockControlUrl,
  bedrockConverseUrl,
  bedrockRegion,
  checkBedrockApiKeyFields,
  checkBedrockConfigFields,
} from "./amazon-bedrock";

describe("checkBedrockApiKeyFields", () => {
  it.each(["ABSKQmVkcm9ja0FQSUtleS0=", "bedrock-api-key-YmVkcm9jay5hbWF6b25hd3MuY29t"])(
    "accepts the key %s",
    (apiKey) => {
      expect(checkBedrockApiKeyFields({ apiKey, region: "us-east-1" })).toBeNull();
    }
  );

  it("accepts any other whitespace-free key: the format is not documented", () => {
    for (const apiKey of ["sk-anything-123", "ABSK", "x"]) {
      expect(checkBedrockApiKeyFields({ apiKey })).toBeNull();
    }
  });

  it("requires plain printable ASCII", () => {
    for (const apiKey of ["ABSK\u200bkey", "ключ", "ABSK\u00e9", "ABSK\u0000x", "ABSK\u007fx"]) {
      expect(checkBedrockApiKeyFields({ apiKey })).toMatch(/plain ASCII|spaces/);
    }
    expect(checkBedrockApiKeyFields({ apiKey: "ABSK+/=_-.~" })).toBeNull();
  });

  it("rejects an empty, spaced, multi-line or over-long key", () => {
    expect(checkBedrockApiKeyFields({ apiKey: "" })).toMatch(/required/);
    expect(checkBedrockApiKeyFields({ apiKey: "ABSK abc" })).toMatch(/spaces/);
    expect(checkBedrockApiKeyFields({ apiKey: "ABSKabc\n" })).toMatch(/spaces/);
    expect(
      checkBedrockApiKeyFields({ apiKey: "a".repeat(BEDROCK_API_KEY_MAX_LENGTH + 1) })
    ).toMatch(/too long/);
    expect(checkBedrockApiKeyFields({ apiKey: "a".repeat(BEDROCK_API_KEY_MAX_LENGTH) })).toBeNull();
  });

  it("checks only the fields given, so a region-only PATCH passes", () => {
    expect(checkBedrockApiKeyFields({ region: "eu-west-1" })).toBeNull();
    expect(checkBedrockApiKeyFields({})).toBeNull();
  });

  it("rejects an unsafe region", () => {
    for (const region of ["evil.com/x", "us-east", "US-EAST-1", "us-east-1@evil.com", "a b-1"]) {
      expect(checkBedrockApiKeyFields({ apiKey: "ABSKabc", region })).toMatch(/Region/);
      expect(checkBedrockConfigFields({ region })).toMatch(/Region/);
    }
    expect(checkBedrockConfigFields({ region: "" })).toBeNull();
    expect(checkBedrockConfigFields({ region: { a: "b" } })).toMatch(/Region/);
  });
});

describe("endpoint construction", () => {
  it("defaults the region and rejects a stored non-region", () => {
    expect(bedrockRegion({})).toBe("us-east-1");
    expect(bedrockRegion({ region: "" })).toBe("us-east-1");
    expect(bedrockRegion({ region: "eu-central-1" })).toBe("eu-central-1");
    expect(bedrockRegion({ region: "evil.com/" })).toBeNull();
  });

  it("builds fixed hosts from a validated region only", () => {
    expect(bedrockControlUrl("us-west-2", "/foundation-models")).toBe(
      "https://bedrock.us-west-2.amazonaws.com/foundation-models"
    );
    expect(bedrockControlUrl("us-west-2.evil.com/", "/x")).toBeNull();
    expect(bedrockConverseUrl("us-east-1", "global.amazon.nova-2-lite-v1:0")).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/global.amazon.nova-2-lite-v1%3A0/converse"
    );
    expect(bedrockConverseUrl("us-east-1", "a/../b?x#")).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/a%2F..%2Fb%3Fx%23/converse"
    );
    expect(bedrockConverseUrl("eu-west-1", "amazon.nova-pro-v1:0")).toBe(
      "https://bedrock-runtime.eu-west-1.amazonaws.com/model/eu.amazon.nova-pro-v1%3A0/converse"
    );
    expect(bedrockConverseUrl("bad", "m")).toBeNull();
    expect(bedrockConverseUrl("us-east-1", "")).toBeNull();
  });
});
