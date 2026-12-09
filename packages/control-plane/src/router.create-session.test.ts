import { TEST_MODELS } from "@open-inspect/shared/models";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateEncryptionKey } from "./auth/crypto";
import { ModelPreferencesStore } from "./db/model-preferences";
import type * as ProviderApiKeys from "./db/provider-api-keys";
import { SessionIndexStore } from "./db/session-index";
import { UserStore } from "./db/user-store";
import {
  fakeSessionRuntimeDispatch,
  handleRequest,
  signedServiceRequest,
  TEST_BACKGROUND_TASK_CONTEXT,
  TEST_SERVICE_SECRETS,
} from "./router.test-support";
import { resolveRepoOrError } from "./routes/shared";
import { resolveManagedSkills } from "./session/skill-resolution";
import { resolveSessionProviderAuth } from "./session/provider-account-resolution";
import { resolveEnvironmentTarget, resolveSessionRepositories } from "./repos/resolve";
import { TeamStore } from "./db/teams";
import { IntegrationSettingsStore } from "./db/integration-settings";
import { SANDBOX_PROVIDER_NAMES } from "@open-inspect/shared/types/integrations";

// Every provider counts as connected unless a test says otherwise.
const connectionStatusMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(async () =>
    (await import("@open-inspect/shared/model-providers")).MODEL_PROVIDERS.map((provider) => ({
      id: provider.id,
      apiKey: true,
      subscription: false,
    }))
  ),
}));
vi.mock("./model-providers/connection-status", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getProviderConnections: connectionStatusMocks.getProviderConnections,
}));

// Every provider has a stored API key (so keyless API-key pins resolve) unless a test says otherwise.
const apiKeyMocks = vi.hoisted(() => ({ hasAny: vi.fn(async (_provider: string) => true) }));
vi.mock("./db/provider-api-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof ProviderApiKeys>();
  return {
    ...actual,
    providerApiKeyLookup: (db: Parameters<typeof actual.providerApiKeyLookup>[0]) => ({
      ...actual.providerApiKeyLookup(db),
      hasAny: apiKeyMocks.hasAny,
    }),
  };
});

const { getAccessToken } = vi.hoisted(() => ({
  getAccessToken: vi.fn(async () => ({
    accessToken: "better-auth-access-token",
    accessTokenExpiresAt: new Date("2030-01-01T00:00:00.000Z"),
  })),
}));

const environmentMocks = vi.hoisted(() => ({ getById: vi.fn() }));

vi.mock("./auth/user/runtime", () => ({
  getUserAuth: vi.fn(() => ({
    api: {
      listUserAccounts: vi.fn(async () => []),
      getAccessToken,
      accountInfo: vi.fn(async () => ({
        account: {
          id: "github-account-2002",
          providerId: "github",
          accountId: "2002",
        },
        user: { name: "Trusted Ada" },
        data: {
          provider: "github",
          issuer: "https://github.com",
          subject: "2002",
          login: "ada",
          displayName: "Trusted Ada",
          verifiedEmails: ["private@example.com"],
          primaryEmail: "private@example.com",
        },
      })),
    },
  })),
}));

vi.mock("./db/session-index", () => ({
  SessionIndexStore: vi.fn(),
}));

vi.mock("./db/user-store", () => ({
  UserStore: vi.fn(),
}));

vi.mock("./db/environments", () => ({
  EnvironmentStore: vi.fn().mockImplementation(function () {
    return environmentMocks;
  }),
}));

vi.mock("./session/skill-resolution", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    resolveManagedSkills: vi.fn(),
  };
});

vi.mock("./session/provider-account-resolution", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, resolveSessionProviderAuth: vi.fn() };
});

vi.mock("./routes/shared", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    resolveRepoOrError: vi.fn(),
  };
});

vi.mock("./repos/resolve", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    resolveEnvironmentTarget: vi.fn(),
    resolveSessionRepositories: vi.fn(),
  };
});

describe("Codex public session creation", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    vi.clearAllMocks();
    apiKeyMocks.hasAny.mockImplementation(async () => true);
    vi.spyOn(TeamStore.prototype, "isActive").mockResolvedValue(true);
    environmentMocks.getById.mockResolvedValue({ id: "env_1", owner_team_id: null });
    vi.mocked(resolveManagedSkills).mockResolvedValue({
      selection: { mode: "all" },
      resolverVersion: 1,
      manifestSha256: "0".repeat(64),
      resolvedAt: 1,
      skills: [],
    });
    vi.mocked(resolveSessionProviderAuth).mockResolvedValue([
      { provider: "openai", authMode: "api_key", selectionSource: "fallback_api_key" },
      { provider: "xai", authMode: "api_key", selectionSource: "fallback_api_key" },
    ]);
    vi.mocked(resolveRepoOrError).mockResolvedValue({
      repoId: 12345,
      defaultBranch: "main",
    } as never);
    vi.mocked(resolveEnvironmentTarget).mockResolvedValue([
      { repoOwner: "acme", repoName: "environment-repo", baseBranch: "main" },
    ]);
    vi.mocked(resolveSessionRepositories).mockImplementation(async (_env, repositories) =>
      repositories.map((repository, index) => ({
        ...repository,
        repoId: 12345 + index,
        baseBranch: repository.baseBranch ?? "main",
      }))
    );
    // Default identity fixture: the slack-bot's asserted actor resolves to an
    // already-known canonical user with no linked GitHub identity.
    vi.mocked(UserStore).mockImplementation(function () {
      return {
        getIdentity: async () => ({ userId: "user-1" }),
        getIdentitiesForUser: async () => [],
      } as never;
    });
  });

  // Session creation requires a user identity, so router-level tests
  // authenticate as the slack-bot asserting a verified actor — the principal
  // (never the body) is what identity derives from.
  async function createSessionRequestWithBody(
    env: Record<string, unknown>,
    body: Record<string, unknown>
  ): Promise<Response> {
    return handleRequest(
      await signedServiceRequest("https://test.local/sessions", {
        method: "POST",
        body: JSON.stringify(body),
        service: "slack-bot",
        actor: "slack:U0123",
      }),
      env as never,
      TEST_BACKGROUND_TASK_CONTEXT
    );
  }

  function createEnv(
    initFetch: (request: Request) => Promise<Response>,
    permissions = ["sessions.create", "repositories.use", "environments.use"]
  ): Record<string, unknown> {
    const statement = {
      bind: vi.fn(() => statement),
      first: vi.fn(async () => null),
      all: vi.fn(async () => ({ results: [] })),
      run: vi.fn(async () => ({ meta: { changes: 0 } })),
    };

    return {
      ...TEST_SERVICE_SECRETS,
      SCM_PROVIDER: "github",
      // GitHub-identity enrichment reads the token store unconditionally, so
      // the env must carry valid key material (the db stub answers "no rows").
      TOKEN_ENCRYPTION_KEY: generateEncryptionKey(),
      DB: {
        prepare: vi.fn((sql: string) => {
          if (sql.includes("FROM users u") && sql.includes("user_role_assignments")) {
            let authorizedUserId = "user-1";
            const authorizationStatement = {
              bind: vi.fn((userId: string) => {
                authorizedUserId = userId;
                return authorizationStatement;
              }),
              first: vi.fn(async () => ({
                user_id: authorizedUserId,
                suspended_at: null,
                role_id: "role-1",
                role_key: null,
                role_name: "Test Role",
              })),
              all: vi.fn(async () => ({ results: [] })),
            };
            return authorizationStatement;
          }
          if (sql.includes("FROM role_permissions")) {
            const permissionStatement = {
              bind: vi.fn(() => permissionStatement),
              first: vi.fn(async () => null),
              all: vi.fn(async () => ({
                results: permissions.map((permission_id) => ({ permission_id })),
              })),
            };
            return permissionStatement;
          }
          if (sql.includes("suspended_at IS NULL")) {
            const activeStatement = {
              bind: vi.fn(() => activeStatement),
              first: vi.fn(async () => ({ active: 1 })),
              all: vi.fn(async () => ({ results: [] })),
              run: vi.fn(async () => ({ meta: { changes: 0 } })),
            };
            return activeStatement;
          }
          return statement;
        }),
        batch: vi.fn(async (statements: readonly unknown[]) =>
          statements.map((_, index) =>
            index === 0 ? { results: [{ total: 0 }] } : { results: [] }
          )
        ),
        exec: vi.fn(),
        dump: vi.fn(),
      },
      SESSION: fakeSessionRuntimeDispatch(initFetch),
    };
  }

  it.each(SANDBOX_PROVIDER_NAMES)("admits Codex on the %s sandbox provider", async (provider) => {
    vi.spyOn(ModelPreferencesStore.prototype, "getEnabledModels").mockResolvedValue([
      TEST_MODELS.codex,
    ]);
    const create = vi.fn().mockResolvedValue(undefined);
    vi.mocked(SessionIndexStore).mockImplementation(function () {
      return { create } as never;
    });
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await createSessionRequestWithBody(
      { ...createEnv(initFetch), SANDBOX_PROVIDER: provider },
      {
        harness: "codex",
        model: TEST_MODELS.codex,
        reasoningEffort: "high",
        providerSelections: { openai: { mode: "api_key" } },
      }
    );
    expect(response.status).toBe(201);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        harness: "codex",
        model: TEST_MODELS.codex,
        reasoningEffort: "high",
      })
    );
    const payload = await initFetch.mock.calls[0][0].json();
    expect(payload).toMatchObject({
      harness: "codex",
      model: TEST_MODELS.codex,
      reasoningEffort: "high",
    });
  });
  it("refuses a model whose provider is not connected with provider_not_connected", async () => {
    connectionStatusMocks.getProviderConnections.mockResolvedValueOnce([
      { id: "openai", apiKey: true, subscription: false },
    ]);
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await createSessionRequestWithBody(createEnv(initFetch), {
      model: TEST_MODELS.default,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("Settings › Model Providers"),
      code: "provider_not_connected",
      provider: "noop",
    });
    expect(initFetch).not.toHaveBeenCalled();
  });

  it("authenticates a bot's session with its integration's provider selections", async () => {
    const create = vi.fn().mockResolvedValue(undefined);
    vi.mocked(SessionIndexStore).mockImplementation(function () {
      return { create } as never;
    });
    const providerSelections = { openai: { mode: "api_key" as const } };
    vi.spyOn(IntegrationSettingsStore.prototype, "getGlobal").mockImplementation(async (id) =>
      id === "slack" ? ({ defaults: { providerSelections } } as never) : null
    );
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await createSessionRequestWithBody(createEnv(initFetch), {
      model: TEST_MODELS.default,
    });
    expect(response.status).toBe(201);
    expect(resolveSessionProviderAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ explicit: providerSelections, unattended: true })
    );
  });

  it("prefers a bot request's own provider selections over its integration's", async () => {
    vi.mocked(SessionIndexStore).mockImplementation(function () {
      return { create: vi.fn().mockResolvedValue(undefined) } as never;
    });
    vi.spyOn(IntegrationSettingsStore.prototype, "getGlobal").mockImplementation(async (id) =>
      id === "slack"
        ? ({ defaults: { providerSelections: { openai: { mode: "api_key" as const } } } } as never)
        : null
    );
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const own = { xai: { mode: "api_key" as const } };
    const response = await createSessionRequestWithBody(createEnv(initFetch), {
      model: TEST_MODELS.default,
      providerSelections: own,
    });
    expect(response.status).toBe(201);
    expect(resolveSessionProviderAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ explicit: own })
    );
  });

  it("refuses a bot session whose integration pins a removed account for the model's provider", async () => {
    vi.spyOn(IntegrationSettingsStore.prototype, "getGlobal").mockImplementation(async (id) =>
      id === "slack"
        ? ({
            defaults: {
              providerSelections: {
                openai: { mode: "provider_account", accountId: "c".repeat(32) },
              },
            },
          } as never)
        : null
    );
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await createSessionRequestWithBody(createEnv(initFetch), {
      model: "openai/gpt-5.5",
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("Slack integration is set to authenticate with it"),
      code: "provider_selection_unavailable",
    });
    expect(resolveSessionProviderAuth).not.toHaveBeenCalled();
    expect(initFetch).not.toHaveBeenCalled();
  });

  it("refuses a bot session whose integration pins a keyless API key for a provider with none", async () => {
    apiKeyMocks.hasAny.mockImplementation(async (provider) => provider !== "openai");
    vi.spyOn(IntegrationSettingsStore.prototype, "getGlobal").mockImplementation(async (id) =>
      id === "slack"
        ? ({ defaults: { providerSelections: { openai: { mode: "api_key" } } } } as never)
        : null
    );
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await createSessionRequestWithBody(createEnv(initFetch), {
      model: "openai/gpt-5.5",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("no openai API key is connected"),
      code: "provider_selection_unavailable",
    });
    expect(initFetch).not.toHaveBeenCalled();
  });

  it("refuses a request's own keyless API-key selection for a model provider with no API key", async () => {
    apiKeyMocks.hasAny.mockImplementation(async (provider) => provider !== "openai");
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const refused = await createSessionRequestWithBody(createEnv(initFetch), {
      model: "openai/gpt-5.5",
      providerSelections: { openai: { mode: "api_key" } },
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: "Selected openai authentication is an API key, but no openai API key is connected",
    });
    expect(initFetch).not.toHaveBeenCalled();
    expect(resolveSessionProviderAuth).not.toHaveBeenCalled();
  });

  it("drops a removed pin for another provider instead of refusing the session", async () => {
    const create = vi.fn().mockResolvedValue(undefined);
    vi.mocked(SessionIndexStore).mockImplementation(function () {
      return { create } as never;
    });
    vi.spyOn(IntegrationSettingsStore.prototype, "getGlobal").mockImplementation(async (id) =>
      id === "slack"
        ? ({
            defaults: {
              providerSelections: {
                openai: { mode: "provider_account", accountId: "c".repeat(32) },
                xai: { mode: "api_key" },
              },
            },
          } as never)
        : null
    );
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await createSessionRequestWithBody(createEnv(initFetch), {
      model: TEST_MODELS.default,
    });
    expect(response.status).toBe(201);
    // The usable xAI pin is kept; the removed OpenAI pin no longer applies.
    expect(resolveSessionProviderAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ explicit: { xai: { mode: "api_key" } } })
    );
  });

  it("refuses Slack session creation when requireLinkedGitHub is enabled and user has no GitHub identity", async () => {
    vi.spyOn(IntegrationSettingsStore.prototype, "getGlobal").mockImplementation(async (id) =>
      id === "slack" ? ({ defaults: { requireLinkedGitHub: true } } as never) : null
    );
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await createSessionRequestWithBody(createEnv(initFetch), {
      model: TEST_MODELS.default,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "A linked GitHub account is required to create sessions from Slack.",
      code: "github_provider_required",
    });
    expect(initFetch).not.toHaveBeenCalled();
  });

  it("allows Slack session creation without a linked GitHub identity when requireLinkedGitHub is false", async () => {
    const create = vi.fn().mockResolvedValue(undefined);
    vi.mocked(SessionIndexStore).mockImplementation(function () {
      return { create } as never;
    });
    vi.spyOn(IntegrationSettingsStore.prototype, "getGlobal").mockImplementation(async (id) =>
      id === "slack" ? ({ defaults: { requireLinkedGitHub: false } } as never) : null
    );
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await createSessionRequestWithBody(createEnv(initFetch), {
      model: TEST_MODELS.default,
    });
    expect(response.status).toBe(201);
    expect(initFetch).toHaveBeenCalledTimes(1);
  });

  it("allows Slack session creation when requireLinkedGitHub is enabled and user has a linked GitHub identity, preserving PR author enrichment", async () => {
    const create = vi.fn().mockResolvedValue(undefined);
    vi.mocked(SessionIndexStore).mockImplementation(function () {
      return { create } as never;
    });
    vi.mocked(UserStore).mockImplementation(function () {
      return {
        getIdentity: async () => ({ userId: "user-1" }),
        getIdentitiesForUser: async () => [
          {
            id: "identity-github-1",
            userId: "user-1",
            provider: "github",
            providerUserId: "2002",
            providerLogin: "ada",
            providerEmail: "ada@example.com",
            providerIssuer: "https://github.com",
            createdAt: 1,
          },
        ],
        getUserById: async () => ({
          id: "user-1",
          displayName: "Ada Lovelace",
          email: "ada@example.com",
          emailVerified: true,
          avatarUrl: null,
          createdAt: 1,
          updatedAt: 1,
        }),
      } as never;
    });
    vi.spyOn(IntegrationSettingsStore.prototype, "getGlobal").mockImplementation(async (id) =>
      id === "slack" ? ({ defaults: { requireLinkedGitHub: true } } as never) : null
    );
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await createSessionRequestWithBody(createEnv(initFetch), {
      model: TEST_MODELS.default,
    });
    expect(response.status).toBe(201);
    const payload = await initFetch.mock.calls[0][0].json();
    expect(payload).toMatchObject({
      scmUserId: "2002",
      scmLogin: "ada",
      scmName: "Ada Lovelace",
      scmEmail: "2002+ada@users.noreply.github.com",
    });
  });

  it("does not enforce Slack requireLinkedGitHub on non-Slack session creation", async () => {
    const create = vi.fn().mockResolvedValue(undefined);
    vi.mocked(SessionIndexStore).mockImplementation(function () {
      return { create } as never;
    });
    vi.spyOn(IntegrationSettingsStore.prototype, "getGlobal").mockImplementation(async (id) =>
      id === "slack" ? ({ defaults: { requireLinkedGitHub: true } } as never) : null
    );
    const initFetch = vi.fn(async (_request: Request) => Response.json({ status: "created" }));
    const response = await handleRequest(
      await signedServiceRequest("https://test.local/sessions", {
        method: "POST",
        body: JSON.stringify({ model: TEST_MODELS.default }),
        service: "linear-bot",
        actor: "linear:lin-user-1",
      }),
      createEnv(initFetch) as never,
      TEST_BACKGROUND_TASK_CONTEXT
    );
    expect(response.status).toBe(201);
    expect(initFetch).toHaveBeenCalledTimes(1);
  });
});
