import { describe, expect, it } from "vitest";
import { apiKeyFieldsSchema, getModelProvider } from "./model-providers";

const noop = getModelProvider("noop")!;
const replace = apiKeyFieldsSchema(noop, "replace");
const merge = apiKeyFieldsSchema(noop, "merge");

describe("apiKeyFieldsSchema", () => {
  it("requires the secret on replace and accepts every field type", () => {
    expect(replace.safeParse({}).success).toBe(false);
    expect(replace.safeParse({ NOOP_API_KEY: "k" }).success).toBe(true);
    expect(
      replace.safeParse({
        NOOP_API_KEY: "k",
        project: "p",
        region: "test",
        labels: { team: "a" },
      }).success
    ).toBe(true);
  });

  it("makes every field optional on merge", () => {
    expect(merge.safeParse({}).success).toBe(true);
    expect(merge.safeParse({ project: "p" }).success).toBe(true);
    expect(merge.safeParse({ project: "" }).success).toBe(true); // clears the field
  });

  it("rejects unknown fields and empty strings", () => {
    expect(replace.safeParse({ NOOP_API_KEY: "k", extra: "x" }).success).toBe(false);
    expect(replace.safeParse({ NOOP_API_KEY: "" }).success).toBe(false);
  });

  it("allows custom select values only when allowCustom is set", () => {
    expect(replace.safeParse({ NOOP_API_KEY: "k", region: "elsewhere" }).success).toBe(true);
    const strict = apiKeyFieldsSchema(
      {
        id: "noop",
        displayName: "x",
        modelIdPrefixes: ["noop"],
        apiKey: {
          fields: [{ name: "r", label: "R", type: "select", options: ["a"] }],
        },
      },
      "replace"
    );
    expect(strict.safeParse({ r: "a" }).success).toBe(true);
    expect(strict.safeParse({ r: "b" }).success).toBe(false);
  });

  it("validates key/value lists: key pattern, value length, entry count", () => {
    const labels = (value: Record<string, string>) =>
      replace.safeParse({ NOOP_API_KEY: "k", labels: value }).success;
    expect(labels({ "a-b_1": "ok" })).toBe(true);
    expect(labels({ Upper: "x" })).toBe(false);
    expect(labels({ "1abc": "x" })).toBe(false);
    expect(labels({ a: "x".repeat(64) })).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, "v"]));
    expect(labels(many)).toBe(false);
    expect(labels(Object.fromEntries(Object.entries(many).slice(0, 64)))).toBe(true);
  });

  it("accepts empty strings only on optional non-secret fields", () => {
    expect(merge.safeParse({ project: "", region: "", labels: "" }).success).toBe(true);
    expect(replace.safeParse({ NOOP_API_KEY: "k", project: "" }).success).toBe(true);
    expect(merge.safeParse({ NOOP_API_KEY: "" }).success).toBe(false);
    const required = apiKeyFieldsSchema(
      {
        id: "noop",
        displayName: "x",
        modelIdPrefixes: ["noop"],
        apiKey: { fields: [{ name: "p", label: "P", type: "text" }] },
      },
      "merge"
    );
    expect(required.safeParse({ p: "" }).success).toBe(false);
  });
});
