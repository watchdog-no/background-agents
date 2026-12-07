import { describe, expect, it } from "vitest";
import type { IntegrationConfigurationStatus } from "@open-inspect/shared/types/integrations";
import {
  classificationModelOptions,
  seedSavedSettings,
  settingsSaveValidationError,
  showNotConfigured,
} from "./classification-model-field";

function modelIds(categories: ReturnType<typeof classificationModelOptions>) {
  return categories.flatMap((category) => category.models.map((model) => model.id));
}

describe("settingsSaveValidationError", () => {
  it.each([
    "classification_model_required",
    "classification_model_unsupported",
    "provider_not_connected",
    "provider_selection_unavailable",
  ])("returns the message for %s", (code) => {
    expect(settingsSaveValidationError({ error: "Admin message.", code })).toBe("Admin message.");
  });

  it.each([
    ["an unrelated code", { error: "Conflict", code: "revision_conflict" }],
    ["no code", { error: "Forbidden" }],
    ["an empty message", { error: "", code: "provider_not_connected" }],
    ["a non-string message", { error: 1, code: "provider_not_connected" }],
    ["a non-object body", "oops"],
    ["null", null],
  ])("returns null for %s", (_label, body) => {
    expect(settingsSaveValidationError(body)).toBeNull();
  });
});

describe("classificationModelOptions", () => {
  it("offers every classification provider's models, and no noop, while connections are unknown", () => {
    const ids = modelIds(classificationModelOptions(undefined));
    for (const provider of ["anthropic", "openai", "google-vertex"]) {
      expect(ids.some((id) => id.startsWith(`${provider}/`))).toBe(true);
    }
    expect(ids.some((id) => id.startsWith("noop/"))).toBe(false);
  });

  it("offers Vertex models only when a service account is stored, never for keyless access", () => {
    const withKey = modelIds(
      classificationModelOptions([{ id: "google-vertex", apiKey: true, subscription: false }])
    );
    expect(withKey.length).toBeGreaterThan(0);
    expect(withKey.every((id) => id.startsWith("google-vertex/"))).toBe(true);

    expect(
      classificationModelOptions([{ id: "google-vertex", apiKey: false, subscription: true }])
    ).toEqual([]);
  });

  it("offers Bedrock models only when an API key is stored, never for default credentials", () => {
    const withKey = modelIds(
      classificationModelOptions([{ id: "amazon-bedrock", apiKey: true, subscription: false }])
    );
    expect(withKey).toContain("amazon-bedrock/global.amazon.nova-2-lite-v1:0");
    expect(
      classificationModelOptions([{ id: "amazon-bedrock", apiKey: false, subscription: true }])
    ).toEqual([]);
  });

  it("offers only providers connected by API key, noop included when listed", () => {
    const ids = modelIds(
      classificationModelOptions([
        { id: "anthropic", apiKey: false, subscription: true },
        { id: "openai", apiKey: true, subscription: false },
        { id: "noop", apiKey: true, subscription: false },
      ])
    );
    expect(ids).toContain("openai/gpt-5.4");
    expect(ids).toContain("noop/default");
    expect(ids.some((id) => id.startsWith("anthropic/"))).toBe(false);
  });

  it("is empty when no classification provider has an API key", () => {
    expect(
      classificationModelOptions([{ id: "anthropic", apiKey: false, subscription: true }])
    ).toEqual([]);
  });
});

describe("seedSavedSettings", () => {
  const status: IntegrationConfigurationStatus = {
    configured: false,
    botDeployed: true,
    issues: [{ code: "provider_not_connected", message: "Add a key." }],
  };
  const current = {
    settings: { defaults: { classificationModel: "openai/gpt-5.4" } },
    status,
  };

  it("keeps the status when the classification model is unchanged", () => {
    const settings = {
      defaults: { classificationModel: "openai/gpt-5.4", mentionsPolicy: "strip" },
    };
    expect(seedSavedSettings<typeof current>(settings)(current)).toEqual({ settings, status });
  });

  it("drops the status when the classification model changed or the row was deleted", () => {
    const settings = { defaults: { classificationModel: "anthropic/claude-haiku-4-5" } };
    expect(seedSavedSettings<typeof current>(settings)(current).status).toBeUndefined();
    expect(seedSavedSettings<typeof current>(null as never)(current)).toEqual({
      settings: null,
      status: undefined,
    });
  });

  it("seeds an empty cache", () => {
    const settings = { defaults: { classificationModel: "openai/gpt-5.4" } };
    expect(seedSavedSettings<typeof current>(settings)(undefined)).toEqual({ settings });
  });
});

describe("showNotConfigured", () => {
  it("warns only for a deployed, unconfigured integration", () => {
    expect(showNotConfigured(undefined)).toBe(false);
    expect(showNotConfigured({ configured: false, botDeployed: false, issues: [] })).toBe(false);
    expect(showNotConfigured({ configured: true, botDeployed: true, issues: [] })).toBe(false);
    expect(showNotConfigured({ configured: false, botDeployed: true, issues: [] })).toBe(true);
  });
});
