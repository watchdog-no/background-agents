import { describe, expect, it } from "vitest";
import { keylessAccountName, subscriptionLabel, subscriptionNoun } from "./credential-copy";

describe("keyless credential copy", () => {
  it("names each keyless connection from its catalog kind", () => {
    expect(keylessAccountName("google-vertex")).toBe("Application Default Credentials");
    expect(keylessAccountName("amazon-bedrock")).toBe("AWS default credentials");
    expect(subscriptionLabel("amazon-bedrock")).toBe("AWS default credentials");
    expect(subscriptionNoun("amazon-bedrock")).toBe("AWS default credentials");
    expect(subscriptionNoun("google-vertex")).toBe("Application Default Credentials");
  });

  it("keeps the subscription noun for OAuth providers", () => {
    expect(subscriptionNoun("openai")).toBe("subscription");
    expect(subscriptionNoun("anthropic")).toBe("subscription");
  });
});
