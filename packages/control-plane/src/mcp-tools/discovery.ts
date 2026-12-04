/**
 * Discovery tools: where a new session can go, and which models it can run.
 *
 * They read the routes the web app's new-session picker reads, and group the answers as the picker
 * does. A session that belongs to a team launches only with what the team was granted, and only
 * its members create it, so targets come per team: the teams from `GET /me/teams`, each with
 * `GET /repos?teamId=` and `GET /environments?teamId=`, plus what a session without a team can use
 * (every repository, and the workspace's own environments) unless the workspace requires a team.
 *
 * A token reaches the team and model lists only with `sessions.create`: it reads them to choose
 * where a new session goes, so both tools ask for it. A client signed in with OAuth that is asked to
 * step up for either is asked for what starting the session takes too, so finding a target and
 * starting there take one sign-in.
 */

import {
  DEFAULT_HARNESS,
  getHarnessLabel,
  getHarnessReasoningConfig,
  harnessIdSchema,
  harnessSupportsModel,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  DEFAULT_ENABLED_MODELS,
  MODEL_OPTIONS,
  normalizeValidModels,
} from "@open-inspect/shared/models";
import { environmentSchema } from "@open-inspect/shared/types/environments";
import { PERSONAL_ACCESS_TOKEN_HAND_OFF_PERMISSIONS } from "@open-inspect/shared/types/personal-access-tokens";
import { installationRepositorySchema } from "@open-inspect/shared/types/repository-catalog";
import { meTeamsResponseSchema, teamResponseSchema } from "@open-inspect/shared/types/teams";
import { z } from "zod";
import type { ControlPlaneClient } from "./client";
import { defineTool, parseResponse, type ToolDefinition } from "./definition";

/**
 * How many repositories, and how many environments, one call lists in each list by default, and at
 * most. A team granted the whole installation can reach thousands of repositories; `search` and
 * `team_id` narrow a list instead.
 */
const DEFAULT_TARGET_LIMIT = 50;
const MAX_TARGET_LIMIT = 200;

/**
 * The most characters of list entries one answer holds, across every list. Clients cap a tool
 * result (claude.ai at about 150,000 characters), and one too long to hold is no answer at all, so
 * this leaves room for the teams themselves.
 */
const MAX_TARGET_ENTRY_CHARS = 100_000;

/**
 * The control plane's answers, projected onto what these tools read. Unknown keys are stripped
 * rather than refused, as the other tools do, since a client may talk to a newer deployment.
 */
const teamsSchema = z
  .object({
    requireTeamOnCreate: meTeamsResponseSchema.shape.requireTeamOnCreate,
    teams: z.array(
      teamResponseSchema
        .pick({
          id: true,
          name: true,
          defaultVisibility: true,
          defaultEnvironmentId: true,
          archivedAt: true,
        })
        .strip()
    ),
  })
  .strip();

const reposSchema = z
  .object({
    repos: z.array(installationRepositorySchema.pick({ owner: true, name: true }).strip()),
    teamHasRepositoryGrants: z.boolean().optional(),
  })
  .strip();

const environmentsSchema = z
  .object({
    environments: z.array(
      environmentSchema
        .pick({ id: true, name: true })
        .extend({
          repositories: z.array(z.object({ repoOwner: z.string(), repoName: z.string() }).strip()),
        })
        .strip()
    ),
  })
  .strip();

const modelPreferencesSchema = z.object({ enabledModels: z.array(z.string()) }).strip();

interface EnvironmentTarget {
  id: string;
  name: string;
  repositories: string[];
}

async function readRepositories(client: ControlPlaneClient, teamId?: string) {
  const body = parseResponse(
    reposSchema,
    await client.get("/repos", teamId === undefined ? undefined : { teamId }),
    "repository list"
  );
  return {
    fullNames: body.repos.map((repo) => `${repo.owner}/${repo.name}`),
    granted: body.teamHasRepositoryGrants,
  };
}

async function readEnvironments(
  client: ControlPlaneClient,
  scope: { teamId: string } | { ownerTeamId: "null" }
): Promise<EnvironmentTarget[]> {
  const body = parseResponse(
    environmentsSchema,
    await client.get("/environments", scope),
    "environment list"
  );
  return body.environments.map((environment) => ({
    id: environment.id,
    name: environment.name,
    repositories: environment.repositories.map(
      (repository) => `${repository.repoOwner}/${repository.repoName}`
    ),
  }));
}

/**
 * Cuts the answer's lists: each to `limit`, and all of them together to MAX_TARGET_ENTRY_CHARS,
 * filled in the order the answer lists them. Records which cut applied, so the answer can say how
 * to see more.
 */
class TargetLists {
  private remaining = MAX_TARGET_ENTRY_CHARS;
  cutToLimit = false;
  cutToSize = false;

  constructor(
    private readonly search: string | undefined,
    private readonly limit: number
  ) {}

  /** Whether a repository, or an environment by its name or repositories, matches the search. */
  private matches(values: readonly string[]): boolean {
    const needle = this.search?.toLowerCase();
    return needle === undefined || values.some((value) => value.toLowerCase().includes(needle));
  }

  repositories(fullNames: readonly string[]) {
    const matched = fullNames.filter((fullName) => this.matches([fullName]));
    return { repositories: this.take(matched), repositoryCount: matched.length };
  }

  environments(environments: readonly EnvironmentTarget[]) {
    const matched = environments.filter((environment) =>
      this.matches([environment.name, ...environment.repositories])
    );
    return { environments: this.take(matched), environmentCount: matched.length };
  }

  private take<T>(items: readonly T[]): T[] {
    const taken: T[] = [];
    for (const item of items.slice(0, this.limit)) {
      // An entry costs its JSON and the comma after it.
      const size = JSON.stringify(item).length + 1;
      if (size > this.remaining) {
        this.cutToSize = true;
        return taken;
      }
      this.remaining -= size;
      taken.push(item);
    }
    if (items.length > this.limit) this.cutToLimit = true;
    return taken;
  }

  /** A note when any list was cut, so a short list is not read as everything there is. */
  note() {
    if (!this.cutToLimit && !this.cutToSize) return {};
    return {
      truncated:
        "Some lists are cut short; repositoryCount and environmentCount say how many matched. " +
        "Narrow with search or team_id" +
        (this.cutToSize ? "." : `, or raise limit (at most ${MAX_TARGET_LIMIT}).`),
    };
  }
}

/** The models enabled for the workspace that `harness` can run, in the picker's order. */
function modelsFor(harness: HarnessId, enabledModels: readonly string[]) {
  const normalized = normalizeValidModels(enabledModels);
  // An empty list is never stored; the picker shows the defaults for it, as does this.
  const enabled = new Set<string>(normalized.length > 0 ? normalized : DEFAULT_ENABLED_MODELS);
  return MODEL_OPTIONS.flatMap((group) =>
    group.models
      .filter((model) => enabled.has(model.id) && harnessSupportsModel(harness, model.id))
      .map((model) => {
        const reasoning = getHarnessReasoningConfig(harness, model.id);
        return {
          id: model.id,
          name: model.name,
          provider: group.category,
          description: model.description,
          ...(reasoning
            ? { reasoningEfforts: reasoning.efforts, defaultReasoningEffort: reasoning.default }
            : {}),
        };
      })
  );
}

export const DISCOVERY_TOOLS: ToolDefinition[] = [
  defineTool({
    name: "list_session_targets",
    scopes: ["sessions.create", "repositories.read", "environments.read"],
    askAlongside: PERSONAL_ACCESS_TOKEN_HAND_OFF_PERMISSIONS,
    title: "List where a session can start",
    readOnly: true,
    description:
      "List where a new session can start, as the web app's new-session picker offers it: each " +
      "team the token's owner belongs to, with the repositories and environments that team's " +
      "sessions can use, and, unless the workspace requires a team, the repositories and " +
      "environments a session without a team can use (withoutTeam). A team granted every " +
      'repository lists them as "all", meaning the allRepositories list. An owner in no team ' +
      "gets one flat list. Call before create_session, and pass a team's id as team_id with one " +
      "of its repositories (split owner/name at the last /, as repo_owner and repo_name) or " +
      "environments (environment_id); a team's sessions may use only what it was granted. Lists " +
      "are cut short, with counts of how many matched; narrow with search or team_id.",
    inputSchema: {
      team_id: z
        .string()
        .min(1)
        .optional()
        .describe("Only this team (team_…), one the token's owner belongs to"),
      search: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Only repositories whose owner/name contains this, ignoring case, and environments " +
            "whose name or repositories do"
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_TARGET_LIMIT)
        .optional()
        .describe(
          `Most entries in each list of repositories or environments. Defaults to ${DEFAULT_TARGET_LIMIT}.`
        ),
    },
    run: async (client, args) => {
      const lists = new TargetLists(args.search, args.limit ?? DEFAULT_TARGET_LIMIT);
      const membership = parseResponse(teamsSchema, await client.get("/me/teams"), "team list");
      const { requireTeamOnCreate } = membership;
      // Archived teams accept no new sessions, so the picker leaves them out too.
      const active = membership.teams.filter((team) => team.archivedAt === null);
      const teams =
        args.team_id === undefined
          ? active
          : active.filter((candidate) => candidate.id === args.team_id);
      if (args.team_id !== undefined && teams.length === 0) {
        throw new Error(
          `${args.team_id} is not an active team the token's owner belongs to, and only ` +
            "members create a team's sessions. Call list_session_targets without team_id to " +
            "see the owner's teams."
        );
      }
      if (teams.length === 0 && requireTeamOnCreate) {
        throw new Error(
          "This workspace requires every new session to belong to a team, and the token's " +
            "owner is not a member of any active team, so they cannot create a session yet. " +
            "A team lead or workspace administrator can add them to a team under Settings > Teams."
        );
      }
      const withoutTeam = args.team_id === undefined && !requireTeamOnCreate;

      // The whole catalog first, alone: a cold repository cache is filled by this one read rather
      // than by every team's at once. It also shows which teams were granted all of it.
      const all = await readRepositories(client);
      const [teamCatalogs, workspaceEnvironments] = await Promise.all([
        Promise.all(
          teams.map((team) =>
            Promise.all([
              readRepositories(client, team.id),
              readEnvironments(client, { teamId: team.id }),
            ])
          )
        ),
        withoutTeam ? readEnvironments(client, { ownerTeamId: "null" }) : null,
      ]);

      // Compact: the answer's size is what decides whether a client can hold it.
      if (teams.length === 0) {
        return JSON.stringify({
          requireTeamOnCreate,
          ...lists.repositories(all.fullNames),
          ...lists.environments(workspaceEnvironments ?? []),
          ...lists.note(),
        });
      }

      // A team whose catalog is exactly the whole installation's lists "all" rather than the same
      // repositories again. Each read takes the cache as it stands then, and a refresh between
      // them can change it, so the names are compared, not just how many there are.
      const allNames = new Set(all.fullNames);
      const grantedAll = teamCatalogs.map(
        ([repositories]) =>
          allNames.size > 0 &&
          repositories.granted !== false &&
          new Set(repositories.fullNames).size === allNames.size &&
          repositories.fullNames.every((fullName) => allNames.has(fullName))
      );
      const allRepositories =
        withoutTeam || grantedAll.some(Boolean) ? lists.repositories(all.fullNames) : null;
      const teamTargets = teams.map((team, index) => {
        const [repositories, environments] = teamCatalogs[index]!;
        return {
          id: team.id,
          name: team.name,
          defaultVisibility: team.defaultVisibility,
          defaultEnvironmentId: team.defaultEnvironmentId,
          ...(grantedAll[index]
            ? { repositories: "all" as const }
            : lists.repositories(repositories.fullNames)),
          ...lists.environments(environments),
          // As the picker says it: a team without grants launches no repository at all.
          ...(repositories.granted === false
            ? { note: "This team has no repository grants." }
            : {}),
        };
      });
      return JSON.stringify({
        requireTeamOnCreate,
        ...(allRepositories
          ? {
              allRepositories: allRepositories.repositories,
              allRepositoryCount: allRepositories.repositoryCount,
            }
          : {}),
        teams: teamTargets,
        ...(workspaceEnvironments
          ? {
              withoutTeam: {
                repositories: "all" as const,
                ...lists.environments(workspaceEnvironments),
              },
            }
          : {}),
        ...lists.note(),
      });
    },
  }),
  defineTool({
    name: "list_models",
    scopes: ["sessions.create"],
    askAlongside: PERSONAL_ACCESS_TOKEN_HAND_OFF_PERMISSIONS,
    title: "List the models a session can use",
    readOnly: true,
    description:
      "List the models a new session can use: those enabled for the workspace that the harness " +
      "can run, with each model's provider and the reasoning efforts it takes. Pass a model's " +
      "id as create_session's model, and one of its reasoningEfforts as reasoning_effort, with " +
      "the same harness. Without a model, a session uses the deployment's default.",
    inputSchema: {
      harness: harnessIdSchema
        .optional()
        .describe(
          "Agent harness the session will use. Defaults to the installation's built-in harness."
        ),
    },
    run: async (client, args) => {
      const harness = args.harness ?? DEFAULT_HARNESS;
      const { enabledModels } = parseResponse(
        modelPreferencesSchema,
        await client.get("/model-preferences"),
        "model list"
      );
      const models = modelsFor(harness, enabledModels);
      return {
        harness,
        models,
        // As the picker says it, rather than an empty list the model might take for an error.
        ...(models.length === 0
          ? { note: `No enabled models can run on ${getHarnessLabel(harness)}.` }
          : {}),
      };
    },
  }),
];
