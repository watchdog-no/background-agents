import { describe, expect, it } from "vitest";
import { getProviderAuthenticationError, prepareManagedProviderEnv } from "./managed-provider-env";

const API_KEY_MODES = {
  openai: "api_key",
  xai: "api_key",
  anthropic: "api_key",
  "google-vertex": "api_key",
  "amazon-bedrock": "api_key",
} as const;

describe("prepareManagedProviderEnv", () => {
  it.each(["api_key", "provider_account"] as const)(
    "removes competing native Codex authority in %s mode",
    (mode) => {
      const result = prepareManagedProviderEnv({
        harness: "codex",
        brokerSecrets: {},
        exposedSecrets: {
          OPENAI_BASE_URL: "https://other",
          OPENAI_ORG_ID: "other-org",
          CODEX_API_KEY: "unselected",
          CODEX_ACCESS_TOKEN: "unselected",
          CODEX_HOME: "/other",
          CODEX_SQLITE_HOME: "/other",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://other",
          USER_BUILD_VAR: "keep",
        },
        providerApiKeyEnv: { openai: { OPENAI_API_KEY: "selected" } },
        providerAuthModes: {
          openai: mode,
          xai: "api_key",
          anthropic: "api_key",
          "google-vertex": "api_key",
          "amazon-bedrock": "api_key",
        },
      });
      expect(result).toEqual(
        mode === "api_key"
          ? { OPENAI_API_KEY: "selected", USER_BUILD_VAR: "keep" }
          : { OPENAI_OAUTH_MANAGED: "1", USER_BUILD_VAR: "keep" }
      );
    }
  );

  it("injects stored API keys for api_key subscription providers and non-subscription providers", () => {
    expect(
      prepareManagedProviderEnv({
        harness: "opencode",
        exposedSecrets: { USER_BUILD_VAR: "keep" },
        brokerSecrets: {},
        providerAuthModes: {
          openai: "api_key",
          xai: "provider_account",
          anthropic: "api_key",
          "google-vertex": "api_key",
          "amazon-bedrock": "api_key",
        },
        providerApiKeyEnv: {
          anthropic: { ANTHROPIC_API_KEY: "anthropic-key" },
          xai: { XAI_API_KEY: "stale" },
          deepseek: { DEEPSEEK_API_KEY: "ds-key" },
        },
      })
    ).toEqual({
      USER_BUILD_VAR: "keep",
      ANTHROPIC_API_KEY: "anthropic-key",
      DEEPSEEK_API_KEY: "ds-key",
      XAI_OAUTH_MANAGED: "1",
    });
  });

  it("does not take provider keys from the exposed secrets path into account for validation", () => {
    expect(getProviderAuthenticationError("anthropic/claude", {}, API_KEY_MODES)).not.toBeNull();
    expect(
      getProviderAuthenticationError("anthropic/claude", { ANTHROPIC_API_KEY: "k" }, API_KEY_MODES)
    ).toBeNull();
    expect(
      getProviderAuthenticationError("anthropic/claude", {}, API_KEY_MODES)?.message
    ).toContain("Settings > Model Providers");
  });

  it("does not change OpenCode native environment compatibility", () => {
    expect(
      prepareManagedProviderEnv({
        harness: "opencode",
        exposedSecrets: {
          CODEX_HOME: "/custom",
          OPENAI_BASE_URL: "https://custom",
        },
        brokerSecrets: {},
        providerAuthModes: API_KEY_MODES,
        providerApiKeyEnv: { openai: { OPENAI_API_KEY: "selected" } },
      })
    ).toEqual({
      CODEX_HOME: "/custom",
      OPENAI_API_KEY: "selected",
      OPENAI_BASE_URL: "https://custom",
    });
  });

  it("marks each managed provider without any API key", () => {
    expect(
      prepareManagedProviderEnv({
        harness: "opencode",
        exposedSecrets: { USER_BUILD_VAR: "keep" },
        brokerSecrets: {},
        providerAuthModes: {
          openai: "provider_account",
          xai: "provider_account",
          anthropic: "provider_account",
          "google-vertex": "api_key",
          "amazon-bedrock": "api_key",
        },
      })
    ).toEqual({
      USER_BUILD_VAR: "keep",
      OPENAI_OAUTH_MANAGED: "1",
      XAI_OAUTH_MANAGED: "1",
      ANTHROPIC_OAUTH_MANAGED: "1",
    });
  });
});

describe("google-vertex managed env", () => {
  const modes = (vertex: "api_key" | "provider_account" | "legacy_scoped_oauth") =>
    ({ ...API_KEY_MODES, "google-vertex": vertex }) as const;

  it("never lets user secrets define the reserved Vertex names", () => {
    const env = prepareManagedProviderEnv({
      exposedSecrets: {
        GOOGLE_VERTEX_PROJECT: "leaked",
        google_vertex_location: "leaked",
        GOOGLE_VERTEX_LABELS_JSON: "{}",
        GOOGLE_VERTEX_CREDENTIALS_JSON: "{}",
        KEEP: "1",
      },
      brokerSecrets: {},
      providerAuthModes: modes("api_key"),
    });
    expect(env).toEqual({ KEEP: "1" });
  });
  const KEYLESS_ENV = { GOOGLE_VERTEX_PROJECT: "adc", GOOGLE_VERTEX_LOCATION: "global" };

  it("folds the keyless configuration in provider_account mode and marks the provider managed", () => {
    expect(
      prepareManagedProviderEnv({
        exposedSecrets: { USER_BUILD_VAR: "keep", GOOGLE_VERTEX_CREDENTIALS_JSON: "stale" },
        brokerSecrets: {},
        providerAuthModes: modes("provider_account"),
        providerAccountEnv: { "google-vertex": KEYLESS_ENV },
      })
    ).toEqual({ USER_BUILD_VAR: "keep", ...KEYLESS_ENV, GOOGLE_VERTEX_ADC_MANAGED: "1" });
  });

  it("does not fold the keyless configuration in api_key mode", () => {
    expect(
      prepareManagedProviderEnv({
        exposedSecrets: {},
        brokerSecrets: {},
        providerAuthModes: modes("api_key"),
        providerAccountEnv: { "google-vertex": KEYLESS_ENV },
        providerApiKeyEnv: {
          "google-vertex": { GOOGLE_VERTEX_CREDENTIALS_JSON: "{}", GOOGLE_VERTEX_PROJECT: "sa" },
        },
      })
    ).toEqual({ GOOGLE_VERTEX_CREDENTIALS_JSON: "{}", GOOGLE_VERTEX_PROJECT: "sa" });
  });

  it("skips the stored service account in provider_account mode", () => {
    expect(
      prepareManagedProviderEnv({
        exposedSecrets: {},
        brokerSecrets: {},
        providerAuthModes: modes("provider_account"),
        providerAccountEnv: { "google-vertex": KEYLESS_ENV },
        providerApiKeyEnv: { "google-vertex": { GOOGLE_VERTEX_CREDENTIALS_JSON: "{}" } },
      })
    ).not.toHaveProperty("GOOGLE_VERTEX_CREDENTIALS_JSON");
  });

  it("is not managed in provider_account mode without a configuration", () => {
    expect(
      prepareManagedProviderEnv({
        exposedSecrets: {},
        brokerSecrets: {},
        providerAuthModes: modes("provider_account"),
      })
    ).toEqual({});
  });

  it("filters a spoofed managed marker out of user secrets", () => {
    expect(
      prepareManagedProviderEnv({
        exposedSecrets: { GOOGLE_VERTEX_ADC_MANAGED: "1" },
        brokerSecrets: {},
        providerAuthModes: modes("api_key"),
      })
    ).toEqual({});
  });

  it("requires the marker in provider_account mode and the service account JSON in api_key mode", () => {
    const issue = (mode: "api_key" | "provider_account", env: Record<string, string>) =>
      getProviderAuthenticationError("google-vertex/gemini-4-hydrogen", env, modes(mode));
    expect(issue("api_key", {})?.provider).toBe("google-vertex");
    expect(issue("api_key", { GOOGLE_VERTEX_CREDENTIALS_JSON: "{}" })).toBeNull();
    expect(issue("api_key", { GOOGLE_VERTEX_ADC_MANAGED: "1" })).not.toBeNull();
    expect(issue("provider_account", { GOOGLE_VERTEX_ADC_MANAGED: "1" })).toBeNull();
    expect(issue("provider_account", { GOOGLE_VERTEX_CREDENTIALS_JSON: "{}" })).not.toBeNull();
  });
});

describe("amazon-bedrock managed env", () => {
  const modes = (bedrock: "api_key" | "provider_account" | "legacy_scoped_oauth") =>
    ({ ...API_KEY_MODES, "amazon-bedrock": bedrock }) as const;
  const KEYLESS_ENV = { AWS_BEDROCK_REGION: "eu-west-1" };

  it("strips only the Bedrock names from user secrets, keeping generic AWS names", () => {
    const env = prepareManagedProviderEnv({
      exposedSecrets: {
        AWS_BEARER_TOKEN_BEDROCK: "leaked",
        aws_bedrock_region: "leaked",
        AWS_BEDROCK_DEFAULT_CREDENTIALS_MANAGED: "1",
        AWS_REGION: "mine",
        AWS_ACCESS_KEY_ID: "mine",
        AWS_PROFILE: "mine",
      },
      brokerSecrets: {},
      providerAuthModes: modes("api_key"),
    });
    expect(env).toEqual({ AWS_REGION: "mine", AWS_ACCESS_KEY_ID: "mine", AWS_PROFILE: "mine" });
  });

  it("folds the region and the marker in provider_account mode, never a key", () => {
    expect(
      prepareManagedProviderEnv({
        exposedSecrets: { AWS_REGION: "mine" },
        brokerSecrets: {},
        providerAuthModes: modes("provider_account"),
        providerAccountEnv: { "amazon-bedrock": KEYLESS_ENV },
        providerApiKeyEnv: { "amazon-bedrock": { AWS_BEARER_TOKEN_BEDROCK: "ABSK" } },
      })
    ).toEqual({
      AWS_REGION: "mine",
      ...KEYLESS_ENV,
      AWS_BEDROCK_DEFAULT_CREDENTIALS_MANAGED: "1",
    });
  });

  it("injects the key and region in api_key mode, with no marker", () => {
    expect(
      prepareManagedProviderEnv({
        exposedSecrets: {},
        brokerSecrets: {},
        providerAuthModes: modes("api_key"),
        providerAccountEnv: { "amazon-bedrock": KEYLESS_ENV },
        providerApiKeyEnv: {
          "amazon-bedrock": { AWS_BEARER_TOKEN_BEDROCK: "ABSK", AWS_BEDROCK_REGION: "us-west-2" },
        },
      })
    ).toEqual({ AWS_BEARER_TOKEN_BEDROCK: "ABSK", AWS_BEDROCK_REGION: "us-west-2" });
  });

  it("is not managed in provider_account mode without a configuration", () => {
    expect(
      prepareManagedProviderEnv({
        exposedSecrets: {},
        brokerSecrets: {},
        providerAuthModes: modes("provider_account"),
      })
    ).toEqual({});
  });

  it("requires the marker in provider_account mode and the key in api_key mode", () => {
    const issue = (mode: "api_key" | "provider_account", env: Record<string, string>) =>
      getProviderAuthenticationError("amazon-bedrock/amazon.nova-pro-v1:0", env, modes(mode));
    expect(issue("api_key", {})?.provider).toBe("amazon-bedrock");
    expect(issue("api_key", { AWS_BEARER_TOKEN_BEDROCK: "ABSK" })).toBeNull();
    expect(issue("api_key", { AWS_BEDROCK_DEFAULT_CREDENTIALS_MANAGED: "1" })).not.toBeNull();
    expect(issue("provider_account", { AWS_BEDROCK_DEFAULT_CREDENTIALS_MANAGED: "1" })).toBeNull();
    expect(issue("provider_account", { AWS_BEARER_TOKEN_BEDROCK: "ABSK" })).not.toBeNull();
  });
});
