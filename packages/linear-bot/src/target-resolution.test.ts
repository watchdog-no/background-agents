import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoConfig } from "@open-inspect/shared/types/repository-catalog";
import { resolveSessionTarget } from "./target-resolution";
import { classifyRepo } from "./classifier";
import { getAvailableRepos } from "./classifier/repos";
import { emitAgentActivity, getRepoSuggestions } from "./utils/linear-client";
import { createFakeKV, makeLinearBotEnv } from "./test-helpers";
import type { LinearApiClient } from "./utils/linear-client";

vi.mock("./classifier", () => ({ classifyRepo: vi.fn() }));
vi.mock("./classifier/repos", () => ({ getAvailableRepos: vi.fn() }));
vi.mock("./utils/linear-client", () => ({
  emitAgentActivity: vi.fn(async () => true),
  getRepoSuggestions: vi.fn(async () => []),
}));
vi.mock("./kv-store", () => ({
  getProjectRepoMapping: vi.fn(async () => ({})),
  getTeamRepoMapping: vi.fn(async () => ({})),
}));

function repo(name: string): RepoConfig {
  return {
    id: `acme/${name}`,
    owner: "acme",
    name,
    fullName: `acme/${name}`,
    displayName: name,
    description: `${name} service`,
    defaultBranch: "main",
    private: false,
  };
}

const repos = [repo("alpha"), repo("beta")];

async function resolve() {
  const { kv } = createFakeKV();
  return resolveSessionTarget({
    env: makeLinearBotEnv(kv),
    client: {} as LinearApiClient,
    agentSessionId: "agent-session-1",
    issue: {
      id: "issue-1",
      identifier: "ENG-1",
      title: "Fix the login bug",
      url: "https://linear.app/acme/issue/ENG-1",
      team: { id: "team-1", key: "ENG", name: "Engineering" },
    },
    labelNames: [],
    projectInfo: null,
    comment: null,
    traceId: "trace-1",
    scope: { linearTeamId: "team-1" },
    teamId: null,
  });
}

function emittedActivities() {
  return vi.mocked(emitAgentActivity).mock.calls.map(([, , content]) => content);
}

describe("resolveSessionTarget classification fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(getAvailableRepos).mockResolvedValue(repos);
    vi.mocked(getRepoSuggestions).mockResolvedValue([]);
  });

  it("emits the thought before classifying and adds the admin notice to the elicitation", async () => {
    vi.mocked(classifyRepo).mockImplementation(async () => {
      expect(emittedActivities()).toEqual([
        { type: "thought", body: "Classifying repository using AI..." },
      ]);
      return {
        repo: null,
        confidence: "low",
        reasoning: "Could not classify repository automatically.",
        alternatives: repos,
        needsClarification: true,
        adminNotice: "Classification is not configured. Pick a classification model.",
      };
    });

    await expect(resolve()).resolves.toBeNull();

    const elicitation = emittedActivities()[1];
    expect(elicitation.type).toBe("elicitation");
    expect(String(elicitation.body)).toContain("- **acme/alpha**: alpha service");
    expect(
      String(elicitation.body).endsWith(
        "\n\n**Admin notice:** Classification is not configured. Pick a classification model."
      )
    ).toBe(true);
  });

  it("omits the admin notice when classification failed for another reason", async () => {
    vi.mocked(classifyRepo).mockResolvedValue({
      repo: null,
      confidence: "low",
      reasoning: "Could not classify repository automatically.",
      alternatives: repos,
      needsClarification: true,
    });

    await expect(resolve()).resolves.toBeNull();

    const elicitation = emittedActivities()[1];
    expect(elicitation.type).toBe("elicitation");
    expect(String(elicitation.body)).not.toContain("Admin notice");
  });
});
