import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { GlobalSecretsStore } from "../../src/db/global-secrets";
import { RepoSecretsStore } from "../../src/db/repo-secrets";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { createCloudflareEnv } from "../../src/cloudflare/platform";
import { createProviderApiKey, deleteProviderApiKey } from "../../src/db/provider-api-keys";
import { cleanD1TablesWithoutProviders } from "./cleanup";
import { initNamedSession, initSession, sqlDatabase } from "./helpers";
import { getUserEnvVars } from "./session-do-access";
import type { ProviderAuthMode } from "@open-inspect/shared/types/provider-accounts";

const KEY = () => env.REPO_SECRETS_ENCRYPTION_KEY as string;

async function storeProviderKeys(keys: Partial<Record<"openai" | "xai", string>>) {
  const envVars = { openai: "OPENAI_API_KEY", xai: "XAI_API_KEY" } as const;
  for (const [provider, value] of Object.entries(keys) as ["openai" | "xai", string][]) {
    await createProviderApiKey(
      sqlDatabase(env.DB),
      createCloudflareEnv(env),
      provider,
      { [envVars[provider]]: value },
      { userId: null }
    );
  }
}

async function initSessionWithProviderAuth(
  overrides: Parameters<typeof initNamedSession>[1] = {},
  modes: Record<
    "openai" | "xai" | "anthropic" | "google-vertex" | "amazon-bedrock",
    ProviderAuthMode
  > = {
    openai: "api_key",
    xai: "api_key",
    anthropic: "api_key",
    "google-vertex": "api_key",
    "amazon-bedrock": "api_key",
  }
) {
  const sessionName = `provider-auth-env-${Date.now()}-${crypto.randomUUID()}`;
  const accountIds = {
    openai: "1".repeat(32),
    xai: "2".repeat(32),
    anthropic: "3".repeat(32),
    "google-vertex": "4".repeat(32),
    "amazon-bedrock": "5".repeat(32),
  } as const;
  const accounts = new ModelProviderAccountStore(env.DB);
  for (const provider of ["openai", "xai", "anthropic"] as const) {
    if (modes[provider] === "provider_account") {
      await accounts.create({
        id: accountIds[provider],
        provider,
        displayName: `${provider} account`,
      });
    }
  }
  const providerAuth = (
    ["openai", "xai", "anthropic", "google-vertex", "amazon-bedrock"] as const
  ).map((provider) =>
    modes[provider] === "provider_account"
      ? {
          provider,
          authMode: "provider_account" as const,
          providerAccountId: accountIds[provider],
          selectionSource: "explicit",
        }
      : { provider, authMode: modes[provider], selectionSource: "explicit" }
  );
  return initNamedSession(sessionName, { ...overrides, providerAuth });
}

describe("getUserEnvVars session-target fold", () => {
  beforeEach(cleanD1TablesWithoutProviders);

  it("folds member repo secrets with the primary winning collisions (ad-hoc list)", async () => {
    await new GlobalSecretsStore(env.DB, KEY()).setSecrets({ SHARED: "global", ONLY_GLOBAL: "g" });
    await new RepoSecretsStore(env.DB, KEY()).setSecrets(90101, "acme", "web", {
      SHARED: "web",
      ONLY_WEB: "w",
    });
    await new RepoSecretsStore(env.DB, KEY()).setSecrets(90102, "acme", "backend", {
      SHARED: "backend",
      ONLY_BACKEND: "b",
    });

    const { stub } = await initSessionWithProviderAuth({
      repoOwner: "acme",
      repoName: "web",
      repoId: 90101,
      repositories: [
        { repoOwner: "acme", repoName: "web", repoId: 90101, baseBranch: "main" },
        { repoOwner: "acme", repoName: "backend", repoId: 90102, baseBranch: "main" },
      ],
    });

    const envVars = await getUserEnvVars(stub);

    // Primary (position 0 = acme/web) merges last and wins SHARED; every layer contributes.
    expect(envVars).toMatchObject({
      SHARED: "web",
      ONLY_GLOBAL: "g",
      ONLY_WEB: "w",
      ONLY_BACKEND: "b",
    });
  });

  it("merges global with the sole repo for a scalar session (single-repo parity)", async () => {
    await new GlobalSecretsStore(env.DB, KEY()).setSecrets({ SHARED: "global", ONLY_GLOBAL: "g" });
    await new RepoSecretsStore(env.DB, KEY()).setSecrets(90201, "acme", "solo", {
      SHARED: "repo",
      ONLY_REPO: "r",
    });

    const { stub } = await initSessionWithProviderAuth({
      repoOwner: "acme",
      repoName: "solo",
      repoId: 90201,
    });

    const envVars = await getUserEnvVars(stub);

    expect(envVars).toMatchObject({ SHARED: "repo", ONLY_GLOBAL: "g", ONLY_REPO: "r" });
  });

  it("advertises provider accounts even when there are no ordinary secrets", async () => {
    const { stub } = await initSessionWithProviderAuth(undefined, {
      openai: "provider_account",
      xai: "provider_account",
      anthropic: "api_key",
      "google-vertex": "api_key",
      "amazon-bedrock": "api_key",
    });

    await expect(getUserEnvVars(stub)).resolves.toEqual({
      OPENAI_OAUTH_MANAGED: "1",
      XAI_OAUTH_MANAGED: "1",
    });
  });

  it.each([
    {
      modes: {
        openai: "provider_account",
        xai: "api_key",
        anthropic: "api_key",
        "google-vertex": "api_key",
        "amazon-bedrock": "api_key",
      } as const,
      expected: {
        OPENAI_OAUTH_MANAGED: "1",
        XAI_API_KEY: "xai-key",
      },
    },
    {
      modes: {
        openai: "api_key",
        xai: "provider_account",
        anthropic: "api_key",
        "google-vertex": "api_key",
        "amazon-bedrock": "api_key",
      } as const,
      expected: {
        OPENAI_API_KEY: "openai-key",
        XAI_OAUTH_MANAGED: "1",
      },
    },
  ])("uses authoritative D1 provider auth modes for $modes", async ({ modes, expected }) => {
    await storeProviderKeys({ openai: "openai-key", xai: "xai-key" });
    await new GlobalSecretsStore(env.DB, KEY()).setSecrets({
      OPENAI_OAUTH_REFRESH_TOKEN: "legacy-openai",
      XAI_OAUTH_REFRESH_TOKEN: "legacy-xai",
    });
    const { stub } = await initSessionWithProviderAuth(undefined, modes);

    await expect(getUserEnvVars(stub)).resolves.toEqual(expected);
  });

  describe("with several API keys per provider", () => {
    async function twoOpenAiKeys() {
      const db = sqlDatabase(env.DB);
      const cfEnv = createCloudflareEnv(env);
      const first = await createProviderApiKey(
        db,
        cfEnv,
        "openai",
        { OPENAI_API_KEY: "key-one" },
        {
          userId: null,
        }
      );
      const second = await createProviderApiKey(
        db,
        cfEnv,
        "openai",
        { OPENAI_API_KEY: "key-two" },
        {
          userId: null,
        }
      );
      return { db, cfEnv, first, second };
    }

    function sessionBoundTo(apiKeyAccountId?: string) {
      return initNamedSession(`chosen-key-${crypto.randomUUID()}`, {
        providerAuth: [
          { provider: "anthropic", authMode: "api_key", selectionSource: "explicit" },
          {
            provider: "openai",
            authMode: "api_key",
            selectionSource: "explicit",
            ...(apiKeyAccountId ? { apiKeyAccountId } : {}),
          },
          { provider: "xai", authMode: "api_key", selectionSource: "explicit" },
          { provider: "google-vertex", authMode: "api_key", selectionSource: "explicit" },
        ],
      });
    }

    it("injects only the key the session was bound to", async () => {
      const { first, second } = await twoOpenAiKeys();
      expect(first).not.toBe(second);
      const { stub } = await sessionBoundTo(second);
      await expect(getUserEnvVars(stub)).resolves.toEqual({ OPENAI_API_KEY: "key-two" });
    });

    it("injects the default API key for a binding without a key id", async () => {
      await twoOpenAiKeys();
      const { stub } = await sessionBoundTo();
      await expect(getUserEnvVars(stub)).resolves.toEqual({ OPENAI_API_KEY: "key-one" });
    });

    it("injects nothing for a bound key that was deleted, never another key", async () => {
      const { db, cfEnv, second } = await twoOpenAiKeys();
      const { stub } = await sessionBoundTo(second);
      await deleteProviderApiKey(db, cfEnv, "openai", second);
      expect((await getUserEnvVars(stub)) ?? {}).toEqual({});
    });
  });

  describe("amazon-bedrock credentials", () => {
    const KEY_VALUE = "ABSKQmVkcm9ja0FQSUtleS1zZWNyZXQ=";

    function bedrockSession(withRow: boolean) {
      return initNamedSession(`bedrock-${crypto.randomUUID()}`, {
        providerAuth: [
          { provider: "anthropic", authMode: "api_key", selectionSource: "explicit" },
          { provider: "openai", authMode: "api_key", selectionSource: "explicit" },
          { provider: "xai", authMode: "api_key", selectionSource: "explicit" },
          ...(withRow
            ? [
                {
                  provider: "amazon-bedrock" as const,
                  authMode: "api_key" as const,
                  selectionSource: "explicit",
                },
              ]
            : []),
        ],
      });
    }

    async function storeBedrockKey(fields: Record<string, string>) {
      await createProviderApiKey(
        sqlDatabase(env.DB),
        createCloudflareEnv(env),
        "amazon-bedrock",
        fields,
        { userId: null }
      );
    }

    it.each([true, false])(
      "injects the bearer key and the app-owned region (explicit row: %s)",
      async (withRow) => {
        await storeBedrockKey({ apiKey: KEY_VALUE, region: "eu-west-1" });
        const { stub } = await bedrockSession(withRow);
        await expect(getUserEnvVars(stub)).resolves.toEqual({
          AWS_BEARER_TOKEN_BEDROCK: KEY_VALUE,
          AWS_BEDROCK_REGION: "eu-west-1",
        });
      }
    );

    it("injects the stored region, and nothing without a stored key", async () => {
      const { stub } = await bedrockSession(false);
      expect((await getUserEnvVars(stub)) ?? {}).toEqual({});
      await storeBedrockKey({ apiKey: KEY_VALUE, region: "us-east-1" });
      await expect(getUserEnvVars(stub)).resolves.toEqual({
        AWS_BEARER_TOKEN_BEDROCK: KEY_VALUE,
        AWS_BEDROCK_REGION: "us-east-1",
      });
    });

    it("keeps generic AWS_* secrets for the repository and never lets a secret shadow Bedrock", async () => {
      await new GlobalSecretsStore(env.DB, KEY()).setSecrets({
        AWS_REGION: "mine",
        AWS_ACCESS_KEY_ID: "mine",
        AWS_PROFILE: "mine",
      });
      await storeBedrockKey({ apiKey: KEY_VALUE, region: "us-west-2" });
      const { stub } = await bedrockSession(false);
      await expect(getUserEnvVars(stub)).resolves.toEqual({
        AWS_REGION: "mine",
        AWS_ACCESS_KEY_ID: "mine",
        AWS_PROFILE: "mine",
        AWS_BEARER_TOKEN_BEDROCK: KEY_VALUE,
        AWS_BEDROCK_REGION: "us-west-2",
      });
    });
  });

  it("ignores scoped OAuth secrets: every provider uses its API key", async () => {
    await storeProviderKeys({ openai: "openai-key", xai: "xai-key" });
    await new GlobalSecretsStore(env.DB, KEY()).setSecrets({
      OPENAI_OAUTH_REFRESH_TOKEN: "legacy-openai",
    });
    const { stub } = await initSessionWithProviderAuth();

    await expect(getUserEnvVars(stub)).resolves.toEqual({
      OPENAI_API_KEY: "openai-key",
      XAI_API_KEY: "xai-key",
    });
  });

  it("resolves a session with no provider auth rows to the default API keys", async () => {
    await storeProviderKeys({ openai: "openai-key", xai: "xai-key" });
    const { stub, sessionName } = await initSession();
    await expect(
      env.DB.prepare("SELECT COUNT(*) AS n FROM session_model_provider_auth WHERE session_id = ?")
        .bind(sessionName)
        .first()
    ).resolves.toEqual({ n: 0 });

    await expect(getUserEnvVars(stub)).resolves.toEqual({
      OPENAI_API_KEY: "openai-key",
      XAI_API_KEY: "xai-key",
    });
  });
});
