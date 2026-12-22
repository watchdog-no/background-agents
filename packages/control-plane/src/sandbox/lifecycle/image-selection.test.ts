/**
 * Unit tests for spawn-time prebuilt-image selection.
 */

import { describe, it, expect } from "vitest";
import { floorProvidersInEnv } from "../../image-builds/model";
import { evaluateImageBuildForSpawn, type ImageBuildSpawnRow } from "./image-selection";
import { computeRepositoriesFingerprint } from "../../image-builds/fingerprint";
import { COMPATIBLE_RUNTIME_VERSION } from "../../image-builds/test-helpers";

const SESSION_REPOSITORIES = [
  { repoOwner: "acme", repoName: "web", baseBranch: "main" },
  { repoOwner: "acme", repoName: "api", baseBranch: "develop" },
];

// Its floor is below every provider floor, so these cases isolate the provider's own.
const HARNESS = "codex";

async function readyImage(
  overrides: Partial<ImageBuildSpawnRow> = {}
): Promise<ImageBuildSpawnRow> {
  return {
    id: "imgb-1",
    provider_image_id: "im-abc123",
    repositories_fingerprint: await computeRepositoriesFingerprint(SESSION_REPOSITORIES),
    repository_shas: JSON.stringify([
      { repoOwner: "acme", repoName: "web", baseSha: "sha-web" },
      { repoOwner: "acme", repoName: "api", baseSha: "sha-api" },
    ]),
    runtime_version: COMPATIBLE_RUNTIME_VERSION,
    ...overrides,
  };
}

describe("evaluateImageBuildForSpawn", () => {
  it.each(["v77-codex-pinned-binary", "v78-tunnel-environment-recovery"])(
    "rejects unpriced Codex image %s and accepts the current runtime",
    async (runtimeVersion) => {
      const oldImage = await readyImage({ runtime_version: runtimeVersion });
      expect(await evaluateImageBuildForSpawn(oldImage, SESSION_REPOSITORIES, "codex")).toEqual({
        outcome: "miss",
        reason: "runtime_below_floor",
        imageBuildId: "imgb-1",
      });
      expect(
        await evaluateImageBuildForSpawn(await readyImage(), SESSION_REPOSITORIES, "codex")
      ).toMatchObject({ outcome: "selected" });
    }
  );

  it.each(["claude", "opencode"] as const)(
    "rejects images without Claude 5.6 support for %s and accepts the current runtime",
    async (harness) => {
      const oldImage = await readyImage({ runtime_version: "v84-opencode-2-5-1" });
      expect(await evaluateImageBuildForSpawn(oldImage, SESSION_REPOSITORIES, harness)).toEqual({
        outcome: "miss",
        reason: "runtime_below_floor",
        imageBuildId: "imgb-1",
      });
      expect(
        await evaluateImageBuildForSpawn(await readyImage(), SESSION_REPOSITORIES, harness)
      ).toMatchObject({ outcome: "selected" });
    }
  );

  describe("google-vertex floor", () => {
    const gen81 = "v81-pre-vertex";
    const gen82 = "v82-google-vertex";

    it("misses a generation-81 image for a google-vertex session", async () => {
      const image = await readyImage({ runtime_version: gen81 });
      expect(
        await evaluateImageBuildForSpawn(image, SESSION_REPOSITORIES, HARNESS, "google-vertex")
      ).toEqual({ outcome: "miss", reason: "runtime_below_floor", imageBuildId: "imgb-1" });
    });

    it("still accepts a generation-81 image for a non-Vertex session", async () => {
      const image = await readyImage({ runtime_version: gen81 });
      expect(
        await evaluateImageBuildForSpawn(image, SESSION_REPOSITORIES, HARNESS, "openai")
      ).toMatchObject({ outcome: "selected" });
      expect(await evaluateImageBuildForSpawn(image, SESSION_REPOSITORIES, HARNESS)).toMatchObject({
        outcome: "selected",
      });
    });

    it("accepts a generation-82 image for a google-vertex session", async () => {
      const image = await readyImage({ runtime_version: gen82 });
      expect(
        await evaluateImageBuildForSpawn(image, SESSION_REPOSITORIES, HARNESS, "google-vertex")
      ).toMatchObject({ outcome: "selected" });
    });
  });
});

describe("amazon-bedrock floor", () => {
  it("misses a generation-82 image for an amazon-bedrock session only", async () => {
    const image = await readyImage({ runtime_version: "v82-google-vertex" });
    expect(
      await evaluateImageBuildForSpawn(image, SESSION_REPOSITORIES, HARNESS, "amazon-bedrock")
    ).toEqual({ outcome: "miss", reason: "runtime_below_floor", imageBuildId: "imgb-1" });
    expect(
      await evaluateImageBuildForSpawn(image, SESSION_REPOSITORIES, HARNESS, "google-vertex")
    ).toMatchObject({ outcome: "selected" });
  });

  it("accepts a generation-83 image", async () => {
    const image = await readyImage({ runtime_version: "v83-amazon-bedrock" });
    expect(
      await evaluateImageBuildForSpawn(image, SESSION_REPOSITORIES, HARNESS, "amazon-bedrock")
    ).toMatchObject({ outcome: "selected" });
  });
});

describe("floor from injected provider credentials", () => {
  const bedrockEnv = { AWS_BEARER_TOKEN_BEDROCK: "token" };
  const vertexEnv = { GOOGLE_VERTEX_CREDENTIALS_JSON: "{}" };

  it("derives providers from the catalog env names", () => {
    expect(floorProvidersInEnv(bedrockEnv)).toEqual(["amazon-bedrock"]);
    expect(floorProvidersInEnv(vertexEnv)).toEqual(["google-vertex"]);
    expect(floorProvidersInEnv({ GOOGLE_VERTEX_PROJECT: "p" })).toEqual(["google-vertex"]);
    expect(floorProvidersInEnv({ ANTHROPIC_API_KEY: "k" })).toEqual([]);
    expect(floorProvidersInEnv(undefined)).toEqual([]);
  });

  it("falls back for a session holding a Bedrock key on a gen-82 image", async () => {
    const image = await readyImage({ runtime_version: "v82-google-vertex" });
    expect(
      await evaluateImageBuildForSpawn(
        image,
        SESSION_REPOSITORIES,
        HARNESS,
        "openai",
        floorProvidersInEnv(bedrockEnv)
      )
    ).toEqual({ outcome: "miss", reason: "runtime_below_floor", imageBuildId: "imgb-1" });
  });

  it("keeps the gen-82 image without Bedrock credentials", async () => {
    const image = await readyImage({ runtime_version: "v82-google-vertex" });
    expect(
      await evaluateImageBuildForSpawn(
        image,
        SESSION_REPOSITORIES,
        HARNESS,
        "openai",
        floorProvidersInEnv({ ANTHROPIC_API_KEY: "k" })
      )
    ).toMatchObject({ outcome: "selected" });
  });

  it("falls back for a Vertex credential on a gen-81 image", async () => {
    const image = await readyImage({ runtime_version: "v81-pre-vertex" });
    expect(
      await evaluateImageBuildForSpawn(
        image,
        SESSION_REPOSITORIES,
        HARNESS,
        "openai",
        floorProvidersInEnv(vertexEnv)
      )
    ).toEqual({ outcome: "miss", reason: "runtime_below_floor", imageBuildId: "imgb-1" });
  });
});
