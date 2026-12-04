import { describe, expect, it } from "vitest";
import { getProviderAuthenticationError, prepareManagedProviderEnv } from "./managed-provider-env";

const API_KEY_MODES = { openai: "api_key", xai: "api_key", anthropic: "api_key" } as const;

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
        providerAuthModes: { openai: mode, xai: "api_key", anthropic: "api_key" },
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
        providerAuthModes: { openai: "api_key", xai: "provider_account", anthropic: "api_key" },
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
