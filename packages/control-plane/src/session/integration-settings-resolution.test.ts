import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveIntegrationProviderSelections,
  resolveSessionScopedSettings,
} from "./integration-settings-resolution";

const mockState = vi.hoisted(() => ({
  resolvedCalls: [] as Array<{ id: string; repo: string; environmentId: string | null }>,
  globalCalls: [] as string[],
  resolved: {} as Record<
    string,
    { enabledRepos: string[] | null; settings: Record<string, unknown> }
  >,
  global: {} as Record<string, { defaults: Record<string, unknown> }>,
}));

vi.mock("../db/integration-settings", () => ({
  IntegrationSettingsStore: class {
    async getResolvedConfig(id: string, repo: string, environmentId?: string | null) {
      mockState.resolvedCalls.push({ id, repo, environmentId: environmentId ?? null });
      return mockState.resolved[id] ?? { enabledRepos: null, settings: {} };
    }
    async getGlobal(id: string) {
      mockState.globalCalls.push(id);
      return mockState.global[id] ?? null;
    }
  },
}));

const DB = {} as D1Database;

describe("resolveSessionScopedSettings", () => {
  beforeEach(() => {
    mockState.resolvedCalls = [];
    mockState.globalCalls = [];
    mockState.resolved = {};
    mockState.global = {};
  });

  it("resolves both settings from the primary (position 0) member", async () => {
    mockState.resolved["code-server"] = { enabledRepos: null, settings: { enabled: true } };
    mockState.resolved["vnc"] = { enabledRepos: null, settings: { enabled: true } };
    mockState.resolved["sandbox"] = {
      enabledRepos: null,
      settings: { tunnelPorts: [8080], cpuCores: null, cpuLimitCores: 2, memoryLimitMib: null },
    };

    const result = await resolveSessionScopedSettings(DB, [
      { repoOwner: "acme", repoName: "web" },
      { repoOwner: "acme", repoName: "backend" },
    ]);

    expect(result).toEqual({
      codeServerEnabled: true,
      vncEnabled: true,
      sandboxSettings: {
        tunnelPorts: [8080],
        cpuCores: null,
        cpuLimitCores: 2,
        memoryLimitMib: null,
      },
    });
    // Every resolution targets the primary member; the secondary is never asked about.
    expect(mockState.resolvedCalls.map((c) => c.repo)).toEqual([
      "acme/web",
      "acme/web",
      "acme/web",
    ]);
    expect(mockState.resolvedCalls.map((c) => c.id).sort()).toEqual([
      "code-server",
      "sandbox",
      "vnc",
    ]);
    // No environment layer unless the session launched from one.
    expect(mockState.resolvedCalls.map((c) => c.environmentId)).toEqual([null, null, null]);
  });

  it("passes the environment id through to both resolutions (design §13.5)", async () => {
    mockState.resolved["code-server"] = { enabledRepos: null, settings: { enabled: true } };
    mockState.resolved["vnc"] = { enabledRepos: null, settings: { enabled: true } };
    mockState.resolved["sandbox"] = { enabledRepos: null, settings: { buildTimeoutSeconds: 3600 } };

    const result = await resolveSessionScopedSettings(
      DB,
      [{ repoOwner: "acme", repoName: "web" }],
      "env_1"
    );

    expect(result).toEqual({
      codeServerEnabled: true,
      vncEnabled: true,
      sandboxSettings: { buildTimeoutSeconds: 3600 },
    });
    expect(mockState.resolvedCalls.map((c) => c.environmentId)).toEqual([
      "env_1",
      "env_1",
      "env_1",
    ]);
  });

  it("falls back to global sandbox defaults and disabled code-server for a repo-less session", async () => {
    mockState.global["sandbox"] = { defaults: { tunnelPorts: [3000] } };

    const result = await resolveSessionScopedSettings(DB, []);

    expect(result.codeServerEnabled).toBe(false);
    expect(result.vncEnabled).toBe(false);
    expect(result.sandboxSettings).toEqual({ tunnelPorts: [3000] });
    // No per-repo resolution happens without a primary member.
    expect(mockState.resolvedCalls).toEqual([]);
    expect(mockState.globalCalls).toContain("sandbox");
  });

  it("disables all primary-scoped settings when the primary repo is outside the allowlist", async () => {
    mockState.resolved["code-server"] = {
      enabledRepos: ["acme/backend"],
      settings: { enabled: true },
    };
    mockState.resolved["vnc"] = { enabledRepos: ["acme/backend"], settings: { enabled: true } };
    mockState.resolved["sandbox"] = {
      enabledRepos: ["acme/backend"],
      settings: { tunnelPorts: [8080], cpuCores: 2 },
    };

    const result = await resolveSessionScopedSettings(DB, [
      { repoOwner: "acme", repoName: "web" },
      { repoOwner: "acme", repoName: "backend" },
    ]);

    expect(result).toEqual({
      codeServerEnabled: false,
      vncEnabled: false,
      sandboxSettings: {},
    });
  });

  it("matches enabled repo allowlists case-insensitively, including nested owners", async () => {
    mockState.resolved["code-server"] = {
      enabledRepos: ["group/subgroup/web"],
      settings: { enabled: true },
    };
    mockState.resolved["vnc"] = {
      enabledRepos: ["group/subgroup/web"],
      settings: { enabled: true },
    };
    mockState.resolved["sandbox"] = {
      enabledRepos: ["group/subgroup/web"],
      settings: { buildTimeoutSeconds: 1200 },
    };

    const result = await resolveSessionScopedSettings(DB, [
      { repoOwner: "Group/SubGroup", repoName: "Web" },
    ]);

    expect(result).toEqual({
      codeServerEnabled: true,
      vncEnabled: true,
      sandboxSettings: { buildTimeoutSeconds: 1200 },
    });
  });

  it("rejects malformed persisted settings and falls back to disabled/defaults", async () => {
    mockState.resolved["code-server"] = { enabledRepos: null, settings: { enabled: "true" } };
    mockState.resolved["vnc"] = { enabledRepos: null, settings: { enabled: "true" } };
    mockState.resolved["sandbox"] = { enabledRepos: null, settings: { tunnelPorts: ["8080"] } };

    const result = await resolveSessionScopedSettings(DB, [{ repoOwner: "acme", repoName: "web" }]);

    expect(result).toEqual({
      codeServerEnabled: false,
      vncEnabled: false,
      sandboxSettings: {},
    });
  });
});

describe("resolveIntegrationProviderSelections", () => {
  const ACCOUNT_ID = "b".repeat(32);
  const repo = { repoOwner: "acme", repoName: "web" };
  const none = { repoOwner: null, repoName: null };

  beforeEach(() => {
    mockState.resolvedCalls = [];
    mockState.globalCalls = [];
    mockState.resolved = {};
    mockState.global = {};
  });

  it("is undefined for callers that are not integrations", async () => {
    mockState.global.slack = { defaults: { providerSelections: { openai: { mode: "api_key" } } } };
    for (const source of [undefined, "user", "automation", "agent"] as const) {
      expect(await resolveIntegrationProviderSelections(DB, source, "opencode", repo)).toBe(
        undefined
      );
    }
    expect(mockState.globalCalls).toEqual([]);
  });

  it("resolves GitHub and Linear selections from the primary repository", async () => {
    const selections = { openai: { mode: "api_key", accountId: ACCOUNT_ID } };
    mockState.resolved.github = {
      enabledRepos: null,
      settings: { providerSelections: selections },
    };
    expect(await resolveIntegrationProviderSelections(DB, "github-bot", "opencode", repo)).toEqual({
      integrationId: "github",
      integrationName: "GitHub Bot",
      selections,
    });
    expect(mockState.resolvedCalls).toEqual([
      { id: "github", repo: "acme/web", environmentId: null },
    ]);
  });

  it("uses global defaults for Slack and repository-less sessions", async () => {
    const selections = { xai: { mode: "api_key" } };
    mockState.global.slack = { defaults: { providerSelections: selections } };
    mockState.global.linear = { defaults: { providerSelections: selections } };
    expect(
      (await resolveIntegrationProviderSelections(DB, "slack-bot", "opencode", repo))?.selections
    ).toEqual(selections);
    expect(
      (await resolveIntegrationProviderSelections(DB, "linear-bot", "opencode", none))?.selections
    ).toEqual(selections);
    expect(mockState.resolvedCalls).toEqual([]);
  });

  it("drops a mode the session's harness cannot use, but keeps pinned accounts", async () => {
    mockState.global.slack = {
      defaults: {
        providerSelections: {
          anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
          openai: { mode: "provider_account", accountId: ACCOUNT_ID },
        },
      },
    };
    expect(
      (await resolveIntegrationProviderSelections(DB, "slack-bot", "opencode", none))?.selections
    ).toEqual({ openai: { mode: "provider_account", accountId: ACCOUNT_ID } });
    expect(
      (await resolveIntegrationProviderSelections(DB, "slack-bot", "claude", none))?.selections
    ).toEqual({
      anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      openai: { mode: "provider_account", accountId: ACCOUNT_ID },
    });
  });

  it("is undefined when nothing is selected", async () => {
    mockState.global.slack = { defaults: { providerSelections: {} } };
    expect(await resolveIntegrationProviderSelections(DB, "slack-bot", "opencode", none)).toBe(
      undefined
    );
  });
});
