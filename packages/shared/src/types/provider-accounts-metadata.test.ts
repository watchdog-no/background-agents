import { describe, expect, it } from "vitest";
import {
  buildProviderAccountMetadata,
  parseProviderAccountMetadata,
  PROVIDER_ACCOUNT_METADATA_MAX_LENGTH,
} from "./provider-accounts";

describe("provider account metadata helpers", () => {
  it("trims, caps, and drops empty or non-string values", () => {
    const metadata = buildProviderAccountMetadata({
      email: "  ada@example.com\n",
      plan: "p".repeat(PROVIDER_ACCOUNT_METADATA_MAX_LENGTH + 50),
      organizationName: "   ",
      displayName: 42,
    });
    expect(metadata?.email).toBe("ada@example.com");
    expect(metadata?.plan).toHaveLength(PROVIDER_ACCOUNT_METADATA_MAX_LENGTH);
    expect(metadata).not.toHaveProperty("organizationName");
    expect(metadata).not.toHaveProperty("displayName");
  });

  it("returns undefined when nothing usable remains", () => {
    expect(buildProviderAccountMetadata({ email: "", plan: undefined })).toBeUndefined();
  });

  it("parses stored JSON and rejects malformed or unknown-key payloads", () => {
    expect(parseProviderAccountMetadata('{"email":"a@b.co"}')).toEqual({ email: "a@b.co" });
    expect(parseProviderAccountMetadata('{"email":"a@b.co","token":"x"}')).toBeUndefined();
    expect(parseProviderAccountMetadata("not json")).toBeUndefined();
    expect(parseProviderAccountMetadata("{}")).toBeUndefined();
    expect(parseProviderAccountMetadata(null)).toBeUndefined();
  });
});
