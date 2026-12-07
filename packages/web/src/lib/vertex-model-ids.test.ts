import { describe, expect, it } from "vitest";
import { isValidModel, MODEL_OPTIONS, normalizeModelId } from "@open-inspect/shared/models";

const VERTEX_IDS = MODEL_OPTIONS.flatMap((group) => group.models.map((model) => model.id)).filter(
  (id) => id.startsWith("google-vertex/")
);

describe("Vertex model ids containing @", () => {
  it("are catalog models that survive the picker's validity check unchanged", () => {
    expect(VERTEX_IDS.some((id) => id.includes("@"))).toBe(true);
    for (const id of VERTEX_IDS) {
      expect(isValidModel(id)).toBe(true);
      // Same predicate the enabled-models preference reader applies.
      expect(normalizeModelId(id)).toBe(id);
    }
  });
});
