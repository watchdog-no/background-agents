import { describe, expect, it } from "vitest";
import {
  PROVIDER_MIN_RUNTIME_GENERATION,
  SANDBOX_RUNTIME_GENERATION,
} from "../sandbox/runtime-manifest";
import { MIN_COMPATIBLE_RUNTIME_VERSION, minCompatibleRuntimeVersionFor } from "./model";

describe("per-provider minimum runtime generation", () => {
  it("is defined once, with the Vertex and Bedrock floors", () => {
    expect(PROVIDER_MIN_RUNTIME_GENERATION).toEqual({ "google-vertex": 82, "amazon-bedrock": 83 });
    for (const generation of Object.values(PROVIDER_MIN_RUNTIME_GENERATION)) {
      expect(generation).toBeLessThanOrEqual(SANDBOX_RUNTIME_GENERATION);
    }
  });

  it("raises the floor only for sessions on that model provider", () => {
    expect(minCompatibleRuntimeVersionFor("opencode", "google-vertex")).toBe(82);
    expect(minCompatibleRuntimeVersionFor("opencode", "amazon-bedrock")).toBe(83);
    expect(minCompatibleRuntimeVersionFor("opencode", "anthropic")).toBe(
      minCompatibleRuntimeVersionFor("opencode")
    );
    expect(minCompatibleRuntimeVersionFor("opencode")).toBeLessThan(82);
    expect(minCompatibleRuntimeVersionFor("opencode")).toBeGreaterThanOrEqual(
      MIN_COMPATIBLE_RUNTIME_VERSION
    );
  });
});
