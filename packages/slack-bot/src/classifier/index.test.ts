import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Environment } from "@open-inspect/shared/types/environments";
import type { RepoConfig } from "@open-inspect/shared/types/repository-catalog";
import type { Env } from "../types";
import {
  CLASSIFICATION_ROUTE_TIMEOUT_MS,
  CLASSIFY_CONFIGURATION_ERROR_CODES,
  type ClassifyErrorCode,
} from "@open-inspect/shared/classification";
import { ACTOR_HEADER, SERVICE_HEADER } from "@open-inspect/shared/service-auth";

const {
  mockControlPlaneFetch,
  mockGetAvailableRepos,
  mockBuildRepoDescriptions,
  mockGetRoutingRules,
  mockGetAvailableEnvironments,
} = vi.hoisted(() => ({
  mockControlPlaneFetch: vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(),
  mockGetAvailableRepos: vi.fn(),
  mockBuildRepoDescriptions: vi.fn(),
  mockGetRoutingRules: vi.fn(),
  mockGetAvailableEnvironments: vi.fn(),
}));

vi.mock("./repos", () => ({
  getAvailableRepos: mockGetAvailableRepos,
  buildRepoDescriptions: mockBuildRepoDescriptions,
  getRoutingRules: mockGetRoutingRules,
}));

vi.mock("./environments", async (importOriginal) => ({
  // Keep the pure exports (buildEnvironmentDescriptions) real; mock the fetchers.
  ...((await importOriginal()) as object),
  getAvailableEnvironments: mockGetAvailableEnvironments,
  // Imported by targets.ts (via ../targets); unused in these tests.
  getEnvironmentById: vi.fn(),
}));

import { createClassifier, RepoClassifier } from "./index";

const TEST_REPOS: RepoConfig[] = [
  {
    id: "acme/prod",
    owner: "acme",
    name: "prod",
    fullName: "acme/prod",
    displayName: "prod",
    description: "Production worker",
    defaultBranch: "main",
    private: true,
    aliases: ["production"],
    keywords: ["worker", "slack"],
  },
  {
    id: "acme/web",
    owner: "acme",
    name: "web",
    fullName: "acme/web",
    displayName: "web",
    description: "Web application",
    defaultBranch: "main",
    private: true,
    aliases: ["frontend"],
    keywords: ["react", "ui"],
  },
];

const TEST_ENVIRONMENT: Environment = {
  id: "env_abc123",
  name: "full-stack",
  description: null,
  prebuildEnabled: false,
  createdAt: 1,
  updatedAt: 1,
  repositories: [
    { repoOwner: "acme", repoName: "prod", repoId: 1, baseBranch: "main" },
    { repoOwner: "acme", repoName: "web", repoId: 2, baseBranch: "main" },
  ],
};

const TEST_ENV = {
  CONTROL_PLANE: { fetch: mockControlPlaneFetch },
  SERVICE_AUTH_SECRET: "test-secret",
} as unknown as Env;

/** A 200 from the classify route with the given (already normalized) output. */
function classifyResponse(output: unknown): Response {
  return Response.json({ output, provider: "anthropic", model: "anthropic/claude-haiku-5-5" });
}

/** Answer every classify-route call with the given output. */
function mockClassifyOutput(output: unknown): void {
  mockControlPlaneFetch.mockImplementation(async () => classifyResponse(output));
}

/** Answer every classify-route call with an error body. */
function mockClassifyError(status: number, code: ClassifyErrorCode, error = `${code} message`) {
  mockControlPlaneFetch.mockImplementation(async () => Response.json({ error, code }, { status }));
}

/** The prompt sent in the first classify-route call. */
function sentPrompt(): string {
  const init = mockControlPlaneFetch.mock.calls[0]?.[1];
  return (JSON.parse(String(init?.body)) as { prompt: string }).prompt;
}

const PICKER_FALLBACK = {
  target: null,
  confidence: "low",
  reasoning: "Could not classify a target automatically. Please pick one below.",
  alternatives: undefined,
  needsClarification: true,
  source: "llm",
};

/** The classified repo's fullName, or undefined for null/environment targets. */
function classifiedRepoFullName(result: {
  target: { kind: string; repo?: { fullName: string } } | null;
}): string | undefined {
  return result.target?.kind === "repository" ? result.target.repo?.fullName : undefined;
}

describe("RepoClassifier", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAvailableRepos.mockResolvedValue(TEST_REPOS);
    mockGetRoutingRules.mockResolvedValue([]);
    mockGetAvailableEnvironments.mockResolvedValue([]);
    // buildRepoDescriptions is synchronous — a resolved-value mock would interpolate
    // "[object Promise]" into the prompt instead of the repository list.
    mockBuildRepoDescriptions.mockReturnValue("- acme/prod\n- acme/web");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("classifies through an injected prompt classifier", async () => {
    const classifyPrompt = vi.fn().mockResolvedValue({
      ok: true,
      provider: "anthropic",
      model: "anthropic/claude-haiku-5-5",
      output: {
        targetId: "acme/web",
        confidence: "high",
        reasoning: "Mentions the web app.",
        alternatives: [],
      },
    });
    const classifier = new RepoClassifier(TEST_ENV, classifyPrompt);

    const result = await classifier.classify("fix the web app", undefined, "trace-1");

    expect(classifyPrompt).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("fix the web app"),
      "trace-1"
    );
    expect(result).toEqual({
      target: { kind: "repository", repo: TEST_REPOS[1] },
      confidence: "high",
      reasoning: "Mentions the web app.",
      alternatives: undefined,
      needsClarification: false,
      source: "llm",
    });
    expect(mockControlPlaneFetch).not.toHaveBeenCalled();
  });

  it("posts only the prompt to the Slack classify route as slack-bot, bounded by the route timeout", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    mockClassifyOutput({
      targetId: "acme/prod",
      confidence: "high",
      reasoning: "The message explicitly mentions prod.",
      alternatives: [],
    });

    const classifier = createClassifier(TEST_ENV);
    const result = await classifier.classify(
      "please fix prod slack alerts",
      { channelId: "C1", userId: "U123" },
      "trace-1"
    );

    expect(classifiedRepoFullName(result)).toBe("acme/prod");
    expect(result.confidence).toBe("high");
    expect(result.needsClarification).toBe(false);
    expect(mockControlPlaneFetch).toHaveBeenCalledOnce();
    const [url, init] = mockControlPlaneFetch.mock.calls[0];
    expect(url).toBe("https://internal/integrations/slack/classify");
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get(SERVICE_HEADER)).toBe("slack-bot");
    expect(headers.get("Content-Type")).toBe("application/json");
    // Classification is bot-scoped, not on behalf of the Slack user.
    expect(headers.get(ACTOR_HEADER)).toBeNull();
    expect(Object.keys(JSON.parse(String(init?.body)))).toEqual(["prompt"]);
    expect(sentPrompt()).toContain("## Available Repositories\n- acme/prod\n- acme/web");
    expect(sentPrompt()).toContain("please fix prod slack alerts");
    expect(timeoutSpy).toHaveBeenCalledWith(CLASSIFICATION_ROUTE_TIMEOUT_MS);
    // Identity, not just shape: attaching some other signal would pass an
    // instanceof check while leaving the request effectively unbounded.
    expect(init?.signal).toBe(timeoutSpy.mock.results[0]?.value);
  });

  it("parses null targetId from structured model output", async () => {
    mockClassifyOutput({
      targetId: null,
      confidence: "medium",
      reasoning: "The request could refer to either repo.",
      alternatives: ["acme/prod", "acme/web"],
    });

    const classifier = createClassifier(TEST_ENV);
    const result = await classifier.classify("please fix the app");

    expect(result.target).toBeNull();
    expect(result.confidence).toBe("medium");
    expect(result.needsClarification).toBe(true);
    expect(
      result.alternatives?.map((t) => (t.kind === "repository" ? t.repo.fullName : "")).sort()
    ).toEqual(["acme/prod", "acme/web"]);
  });

  describe("routing rules", () => {
    it("routes to No repository before channel association or the LLM", async () => {
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "notion", target: "none", targetType: "none" },
      ]);
      const result = await createClassifier(TEST_ENV).classify("notion task", {
        teamId: "team-a",
        channelId: "C1",
        userId: "U123",
      });
      expect(result.target).toEqual({ kind: "none" });
      expect(result.needsClarification).toBe(false);
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("asks when rules match both No repository and a repository", async () => {
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "notion", target: "none", targetType: "none" },
        { keyword: "frontend", target: "acme/web" },
      ]);
      const result = await createClassifier(TEST_ENV).classify("notion frontend");
      expect(result.target).toBeNull();
      expect(result.needsClarification).toBe(true);
      expect(result.alternatives).toEqual(
        expect.arrayContaining([{ kind: "none" }, expect.objectContaining({ kind: "repository" })])
      );
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });
    it("routes deterministically when a keyword matches, without calling the LLM", async () => {
      mockGetAvailableRepos.mockResolvedValue([TEST_REPOS[1]]);
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "frontend", target: "acme/prod" },
        { keyword: "frontend", target: "acme/web" },
      ]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify(
        "please fix the frontend nav bug",
        { teamId: "team-a", channelId: "C1", userId: "U123" },
        "t"
      );

      expect(classifiedRepoFullName(result)).toBe("acme/web");
      expect(result.confidence).toBe("high");
      expect(result.needsClarification).toBe(false);
      expect(result.reasoning).toContain("routing rule");
      expect(mockGetAvailableRepos).toHaveBeenCalledWith(TEST_ENV, "t", "C1", "U123");
      expect(mockGetAvailableEnvironments).toHaveBeenCalledWith(TEST_ENV, "t", "C1", "U123");
      expect(mockGetRoutingRules).toHaveBeenCalledWith(TEST_ENV, "t");
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("asks for clarification when rules point at multiple distinct repos", async () => {
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "frontend", target: "acme/web" },
        { keyword: "prod", target: "acme/prod" },
      ]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("fix the frontend on prod");

      expect(result.target).toBeNull();
      expect(result.needsClarification).toBe(true);
      expect(
        result.alternatives?.map((t) => (t.kind === "repository" ? t.repo.fullName : "")).sort()
      ).toEqual(["acme/prod", "acme/web"]);
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("routes once when multiple keywords map to the same repo", async () => {
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "frontend", target: "acme/web" },
        { keyword: "ui", target: "acme/web" },
      ]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("frontend ui cleanup");

      expect(classifiedRepoFullName(result)).toBe("acme/web");
      expect(result.needsClarification).toBe(false);
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("skips a rule whose target is not accessible and falls through to the LLM", async () => {
      mockGetRoutingRules.mockResolvedValue([{ keyword: "frontend", target: "acme/ghost" }]);
      mockClassifyOutput({
        targetId: "acme/web",
        confidence: "high",
        reasoning: "Mentions frontend.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("frontend issue");

      expect(classifiedRepoFullName(result)).toBe("acme/web");
      expect(mockControlPlaneFetch).toHaveBeenCalledOnce();
    });

    it("falls through to the LLM when no rule keyword is present", async () => {
      mockGetRoutingRules.mockResolvedValue([{ keyword: "frontend", target: "acme/web" }]);
      mockClassifyOutput({
        targetId: "acme/prod",
        confidence: "high",
        reasoning: "Mentions prod.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("update the deployment config");

      expect(classifiedRepoFullName(result)).toBe("acme/prod");
      expect(mockControlPlaneFetch).toHaveBeenCalledOnce();
    });

    it("takes precedence over a channel association", async () => {
      // Channel maps to acme/prod, but an explicit keyword maps to acme/web.
      mockGetAvailableRepos.mockResolvedValue([
        { ...TEST_REPOS[0], channelAssociations: ["C123"] },
        TEST_REPOS[1],
      ]);
      mockGetRoutingRules.mockResolvedValue([{ keyword: "frontend", target: "acme/web" }]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("frontend tweak", { channelId: "C123" });

      expect(classifiedRepoFullName(result)).toBe("acme/web");
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("routes to an environment when an environment-targeted keyword matches", async () => {
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "fullstack", target: "env_abc123", targetType: "environment" },
      ]);
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("fullstack login flow", undefined, "t");

      expect(result.target).toEqual({ kind: "environment", environment: TEST_ENVIRONMENT });
      expect(result.confidence).toBe("high");
      expect(result.needsClarification).toBe(false);
      expect(result.reasoning).toContain("full-stack");
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("escapes the environment name in the mrkdwn reasoning", async () => {
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "deploy", target: "env_abc123", targetType: "environment" },
      ]);
      mockGetAvailableEnvironments.mockResolvedValue([
        { ...TEST_ENVIRONMENT, name: "<!channel> & co" },
      ]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("deploy the app");

      expect(result.reasoning).toContain("&lt;!channel&gt; &amp; co");
      expect(result.reasoning).not.toContain("<!channel>");
    });

    it("loads the channel catalog exactly once even without a team binding", async () => {
      mockGetRoutingRules.mockResolvedValue([{ keyword: "frontend", target: "acme/web" }]);

      const classifier = createClassifier(TEST_ENV);
      await classifier.classify(
        "frontend tweak",
        { teamId: null, channelId: "C123", userId: "U123" },
        "t"
      );

      expect(mockGetAvailableRepos).toHaveBeenCalledOnce();
      expect(mockGetAvailableEnvironments).toHaveBeenCalledOnce();
      expect(mockGetAvailableRepos).toHaveBeenCalledWith(TEST_ENV, "t", "C123", "U123");
      expect(mockGetAvailableEnvironments).toHaveBeenCalledWith(TEST_ENV, "t", "C123", "U123");
    });

    it("routes an environment rule even when only one repository is available", async () => {
      // A sole repository must not shadow an explicit environment rule.
      mockGetAvailableRepos.mockResolvedValue([TEST_REPOS[0]]);
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "fullstack", target: "env_abc123", targetType: "environment" },
      ]);
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("fullstack login flow");

      expect(result.target).toEqual({ kind: "environment", environment: TEST_ENVIRONMENT });
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("asks for clarification when rules resolve to a repo and an environment", async () => {
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "frontend", target: "acme/web" },
        { keyword: "fullstack", target: "env_abc123", targetType: "environment" },
      ]);
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("frontend or fullstack?");

      expect(result.target).toBeNull();
      expect(result.needsClarification).toBe(true);
      expect(result.alternatives).toEqual([
        { kind: "repository", repo: TEST_REPOS[1] },
        { kind: "environment", environment: TEST_ENVIRONMENT },
      ]);
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("skips a rule whose environment no longer exists and falls through to the LLM", async () => {
      mockGetRoutingRules.mockResolvedValue([
        { keyword: "fullstack", target: "env_deleted", targetType: "environment" },
      ]);
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);
      mockClassifyOutput({
        targetId: "acme/web",
        confidence: "high",
        reasoning: "Mentions the web app.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("fullstack web app issue");

      expect(classifiedRepoFullName(result)).toBe("acme/web");
      expect(mockControlPlaneFetch).toHaveBeenCalledOnce();
    });
  });

  describe("channel associations", () => {
    it("routes to the repository associated with the channel, without the LLM", async () => {
      mockGetAvailableRepos.mockResolvedValue([
        { ...TEST_REPOS[0], channelAssociations: ["C123"] },
        TEST_REPOS[1],
      ]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("anything", { channelId: "C123" });

      expect(classifiedRepoFullName(result)).toBe("acme/prod");
      expect(result.confidence).toBe("high");
      expect(result.reasoning).toContain("associated with repository acme/prod");
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("routes to the environment associated with the channel", async () => {
      const environment = { ...TEST_ENVIRONMENT, channelAssociations: ["C123"] };
      mockGetAvailableEnvironments.mockResolvedValue([environment]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("anything", { channelId: "C123" });

      expect(result.target).toEqual({ kind: "environment", environment });
      expect(result.confidence).toBe("high");
      expect(result.reasoning).toContain("associated with environment full-stack");
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("escapes the environment name in the mrkdwn reasoning", async () => {
      mockGetAvailableEnvironments.mockResolvedValue([
        { ...TEST_ENVIRONMENT, name: "<!channel> & co", channelAssociations: ["C123"] },
      ]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("anything", { channelId: "C123" });

      expect(result.reasoning).toContain("&lt;!channel&gt; &amp; co");
      expect(result.reasoning).not.toContain("<!channel>");
    });

    it("routes an environment association even when only one repository is available", async () => {
      // A sole repository must not shadow the channel's environment.
      mockGetAvailableRepos.mockResolvedValue([TEST_REPOS[0]]);
      const environment = { ...TEST_ENVIRONMENT, channelAssociations: ["C123"] };
      mockGetAvailableEnvironments.mockResolvedValue([environment]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("anything", { channelId: "C123" });

      expect(result.target).toEqual({ kind: "environment", environment });
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("asks for clarification when the channel maps to a repo and an environment", async () => {
      const associatedRepo = { ...TEST_REPOS[0], channelAssociations: ["C123"] };
      mockGetAvailableRepos.mockResolvedValue([associatedRepo, TEST_REPOS[1]]);
      const environment = { ...TEST_ENVIRONMENT, channelAssociations: ["C123"] };
      mockGetAvailableEnvironments.mockResolvedValue([environment]);

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("anything", { channelId: "C123" });

      expect(result.target).toBeNull();
      expect(result.needsClarification).toBe(true);
      expect(result.alternatives).toEqual([
        { kind: "environment", environment },
        { kind: "repository", repo: associatedRepo },
      ]);
      expect(mockControlPlaneFetch).not.toHaveBeenCalled();
    });

    it("falls through to the LLM when several repositories share the channel", async () => {
      // Multiple repository associations fall through to the LLM; a set that
      // includes an environment instead requires deterministic clarification.
      mockGetAvailableRepos.mockResolvedValue(
        TEST_REPOS.map((repo) => ({ ...repo, channelAssociations: ["C123"] }))
      );
      mockClassifyOutput({
        targetId: "acme/web",
        confidence: "high",
        reasoning: "Mentions the web app.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("web app issue", { channelId: "C123" });

      expect(classifiedRepoFullName(result)).toBe("acme/web");
      expect(mockControlPlaneFetch).toHaveBeenCalledOnce();
    });
  });

  describe("LLM environment candidates", () => {
    it("offers environments to the LLM and resolves a returned environment id", async () => {
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);
      mockClassifyOutput({
        targetId: "env_abc123",
        confidence: "high",
        reasoning: "Spans both repositories of the full-stack environment.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("update login across web and prod");

      expect(result.target).toEqual({ kind: "environment", environment: TEST_ENVIRONMENT });
      expect(result.needsClarification).toBe(false);
      expect(sentPrompt()).toContain("## Available Environments");
      expect(sentPrompt()).toContain("env_abc123");
      expect(sentPrompt()).toContain("full-stack");
    });

    it("omits the environments prompt section when none exist", async () => {
      mockClassifyOutput({
        targetId: "acme/web",
        confidence: "high",
        reasoning: "Mentions the web app.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      await classifier.classify("web app issue");

      expect(sentPrompt()).not.toContain("## Available Environments");
    });

    it("resolves an environment echoed by name instead of id", async () => {
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);
      mockClassifyOutput({
        targetId: "Full-Stack",
        confidence: "high",
        reasoning: "Names the environment.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("work on full-stack");

      expect(result.target).toEqual({ kind: "environment", environment: TEST_ENVIRONMENT });
    });

    it("classifies among environments and a sole repository", async () => {
      mockGetAvailableRepos.mockResolvedValue([TEST_REPOS[0]]);
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);
      mockClassifyOutput({
        targetId: "env_abc123",
        confidence: "high",
        reasoning: "Spans several repositories.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("touch everything");

      expect(result.target).toEqual({ kind: "environment", environment: TEST_ENVIRONMENT });
      expect(mockControlPlaneFetch).toHaveBeenCalledOnce();
    });

    it("classifies when only one repository is available", async () => {
      mockGetAvailableRepos.mockResolvedValue([TEST_REPOS[0]]);
      mockClassifyOutput({
        targetId: "acme/prod",
        confidence: "high",
        reasoning: "The task applies to the available repository.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("anything at all");

      expect(classifiedRepoFullName(result)).toBe("acme/prod");
      expect(mockControlPlaneFetch).toHaveBeenCalledOnce();
    });

    it("resolves mixed alternatives, deduplicated and excluding the match", async () => {
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);
      mockClassifyOutput({
        targetId: "acme/prod",
        confidence: "medium",
        reasoning: "Probably prod, could be broader.",
        alternatives: ["env_abc123", "acme/web", "ACME/WEB", "acme/prod", "env_gone"],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("deploy the service");

      expect(classifiedRepoFullName(result)).toBe("acme/prod");
      expect(result.alternatives).toEqual([
        { kind: "environment", environment: TEST_ENVIRONMENT },
        { kind: "repository", repo: TEST_REPOS[1] },
      ]);
      expect(result.needsClarification).toBe(true);
    });

    it("still classifies into environments when the repo list is empty", async () => {
      // A degraded repo fetch (fail-open []) must not strand intact environments.
      mockGetAvailableRepos.mockResolvedValue([]);
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);
      mockClassifyOutput({
        targetId: "env_abc123",
        confidence: "high",
        reasoning: "Names the environment.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("work on full-stack");

      expect(result.target).toEqual({ kind: "environment", environment: TEST_ENVIRONMENT });
    });

    it("asks for confirmation when the LLM picks no repository with high confidence", async () => {
      mockClassifyOutput({
        targetId: "__no_repository__",
        confidence: "high",
        reasoning: "The question doesn't need a repository.",
        alternatives: ["acme/web"],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("can you look into this?", {
        channelId: "C123",
        threadTs: "1700000000.000100",
      });

      expect(result.target).toEqual({ kind: "none" });
      expect(result.confidence).toBe("high");
      expect(result.alternatives).toEqual([{ kind: "repository", repo: TEST_REPOS[1] }]);
      expect(result.needsClarification).toBe(true);
    });

    it("asks for confirmation when the LLM picks no repository without alternatives", async () => {
      mockClassifyOutput({
        targetId: "__no_repository__",
        confidence: "high",
        reasoning: "General question.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("what is a monad?");

      expect(result.target).toEqual({ kind: "none" });
      expect(result.alternatives).toBeUndefined();
      expect(result.needsClarification).toBe(true);
    });

    it("escapes the LLM reasoning for mrkdwn rendering", async () => {
      mockClassifyOutput({
        targetId: "acme/web",
        confidence: "high",
        reasoning: "Mentions <!channel> & the web app.",
        alternatives: [],
      });

      const classifier = createClassifier(TEST_ENV);
      const result = await classifier.classify("web app issue");

      expect(result.reasoning).toBe("Mentions &lt;!channel&gt; &amp; the web app.");
    });
  });

  describe("classify route outcomes", () => {
    it.each([
      { field: "targetId", value: 123 },
      { field: "confidence", value: "certain" },
      { field: "reasoning", value: " \n " },
      { field: "alternatives", value: [1] },
      { field: "alternatives", value: undefined },
    ])("falls back silently on invalid output $field: $value", async ({ field, value }) => {
      mockClassifyOutput({
        targetId: "acme/prod",
        confidence: "high",
        reasoning: "Mentions prod.",
        alternatives: [],
        [field]: value,
      });

      const result = await createClassifier(TEST_ENV).classify("please fix prod");

      expect(result).toEqual(PICKER_FALLBACK);
    });

    it("keeps a usable target when an alternative is blank", async () => {
      mockClassifyOutput({
        targetId: "acme/web",
        confidence: "high",
        reasoning: "Mentions the web app.",
        alternatives: [" "],
      });

      const result = await createClassifier(TEST_ENV).classify("web app issue");

      expect(result.target).toMatchObject({ kind: "repository", repo: { id: "acme/web" } });
      expect(result.confidence).toBe("high");
      expect(result.alternatives).toBeUndefined();
    });

    it("falls back silently when the 200 body lacks the response envelope", async () => {
      mockControlPlaneFetch.mockResolvedValue(
        Response.json({
          targetId: "acme/prod",
          confidence: "high",
          reasoning: "Mentions prod.",
          alternatives: [],
        })
      );

      expect(await createClassifier(TEST_ENV).classify("please fix prod")).toEqual(PICKER_FALLBACK);
    });

    it("re-normalizes output: trims ids and reasoning, lowercases confidence, deduplicates alternatives", async () => {
      mockGetAvailableEnvironments.mockResolvedValue([TEST_ENVIRONMENT]);
      mockClassifyOutput({
        targetId: " env_abc123 ",
        confidence: " MeDiUm ",
        reasoning: " \n Mentions <!channel> & full-stack. \t ",
        alternatives: [" acme/web ", "acme/web", "ACME/WEB", " env_abc123 ", "env_gone"],
      });

      const result = await createClassifier(TEST_ENV).classify("update full-stack");

      expect(result).toEqual({
        target: { kind: "environment", environment: TEST_ENVIRONMENT },
        confidence: "medium",
        reasoning: "Mentions &lt;!channel&gt; &amp; full-stack.",
        alternatives: [{ kind: "repository", repo: TEST_REPOS[1] }],
        needsClarification: true,
        source: "llm",
      });
    });

    it.each(CLASSIFY_CONFIGURATION_ERROR_CODES)(
      "falls back with an escaped admin notice on 409 %s",
      async (code) => {
        mockClassifyError(409, code, "Pick a <model> & connect it in Settings.");

        const result = await createClassifier(TEST_ENV).classify("please fix prod");

        expect(result).toEqual({
          ...PICKER_FALLBACK,
          adminNotice: "Pick a &lt;model&gt; &amp; connect it in Settings.",
        });
      }
    );

    it("adds the admin notice on every classification while unconfigured", async () => {
      mockClassifyError(409, "classification_not_configured", "Not configured.");
      const classifier = createClassifier(TEST_ENV);

      expect((await classifier.classify("fix prod")).adminNotice).toBe("Not configured.");
      expect((await classifier.classify("fix web")).adminNotice).toBe("Not configured.");
      expect(mockControlPlaneFetch).toHaveBeenCalledTimes(2);
    });

    it.each([
      { status: 502, code: "classification_failed" },
      { status: 503, code: "classification_unavailable" },
      { status: 400, code: "invalid_request" },
    ] as const)("falls back silently on $status $code", async ({ status, code }) => {
      mockClassifyError(status, code);

      expect(await createClassifier(TEST_ENV).classify("please fix prod")).toEqual(PICKER_FALLBACK);
    });

    it.each([
      {
        name: "a 404 from an older control plane",
        response: () => new Response("Not Found", { status: 404 }),
      },
      {
        name: "a 409 without a configuration code",
        response: () => Response.json({ error: "Conflict" }, { status: 409 }),
      },
      { name: "a 500 with a non-JSON body", response: () => new Response("oops", { status: 500 }) },
    ])("falls back silently on $name", async ({ response }) => {
      mockControlPlaneFetch.mockImplementation(async () => response());

      expect(await createClassifier(TEST_ENV).classify("please fix prod")).toEqual(PICKER_FALLBACK);
    });

    it.each([
      {
        name: "the route timeout",
        error: Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" }),
      },
      { name: "a network error", error: new TypeError("fetch failed") },
    ])("falls back silently on $name", async ({ error }) => {
      mockControlPlaneFetch.mockRejectedValue(error);

      expect(await createClassifier(TEST_ENV).classify("please fix prod")).toEqual(PICKER_FALLBACK);
    });

    it.each(["routing_rule", "channel_association"])(
      "uses %s without calling the classify route",
      async (source) => {
        if (source === "routing_rule") {
          mockGetRoutingRules.mockResolvedValue([{ keyword: "frontend", target: "acme/web" }]);
        } else {
          mockGetAvailableRepos.mockResolvedValue([
            TEST_REPOS[0],
            { ...TEST_REPOS[1], channelAssociations: ["C123"] },
          ]);
        }

        const result = await createClassifier(TEST_ENV).classify("frontend issue", {
          channelId: "C123",
        });

        expect(classifiedRepoFullName(result)).toBe("acme/web");
        expect(result).toMatchObject({ confidence: "high", needsClarification: false, source });
        expect(mockControlPlaneFetch).not.toHaveBeenCalled();
      }
    );
  });
});
