/**
 * The reads the new-session picker makes, with a personal access token and without one, through the
 * deployed Worker against real D1: teams and the model list, which every browser user reads and a
 * token reads only with sessions.create, and the repository and environment catalogs, which a token
 * reads with their own read permissions. Then the discovery tools over `/mcp`, which call them.
 */

import { createExecutionContext, env } from "cloudflare:test";
import { MCP_AUTHORIZATION_HEADER } from "@open-inspect/shared/service-auth";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthorizationService } from "../../src/authorization/service";
import { EnvironmentStore } from "../../src/db/environments";
import { TeamMembershipStore } from "../../src/db/team-memberships";
import { TeamRepositoryGrantStore } from "../../src/db/team-repository-grants";
import { TeamSettingsStore } from "../../src/db/team-settings";
import { TeamStore } from "../../src/db/teams";
import { REPOS_CACHE_KEY, reposCacheIdentity } from "../../src/repos/cache";
import { cleanD1Tables } from "./cleanup";
import { routeRequest, seedActiveUser, serviceFetch, serviceRequestHeaders } from "./helpers";
import {
  ADMIN,
  BASE,
  expectRefusal,
  issueToken,
  OTHER,
  OWNER,
  seedTokenOwners,
  withToken,
} from "./personal-access-token-helpers";

const VIEWER = "66666666666666666666666666666666";
const TARGET_READS = ["sessions.create", "repositories.read", "environments.read"] as const;

const repos = [1, 2].map((id) => ({
  id,
  owner: "acme",
  name: `repo-${id}`,
  fullName: `acme/repo-${id}`,
  description: null,
  private: true,
  archived: false,
  defaultBranch: "main",
}));

let teamId: string;
let otherTeamId: string;

/** One environment with one repository, owned by `ownerTeamId` (null for the workspace). */
async function seedEnvironment(id: string, ownerTeamId: string | null, repo: "repo-1" | "repo-2") {
  await new EnvironmentStore(env.DB).create(
    {
      id,
      owner_team_id: ownerTeamId,
      name: id,
      description: null,
      prebuild_enabled: 0,
      channel_associations: null,
      created_at: 1,
      updated_at: 1,
    },
    [
      {
        position: 0,
        repo_owner: "acme",
        repo_name: repo,
        repo_id: Number(repo.slice("repo-".length)),
        base_branch: "main",
      },
    ]
  );
}

/**
 * OWNER belongs to Web, granted repo-1, with its own environment; OTHER belongs to Data. The
 * workspace has one environment of its own, and the installation two repositories.
 */
beforeEach(async () => {
  await seedTokenOwners();
  await seedActiveUser(VIEWER);
  await env.DB.prepare(
    "UPDATE user_role_assignments SET role_id = 'role_builtin_viewer' WHERE user_id = ?"
  )
    .bind(VIEWER)
    .run();
  const teams = new TeamStore(env.DB);
  teamId = (await teams.create({ slug: "web", name: "Web", joinPolicy: "invite_only" })).id;
  otherTeamId = (await teams.create({ slug: "data", name: "Data", joinPolicy: "invite_only" })).id;
  const memberships = new TeamMembershipStore(env.DB);
  await memberships.add(teamId, OWNER);
  await memberships.add(teamId, VIEWER);
  await memberships.add(otherTeamId, OTHER);
  await new TeamRepositoryGrantStore(env.DB).add(teamId, {
    kind: "repository",
    repoExternalId: 1,
    owner: "acme",
    name: "repo-1",
  });
  await seedEnvironment("env_web", teamId, "repo-1");
  await seedEnvironment("env_workspace", null, "repo-2");
  await env.REPOS_CACHE.put(
    REPOS_CACHE_KEY,
    JSON.stringify({
      repos,
      cachedAt: "2026-10-01T00:00:00.000Z",
      freshUntil: Date.now() + 60_000,
      scmIdentity: await reposCacheIdentity(env),
    })
  );
});
afterEach(async () => {
  await env.REPOS_CACHE.delete(REPOS_CACHE_KEY);
  await cleanD1Tables();
});

describe("discovery reads for a browser user", () => {
  it("serves teams and the model list to a viewer, who cannot create sessions", async () => {
    // Signing in assigns the viewer role; the routes must not ask for what it lacks.
    const as = { userId: VIEWER, role: "viewer" } as const;
    const teams = await serviceFetch(`${BASE}/me/teams`, { as });
    const { permissions } = await new AuthorizationService(env.DB).getEffectiveAuthorization(
      VIEWER
    );
    expect(permissions).not.toContain("sessions.create");

    expect(teams.status).toBe(200);
    const body = await teams.json<{ teams: { id: string; role: string }[] }>();
    expect(body.teams).toEqual([expect.objectContaining({ id: teamId, role: "member" })]);

    const models = await serviceFetch(`${BASE}/model-preferences`, { as });
    expect(models.status).toBe(200);
    await expect(models.json()).resolves.toMatchObject({ enabledModels: expect.any(Array) });
  });

  it("serves them to a member as before", async () => {
    const as = { userId: OWNER, role: "member" } as const;
    expect((await serviceFetch(`${BASE}/me/teams`, { as })).status).toBe(200);
    expect((await serviceFetch(`${BASE}/model-preferences`, { as })).status).toBe(200);
  });
});

describe("teams and the model list with a token", () => {
  it("are refused without sessions.create, naming it", async () => {
    const reader = await issueToken(OWNER, ["sessions.read", ...TARGET_READS.slice(1)]);
    for (const path of ["/me/teams", "/model-preferences"]) {
      const response = await withToken(reader, path);
      expect(response.status, path).toBe(403);
      await expect(response.json(), path).resolves.toMatchObject({
        code: "permission_required",
        permission: "sessions.create",
      });
    }
  });

  it("are served with sessions.create, as the token's owner", async () => {
    const creator = await issueToken(OWNER, ["sessions.create"]);

    const teams = await withToken(creator, "/me/teams");
    expect(teams.status).toBe(200);
    const body = await teams.json<{ teams: { id: string }[]; requireTeamOnCreate: boolean }>();
    expect(body.teams.map((team) => team.id)).toEqual([teamId]);
    expect(body.requireTeamOnCreate).toBe(false);

    const models = await withToken(creator, "/model-preferences");
    expect(models.status).toBe(200);
    await expect(models.json()).resolves.toMatchObject({ enabledModels: expect.any(Array) });
  });

  it("report no team capability a token cannot act on, while the browser keeps them", async () => {
    const led = (
      await new TeamStore(env.DB).create({ slug: "led", name: "Led", joinPolicy: "open" })
    ).id;
    await new TeamMembershipStore(env.DB).add(led, OWNER, "lead");
    type MeTeams = {
      capabilities: { canListAllTeams: boolean };
      teams: { id: string; capabilities: Record<string, boolean> }[];
    };
    const capabilitiesOf = (body: MeTeams) =>
      body.teams.find((team) => team.id === led)!.capabilities;
    // The sole lead cannot leave, so canLeave is false for the browser too; it is not listed here.
    const managing = [
      "canEditMetadata",
      "canManageMembers",
      "canManageRepositories",
      "canManageBindings",
      "canManageAutomations",
      "canManageEnvironments",
      "canManageSecrets",
      "canArchive",
    ];

    const browser = capabilitiesOf(
      await (
        await serviceFetch(`${BASE}/me/teams`, { as: { userId: OWNER, role: "member" } })
      ).json<MeTeams>()
    );
    for (const capability of managing) expect(browser[capability], capability).toBe(true);

    const token = await issueToken(OWNER, ["sessions.create", "environments.read"]);
    const viaToken = capabilitiesOf(await (await withToken(token, "/me/teams")).json<MeTeams>());
    for (const capability of [...managing, "canJoin", "canLeave"]) {
      expect(viaToken[capability], capability).toBe(false);
    }
    // Reads stay, gated on the grant: environments through GET /environments, not sessions.
    expect(viaToken.canReadTeamEnvironments).toBe(true);
    expect(viaToken.canReadTeamSessions).toBe(false);
    // The browser reads a team's repositories through its own route, on membership alone. A
    // token reads them through GET /repos, so only with repositories.read.
    expect(browser.canReadTeamRepositories).toBe(true);
    expect(viaToken.canReadTeamRepositories).toBe(false);
    const repositoryReader = await issueToken(OWNER, ["sessions.create", "repositories.read"]);
    expect(
      capabilitiesOf(await (await withToken(repositoryReader, "/me/teams")).json<MeTeams>())
        .canReadTeamRepositories
    ).toBe(true);

    // Listing every team's sessions is GET /sessions?scope=all, which needs sessions.read: an
    // administrator's browser always holds it, an administrator's token only if granted it.
    const adminBrowser = await (
      await serviceFetch(`${BASE}/me/teams`, { as: { userId: ADMIN, role: "administrator" } })
    ).json<MeTeams>();
    const adminCreator = await (
      await withToken(await issueToken(ADMIN, ["sessions.create"]), "/me/teams")
    ).json<MeTeams>();
    const adminReader = await (
      await withToken(await issueToken(ADMIN, ["sessions.create", "sessions.read"]), "/me/teams")
    ).json<MeTeams>();
    expect(adminBrowser.capabilities.canListAllTeams).toBe(true);
    expect(adminCreator.capabilities.canListAllTeams).toBe(false);
    expect(adminReader.capabilities.canListAllTeams).toBe(true);
  });

  it("are refused when the owner does not hold sessions.create, though the token was granted it", async () => {
    const token = await issueToken(VIEWER, ["sessions.create"]);
    for (const path of ["/me/teams", "/model-preferences"]) {
      await expectRefusal(await withToken(token, path), 403, "permission_required");
    }
  });
});

describe("the catalogs with a token", () => {
  it("are served only with their own read permission", async () => {
    const creator = await issueToken(OWNER, ["sessions.create"]);
    const reposRefused = await withToken(creator, "/repos");
    expect(reposRefused.status).toBe(403);
    await expect(reposRefused.json()).resolves.toMatchObject({
      permission: "repositories.read",
    });
    const environmentsRefused = await withToken(creator, "/environments");
    expect(environmentsRefused.status).toBe(403);
    await expect(environmentsRefused.json()).resolves.toMatchObject({
      permission: "environments.read",
    });

    const reader = await issueToken(OWNER, ["repositories.read", "environments.read"]);
    const listed = await withToken(reader, "/repos");
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toMatchObject({ repos });
    const environments = await withToken(reader, "/environments");
    expect(environments.status).toBe(200);
    const { environments: rows } = await environments.json<{ environments: { id: string }[] }>();
    expect(rows.map((row) => row.id).sort()).toEqual(["env_web", "env_workspace"]);
  });

  it("scope to a team the owner belongs to, as the picker asks, and hide one they do not", async () => {
    const reader = await issueToken(OWNER, ["repositories.read", "environments.read"]);

    const teamRepos = await withToken(reader, `/repos?teamId=${teamId}`);
    expect(teamRepos.status).toBe(200);
    await expect(teamRepos.json()).resolves.toMatchObject({
      repos: [repos[0]],
      teamHasRepositoryGrants: true,
    });
    const teamEnvironments = await withToken(reader, `/environments?teamId=${teamId}`);
    const { environments } = await teamEnvironments.json<{ environments: { id: string }[] }>();
    // The team's own environment; the workspace's needs repo-2, which the team was not granted.
    expect(environments.map((row) => row.id)).toEqual(["env_web"]);
    const workspaceOnly = await withToken(reader, "/environments?ownerTeamId=null");
    const { environments: workspace } = await workspaceOnly.json<{
      environments: { id: string }[];
    }>();
    expect(workspace.map((row) => row.id)).toEqual(["env_workspace"]);

    for (const path of [`/repos?teamId=${otherTeamId}`, `/environments?teamId=${otherTeamId}`]) {
      expect((await withToken(reader, path)).status, path).toBe(404);
    }
  });
});

/** A real MCP client on `/mcp`, forwarded to `/internal/mcp` with `token`, against a Worker with the given bindings. */
async function connect(token: string, bindings: typeof env = env): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/internal/mcp`), {
    fetch: async (url, init) => {
      const target = new URL(url);
      const headers = new Headers(init?.headers);
      const authorization = headers.get("Authorization");
      headers.delete("Authorization");
      if (authorization !== null) {
        headers.set(MCP_AUTHORIZATION_HEADER, authorization);
      }
      const body = typeof init?.body === "string" ? init.body : undefined;
      const signed = await serviceRequestHeaders(target.toString(), {
        service: "web",
        method: init?.method ?? "GET",
        body,
      });
      for (const [name, value] of Object.entries(signed)) {
        headers.set(name, value);
      }
      return routeRequest(
        new Request(target.toString(), { ...init, headers, signal: undefined }),
        bindings,
        createExecutionContext()
      );
    },
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "integration", version: "0" });
  await client.connect(transport);
  return client;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const [first] = result.content as { type: string; text: string }[];
  return first?.text ?? "";
}

describe("the discovery tools over /mcp", () => {
  it("list the owner's teams with their targets, and what a session without a team can use", async () => {
    const client = await connect(await issueToken(OWNER, [...TARGET_READS]));

    const result = await client.callTool({ name: "list_session_targets", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result))).toEqual({
      requireTeamOnCreate: false,
      allRepositories: ["acme/repo-1", "acme/repo-2"],
      allRepositoryCount: 2,
      teams: [
        {
          id: teamId,
          name: "Web",
          defaultVisibility: expect.any(String),
          defaultEnvironmentId: null,
          repositories: ["acme/repo-1"],
          repositoryCount: 1,
          environments: [{ id: "env_web", name: "env_web", repositories: ["acme/repo-1"] }],
          environmentCount: 1,
        },
      ],
      withoutTeam: {
        repositories: "all",
        environments: [
          { id: "env_workspace", name: "env_workspace", repositories: ["acme/repo-2"] },
        ],
        environmentCount: 1,
      },
    });
    await client.close();
  });

  it("leave out what a session without a team can use where the workspace requires a team", async () => {
    await new TeamSettingsStore(env.DB).set({ requireTeamOnCreate: true });
    const client = await connect(await issueToken(OWNER, [...TARGET_READS]));
    const result = JSON.parse(
      textOf(await client.callTool({ name: "list_session_targets", arguments: {} }))
    );
    expect(result.requireTeamOnCreate).toBe(true);
    expect(result).not.toHaveProperty("withoutTeam");

    // An owner in no team, even an administrator, is told why they cannot create a session.
    const outsider = await connect(await issueToken(ADMIN, [...TARGET_READS]));
    const refused = await outsider.callTool({ name: "list_session_targets", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("requires every new session to belong to a team");
    await client.close();
    await outsider.close();
  });

  it("list the enabled models", async () => {
    const client = await connect(await issueToken(OWNER, ["sessions.create"]));
    const result = await client.callTool({ name: "list_models", arguments: {} });
    expect(result.isError).toBeFalsy();
    const { harness, models } = JSON.parse(textOf(result));
    expect(harness).toBe("opencode");
    expect(models.length).toBeGreaterThan(0);
    await client.close();
  });

  it("name sessions.create to a token without it", async () => {
    const client = await connect(
      await issueToken(OWNER, ["sessions.read", ...TARGET_READS.slice(1)])
    );
    for (const name of ["list_session_targets", "list_models"]) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toContain("This token was not granted sessions.create");
    }
    await client.close();
  });

  it("pass a GitLab deployment's refusal through, as the other tools do", async () => {
    const client = await connect(await issueToken(OWNER, [...TARGET_READS]), {
      ...env,
      SCM_PROVIDER: "gitlab",
    });
    const targets = await client.callTool({ name: "list_session_targets", arguments: {} });
    expect(targets.isError).toBe(true);
    expect(textOf(targets)).toContain("GET /repos returned 501");
    expect(textOf(targets)).toContain("SCM provider 'gitlab' is not implemented");
    const models = await client.callTool({ name: "list_models", arguments: {} });
    expect(models.isError).toBe(true);
    expect(textOf(models)).toContain("GET /model-preferences returned 501");
    await client.close();
  });
});
