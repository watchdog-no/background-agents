import { getHarnessReasoningConfig } from "@open-inspect/shared/harnesses";
import { DEFAULT_ENABLED_MODELS } from "@open-inspect/shared/models";
import { PERSONAL_ACCESS_TOKEN_HAND_OFF_PERMISSIONS } from "@open-inspect/shared/types/personal-access-tokens";
import { describe, expect, it } from "vitest";
import { ControlPlaneError } from "./client";
import type { ToolDefinition } from "./definition";
import { TOOLS } from "./tools";
import { fakeToolClient } from "./tool-surface.test-support";

function tool(name: string): ToolDefinition {
  const found = TOOLS.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`No such tool: ${name}`);
  return found;
}

function team(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    slug: id,
    name: `Team ${id}`,
    description: null,
    joinPolicy: "invite_only",
    defaultVisibility: "team",
    defaultEnvironmentId: null,
    grantsVersion: 1,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    memberCount: 2,
    capabilities: {},
    role: "member",
    ...overrides,
  };
}

function repo(fullName: string) {
  const [owner, name] = fullName.split("/");
  return {
    id: fullName.length,
    owner,
    name,
    fullName,
    description: "not listed",
    private: true,
    defaultBranch: "main",
    archived: false,
  };
}

function environment(id: string, name: string, repositories: string[]) {
  return {
    id,
    name,
    description: null,
    prebuildEnabled: false,
    createdAt: 1,
    updatedAt: 1,
    repositories: repositories.map((fullName) => {
      const [repoOwner, repoName] = fullName.split("/");
      return { repoOwner, repoName, repoId: 1, baseBranch: "main" };
    }),
  };
}

/**
 * A control plane serving the picker's routes: `/me/teams`; the installation's repositories
 * (`GET /repos`), by default every repository a team was granted; the workspace's own environments;
 * and per team, the repositories and environments its sessions can use.
 */
function catalog(options: {
  requireTeamOnCreate?: boolean;
  teams: ReturnType<typeof team>[];
  installation?: string[];
  workspaceEnvironments?: ReturnType<typeof environment>[];
  scopes?: Record<
    string,
    {
      repos: string[];
      environments?: ReturnType<typeof environment>[];
      teamHasRepositoryGrants?: boolean;
    }
  >;
}) {
  const scopes = options.scopes ?? {};
  const installation = options.installation ?? [
    ...new Set(Object.values(scopes).flatMap((scope) => scope.repos)),
  ];
  return fakeToolClient({
    get: (path, query) => {
      const params = (query ?? {}) as { teamId?: string; ownerTeamId?: string };
      if (path === "/me/teams") {
        return {
          requireTeamOnCreate: options.requireTeamOnCreate ?? false,
          capabilities: { canListAllTeams: false },
          teams: options.teams,
        };
      }
      if (params.teamId === undefined) {
        if (path === "/repos") return { repos: installation.map(repo), cached: true };
        if (path === "/environments" && params.ownerTeamId === "null") {
          return { environments: options.workspaceEnvironments ?? [] };
        }
        throw new Error(`unexpected ${path} ${JSON.stringify(query)}`);
      }
      const served = scopes[params.teamId];
      if (!served) throw new Error(`unexpected ${path} ${JSON.stringify(query)}`);
      if (path === "/repos") {
        return {
          repos: served.repos.map(repo),
          teamHasRepositoryGrants: served.teamHasRepositoryGrants ?? served.repos.length > 0,
          cached: true,
        };
      }
      return { environments: served.environments ?? [] };
    },
  });
}

/** Run list_session_targets and read its compact JSON answer. */
async function targets(
  client: ReturnType<typeof fakeToolClient>["client"],
  args: Record<string, unknown> = {}
) {
  const answer = await tool("list_session_targets").run(client, args);
  expect(typeof answer).toBe("string");
  // Compact: the answer's size is what decides whether a client can hold it.
  expect(answer).not.toContain("\n");
  return JSON.parse(answer as string);
}

describe("list_session_targets", () => {
  it("groups targets by the owner's active teams, as the picker scopes them, plus the no-team bucket", async () => {
    const { client, get } = catalog({
      teams: [
        team("team_web", { defaultEnvironmentId: "env_web" }),
        team("team_old", { archivedAt: 5 }),
        team("team_data"),
      ],
      installation: ["acme/web", "acme/api", "acme/warehouse", "acme/docs"],
      workspaceEnvironments: [environment("env_docs", "Docs", ["acme/docs"])],
      scopes: {
        team_web: {
          repos: ["acme/web", "acme/api"],
          environments: [environment("env_web", "Web stack", ["acme/web", "acme/api"])],
        },
        team_data: { repos: ["acme/warehouse"] },
      },
    });

    await expect(targets(client)).resolves.toEqual({
      requireTeamOnCreate: false,
      allRepositories: ["acme/web", "acme/api", "acme/warehouse", "acme/docs"],
      allRepositoryCount: 4,
      teams: [
        {
          id: "team_web",
          name: "Team team_web",
          defaultVisibility: "team",
          defaultEnvironmentId: "env_web",
          repositories: ["acme/web", "acme/api"],
          repositoryCount: 2,
          environments: [
            { id: "env_web", name: "Web stack", repositories: ["acme/web", "acme/api"] },
          ],
          environmentCount: 1,
        },
        {
          id: "team_data",
          name: "Team team_data",
          defaultVisibility: "team",
          defaultEnvironmentId: null,
          repositories: ["acme/warehouse"],
          repositoryCount: 1,
          environments: [],
          environmentCount: 0,
        },
      ],
      withoutTeam: {
        repositories: "all",
        environments: [{ id: "env_docs", name: "Docs", repositories: ["acme/docs"] }],
        environmentCount: 1,
      },
    });
    // Each team's catalog is the team's own; a session without a team uses only the workspace's
    // environments. The archived team is never read.
    expect(get).toHaveBeenCalledWith("/repos", { teamId: "team_web" });
    expect(get).toHaveBeenCalledWith("/environments", { teamId: "team_web" });
    expect(get).toHaveBeenCalledWith("/environments", { ownerTeamId: "null" });
    expect(get).not.toHaveBeenCalledWith("/repos", { teamId: "team_old" });
  });

  it("lists a team granted the whole installation as all, rather than every repository again", async () => {
    const installation = ["acme/web", "acme/api", "acme/docs"];
    const { client } = catalog({
      requireTeamOnCreate: true,
      teams: [team("team_all"), team("team_web")],
      installation,
      scopes: { team_all: { repos: installation }, team_web: { repos: ["acme/web"] } },
    });

    const result = await targets(client);
    expect(result.allRepositories).toEqual(installation);
    expect(result.teams[0]).toMatchObject({ id: "team_all", repositories: "all" });
    expect(result.teams[0]).not.toHaveProperty("repositoryCount");
    expect(result.teams[1]).toMatchObject({ repositories: ["acme/web"], repositoryCount: 1 });
    expect(result).not.toHaveProperty("withoutTeam");
  });

  it("lists a team's own repositories when the catalog changed between reads, though the counts match", async () => {
    // The whole read saw acme/a and acme/b; a refresh then replaced acme/b with acme/c before the
    // team read, which was granted everything.
    const { client } = catalog({
      requireTeamOnCreate: true,
      teams: [team("team_all")],
      installation: ["acme/a", "acme/b"],
      scopes: { team_all: { repos: ["acme/a", "acme/c"] } },
    });

    const result = await targets(client);
    expect(result.teams[0]).toMatchObject({
      repositories: ["acme/a", "acme/c"],
      repositoryCount: 2,
    });
    expect(result).not.toHaveProperty("allRepositories");
  });

  it("reads the whole catalog alone before the teams', so a cold cache is filled once", async () => {
    let release: () => void = () => {};
    const whole = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client: served } = catalog({
      teams: [team("team_web"), team("team_data")],
      scopes: { team_web: { repos: ["acme/web"] }, team_data: { repos: ["acme/data"] } },
    });
    const started: string[] = [];
    const { client } = fakeToolClient({
      get: async (path, query) => {
        started.push(`${path} ${JSON.stringify(query ?? null)}`);
        if (path === "/repos" && query === undefined) await whole;
        return served.get(path, query as Record<string, string>);
      },
    });

    const answer = targets(client);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(["/me/teams null", "/repos null"]);
    release();
    await expect(answer).resolves.toHaveProperty("teams");
    expect(started.length).toBeGreaterThan(2);
  });

  it("leaves out the no-team bucket where the workspace requires a team", async () => {
    const { client, get } = catalog({
      requireTeamOnCreate: true,
      teams: [team("team_web")],
      installation: ["acme/web", "acme/api"],
      scopes: { team_web: { repos: ["acme/web"] } },
    });

    const result = await targets(client);

    expect(result.requireTeamOnCreate).toBe(true);
    expect(result).not.toHaveProperty("withoutTeam");
    expect(result).not.toHaveProperty("allRepositories");
    expect(result.teams).toHaveLength(1);
    expect(get).not.toHaveBeenCalledWith("/environments", { ownerTeamId: "null" });
  });

  it("is one flat list for an owner in no team", async () => {
    const { client } = catalog({
      teams: [team("team_old", { archivedAt: 5 })],
      installation: ["acme/web"],
    });

    await expect(targets(client)).resolves.toEqual({
      requireTeamOnCreate: false,
      repositories: ["acme/web"],
      repositoryCount: 1,
      environments: [],
      environmentCount: 0,
    });
  });

  it("says why no session can be created where a team is required and the owner is in none", async () => {
    const { client, get } = catalog({ requireTeamOnCreate: true, teams: [] });

    await expect(tool("list_session_targets").run(client, {})).rejects.toThrow(
      /requires every new session to belong to a team, and the token's owner is not a member of any active team/
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("lists one team on request, and refuses a team the owner does not belong to", async () => {
    const { client, get } = catalog({
      teams: [team("team_web"), team("team_data"), team("team_old", { archivedAt: 5 })],
      installation: ["acme/web", "acme/data"],
      scopes: { team_web: { repos: ["acme/web"] } },
    });

    const result = await targets(client, { team_id: "team_web" });
    expect(result.teams.map((entry: { id: string }) => entry.id)).toEqual(["team_web"]);
    expect(result).not.toHaveProperty("withoutTeam");
    expect(get).not.toHaveBeenCalledWith("/repos", { teamId: "team_data" });

    for (const teamId of ["team_other", "team_old"]) {
      await expect(tool("list_session_targets").run(client, { team_id: teamId })).rejects.toThrow(
        `${teamId} is not an active team the token's owner belongs to`
      );
    }
  });

  it("narrows by search, cuts each list to the limit, and says what it cut", async () => {
    const { client } = catalog({
      teams: [team("team_web")],
      installation: ["acme/web", "acme/Web-admin", "acme/api", "acme/web-docs", "acme/other"],
      scopes: {
        team_web: {
          repos: ["acme/web", "acme/Web-admin", "acme/api", "acme/web-docs"],
          environments: [
            environment("env_1", "Web stack", ["acme/api"]),
            environment("env_2", "Backend", ["acme/web"]),
            environment("env_3", "Backend", ["acme/api"]),
          ],
        },
      },
      requireTeamOnCreate: true,
    });

    const narrowed = await targets(client, { search: "  WEB ", limit: 2 });

    expect(narrowed.teams[0]).toMatchObject({
      repositories: ["acme/web", "acme/Web-admin"],
      repositoryCount: 3,
      // By name, or by a repository the environment includes.
      environments: [
        { id: "env_1", name: "Web stack" },
        { id: "env_2", name: "Backend" },
      ],
      environmentCount: 2,
    });
    expect(narrowed.truncated).toMatch(/raise limit \(at most 200\)/);

    await expect(targets(client)).resolves.not.toHaveProperty("truncated");
  });

  it("stays well under a client's result limit for a worst-case catalog, and says so", async () => {
    // Ten teams, each granted its own 300 long-named repositories and 50 environments of 10
    // repositories, plus a 3,000-repository installation, all at the largest limit.
    const long = (team: number, index: number) =>
      `${"o".repeat(39)}/team-${team}-repository-${index}-${"n".repeat(60)}`;
    const scopes = Object.fromEntries(
      Array.from({ length: 10 }, (_, teamIndex) => {
        const repos = Array.from({ length: 300 }, (_, index) => long(teamIndex, index));
        return [
          `team_${teamIndex}`,
          {
            repos,
            environments: Array.from({ length: 50 }, (_, index) =>
              environment(`env_${teamIndex}_${index}`, `Environment ${index}`, repos.slice(0, 10))
            ),
          },
        ];
      })
    );
    const { client } = catalog({
      teams: Object.keys(scopes).map((id) => team(id)),
      scopes,
      workspaceEnvironments: scopes.team_0!.environments,
    });

    const answer = (await tool("list_session_targets").run(client, { limit: 200 })) as string;

    expect(answer.length).toBeLessThan(110_000);
    const result = JSON.parse(answer);
    expect(result.truncated).toMatch(/Narrow with search or team_id\.$/);
    expect(result.truncated).not.toMatch(/raise limit/);
    // Counts still say how many matched where a list was cut.
    expect(result.teams.at(-1).repositoryCount).toBe(300);
  });

  it("caps limit as the description states", async () => {
    const { client, get } = catalog({ teams: [] });
    await expect(tool("list_session_targets").run(client, { limit: 201 })).rejects.toThrow();
    await expect(tool("list_session_targets").run(client, { limit: 0 })).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it("says when a team has no repository grants, as the picker does", async () => {
    const { client } = catalog({
      requireTeamOnCreate: true,
      teams: [team("team_new")],
      installation: ["acme/web"],
      scopes: { team_new: { repos: [], teamHasRepositoryGrants: false } },
    });

    const result = await targets(client);
    expect(result.teams[0]).toMatchObject({
      repositories: [],
      note: "This team has no repository grants.",
    });
  });

  it("passes a refusal through, as the other tools do: a provider's 501, or what the token lacks", async () => {
    const unsupported = new ControlPlaneError(
      `GET /repos returned 501: {"error":"SCM provider 'gitlab' is not implemented in this deployment."}`,
      501
    );
    const { client: gitlab } = fakeToolClient({
      get: (path) => {
        if (path === "/me/teams") return { requireTeamOnCreate: false, teams: [] };
        throw unsupported;
      },
    });
    await expect(tool("list_session_targets").run(gitlab, {})).rejects.toBe(unsupported);

    const refusal = new ControlPlaneError(
      "GET /me/teams returned 403: {}\nThis token was not granted sessions.create",
      403
    );
    const { client } = fakeToolClient({
      get: () => {
        throw refusal;
      },
    });
    await expect(tool("list_session_targets").run(client, {})).rejects.toBe(refusal);
  });

  it("needs sessions.create beside the catalog reads, and asks for handing off work alongside", async () => {
    const { client } = fakeToolClient({});
    await expect(tool("list_session_targets").needs(client, {}, [])).resolves.toEqual({
      needed: ["sessions.create", "repositories.read", "environments.read"],
      lookUp: [],
      alongside: PERSONAL_ACCESS_TOKEN_HAND_OFF_PERMISSIONS,
    });
  });
});

describe("list_models", () => {
  const enabled = ["anthropic/claude-sonnet-4-6", "openai/gpt-5.5", "not-a-model"];

  it("lists the enabled models the harness can run, with their reasoning efforts", async () => {
    const { client, get } = fakeToolClient({
      get: () => ({ enabledModels: enabled, revision: 3 }),
    });

    const built = (await tool("list_models").run(client, {})) as {
      harness: string;
      models: { id: string; provider: string; reasoningEfforts?: string[] }[];
    };
    expect(get).toHaveBeenCalledWith("/model-preferences");
    expect(built.harness).toBe("opencode");
    expect(built.models.map((model) => model.id)).toEqual([
      "anthropic/claude-sonnet-4-6",
      "openai/gpt-5.5",
    ]);
    expect(built.models[0]).toMatchObject({
      name: "Claude Sonnet 4.6",
      provider: "Anthropic",
      reasoningEfforts: ["low", "medium", "high", "max"],
      defaultReasoningEffort: "high",
    });

    // Efforts are the harness's: Codex never offers the API's no-reasoning mode.
    const codex = (await tool("list_models").run(client, { harness: "codex" })) as {
      models: { id: string; reasoningEfforts?: string[] }[];
    };
    expect(codex.models.map((model) => model.id)).toEqual(["openai/gpt-5.5"]);
    expect(codex.models[0]?.reasoningEfforts).toEqual(
      getHarnessReasoningConfig("codex", "openai/gpt-5.5")?.efforts
    );
    expect(codex.models[0]?.reasoningEfforts).not.toContain("none");

    const claude = (await tool("list_models").run(client, { harness: "claude" })) as {
      models: { id: string }[];
    };
    expect(claude.models.map((model) => model.id)).toEqual(["anthropic/claude-sonnet-4-6"]);
  });

  it("falls back to the default models for an empty list, as the picker does", async () => {
    const { client } = fakeToolClient({ get: () => ({ enabledModels: [] }) });
    const result = (await tool("list_models").run(client, {})) as { models: { id: string }[] };
    expect(result.models.map((model) => model.id)).toEqual(DEFAULT_ENABLED_MODELS);
  });

  it("says when no enabled model can run on the harness", async () => {
    const { client } = fakeToolClient({
      get: () => ({ enabledModels: ["anthropic/claude-sonnet-4-6"] }),
    });
    await expect(tool("list_models").run(client, { harness: "codex" })).resolves.toEqual({
      harness: "codex",
      models: [],
      note: "No enabled models can run on Codex.",
    });
  });

  it("passes a provider's 501 through, as the other tools do", async () => {
    const unsupported = new ControlPlaneError("GET /model-preferences returned 501: {}", 501);
    const { client } = fakeToolClient({
      get: () => {
        throw unsupported;
      },
    });
    await expect(tool("list_models").run(client, {})).rejects.toBe(unsupported);
  });

  it("needs sessions.create", async () => {
    const { client } = fakeToolClient({});
    await expect(tool("list_models").needs(client, {}, [])).resolves.toEqual({
      needed: ["sessions.create"],
      lookUp: [],
      alongside: PERSONAL_ACCESS_TOKEN_HAND_OFF_PERMISSIONS,
    });
  });
});
