import { describe, expect, it } from "vitest";
import { isValidModel, MODEL_OPTIONS, normalizeModelId } from "@open-inspect/shared/models";

const VERTEX_CLAUDE = "google-vertex/claude-sonnet-5-5@default";

describe("Vertex model ids containing @", () => {
  it("is a catalog model and survives the picker's validity check unchanged", () => {
    expect(isValidModel(VERTEX_CLAUDE)).toBe(true);
    // Same predicate the enabled-models preference reader applies.
    expect(normalizeModelId(VERTEX_CLAUDE)).toBe(VERTEX_CLAUDE);
    const ids = MODEL_OPTIONS.flatMap((group) => group.models.map((model) => model.id));
    expect(ids).toContain(VERTEX_CLAUDE);
    for (const id of ids.filter((value) => value.startsWith("google-vertex/"))) {
      expect(normalizeModelId(id)).toBe(id);
    }
  });
});
