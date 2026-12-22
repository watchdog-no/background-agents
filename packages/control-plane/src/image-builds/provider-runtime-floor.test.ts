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
    // Codex's own floor is below both provider floors.
    expect(minCompatibleRuntimeVersionFor("codex", "google-vertex")).toBe(82);
    expect(minCompatibleRuntimeVersionFor("codex", "amazon-bedrock")).toBe(83);
    expect(minCompatibleRuntimeVersionFor("codex", "openai")).toBe(
      minCompatibleRuntimeVersionFor("codex")
    );
    expect(minCompatibleRuntimeVersionFor("codex")).toBeLessThan(82);
    expect(minCompatibleRuntimeVersionFor("codex")).toBeGreaterThanOrEqual(
      MIN_COMPATIBLE_RUNTIME_VERSION
    );
  });

  it("keeps a harness floor that is above the provider's", () => {
    expect(minCompatibleRuntimeVersionFor("opencode", "google-vertex")).toBe(
      minCompatibleRuntimeVersionFor("opencode")
    );
  });
});
