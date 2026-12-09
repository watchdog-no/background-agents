import { TEST_MODELS } from "@open-inspect/shared/models";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type {
  Env,
  PullRequestOpenedPayload,
  ReviewRequestedPayload,
  IssueCommentPayload,
  ReviewCommentPayload,
} from "../src/types";
import type { Logger } from "../src/logger";
import type { ResolvedGitHubConfig } from "../src/utils/integration-config";
import type * as GitHubAuth from "../src/github-auth";

vi.mock("../src/github-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof GitHubAuth>()),
  generateInstallationToken: vi.fn().mockResolvedValue("test-installation-token"),
  postReaction: vi.fn().mockResolvedValue(true),
  checkSenderPermission: vi.fn().mockResolvedValue({ hasPermission: true }),
  postCommitStatus: vi.fn().mockResolvedValue(201),
  readLatestCommitStatus: vi.fn().mockResolvedValue(null),
  fetchPullRequest: vi.fn().mockResolvedValue(null),
}));

vi.mock("../src/utils/integration-config", () => ({
  getGitHubConfig: vi.fn().mockResolvedValue({
    model: TEST_MODELS.default,
    harness: "opencode",
    reasoningEffort: null,
    autoReviewOnOpen: true,
    enabledRepos: null,
    allowedTriggerUsers: null,
    codeReviewInstructions: null,
    commentActionInstructions: null,
  }),
}));

const defaultConfig: ResolvedGitHubConfig = {
  model: TEST_MODELS.default,
  harness: "opencode",
  reasoningEffort: null,
  autoReviewOnOpen: true,
  enabledRepos: null,
  allowedTriggerUsers: null,
  additionalTriggerUsers: [],
  codeReviewInstructions: null,
  commentActionInstructions: null,
};

import {
  handlePullRequestOpened,
  handleReviewRequested,
  handleIssueComment,
  handleReviewComment,
  isReviewRequestedForBot,
  reviewRequestLogins,
} from "../src/handlers";
import {
  generateInstallationToken,
  postReaction,
  checkSenderPermission,
  postCommitStatus,
  readLatestCommitStatus,
  fetchPullRequest,
} from "../src/github-auth";
import { reviewCommentPayloadSchema } from "../src/payload-schemas";
import { getGitHubConfig } from "../src/utils/integration-config";

function createMockLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnThis(),
  };
}

const SUPERSEDE_URL = "https://internal/github/reviews/supersede";

function createMockEnv(): Env {
  const controlPlaneFetch = vi.fn().mockImplementation((url: string) => {
    if (url.startsWith("https://internal/github/route?")) {
      return Promise.resolve(Response.json({ teamId: null, via: "workspace" }));
    }
    if (/\/repos\/[^/]+\/[^/]+\/metadata$/.test(url)) {
      return Promise.resolve(
        new Response(JSON.stringify({ repo: "acme/widgets", metadata: null }), { status: 200 })
      );
    }
    if (url === "https://internal/model-preferences?strict=true") {
      return Promise.resolve(
        Response.json({ enabledModels: [TEST_MODELS.default, "openai/gpt-5.6-sol"] })
      );
    }
    if (url === "https://internal/sessions") {
      return Promise.resolve(
        new Response(JSON.stringify({ sessionId: "session-123", status: "created" }), {
          status: 200,
        })
      );
    }
    if (url === SUPERSEDE_URL) {
      return Promise.resolve(
        Response.json({ cancelledSessionIds: [], cancelPendingSessionIds: [] })
      );
    }
    if (/\/sessions\/.+\/prompt$/.test(url)) {
      return Promise.resolve(
        new Response(JSON.stringify({ messageId: "msg-456" }), { status: 200 })
      );
    }
    return Promise.resolve(new Response("Not found", { status: 404 }));
  });

  return {
    GITHUB_KV: { get: vi.fn(), put: vi.fn() },
    CONTROL_PLANE: { fetch: controlPlaneFetch },
    DEPLOYMENT_NAME: "test",
    DEFAULT_MODEL: TEST_MODELS.default,
    GITHUB_BOT_USERNAME: "test-bot[bot]",
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: "test-key",
    GITHUB_APP_INSTALLATION_ID: "67890",
    GITHUB_WEBHOOK_SECRET: "test-secret",
    SERVICE_AUTH_SECRET: "test-internal-secret",
    LOG_LEVEL: "error",
  } as unknown as Env;
}

function getControlPlaneFetch(env: Env) {
  return (env.CONTROL_PLANE as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch;
}

/** Control-plane calls after the model-preferences read that every launch starts with. */
function sessionFlowCalls(env: Env) {
  return getControlPlaneFetch(env).mock.calls.filter(
    ([url]) => !String(url).startsWith("https://internal/model-preferences")
  );
}

function mockControlPlaneResponse(
  env: Env,
  urlPattern: RegExp,
  respond: () => Response | Promise<Response>
) {
  const cpFetch = getControlPlaneFetch(env);
  const original = cpFetch.getMockImplementation()!;
  cpFetch.mockImplementation((url: string, init: RequestInit) =>
    urlPattern.test(url) ? respond() : original(url, init)
  );
}

/**
 * Locate control-plane calls by URL rather than index — handlers make a
 * session-target metadata lookup before creating the session.
 */
function findCallBody(cpFetch: ReturnType<typeof vi.fn>, urlPattern: RegExp) {
  const call = cpFetch.mock.calls.find(([url]) => urlPattern.test(String(url)));
  expect(call).toBeDefined();
  return JSON.parse((call as [string, { body: string }])[1].body);
}

function sessionCreateBody(cpFetch: ReturnType<typeof vi.fn>) {
  return findCallBody(cpFetch, /^https:\/\/internal\/sessions$/);
}

function promptSendBody(cpFetch: ReturnType<typeof vi.fn>) {
  return findCallBody(cpFetch, /\/sessions\/.+\/prompt$/);
}

const pullRequestOpenedPayload: PullRequestOpenedPayload = {
  action: "opened",
  pull_request: {
    number: 42,
    title: "Add caching",
    body: "Adds Redis caching",
    user: { login: "alice" },
    head: { ref: "feature/cache", sha: "abc123" },
    base: { ref: "main" },
    draft: false,
  },
  repository: { id: 99, owner: { login: "acme" }, name: "widgets", private: false },
  sender: { login: "alice", id: 1001, avatar_url: "https://avatars.githubusercontent.com/u/1001" },
};

const reviewRequestedPayload: ReviewRequestedPayload = {
  action: "review_requested",
  pull_request: {
    number: 42,
    title: "Add caching",
    body: "Adds Redis caching",
    user: { login: "alice" },
    head: { ref: "feature/cache", sha: "abc123" },
    base: { ref: "main" },
  },
  requested_reviewer: { login: "test-bot[bot]" },
  repository: { id: 99, owner: { login: "acme" }, name: "widgets", private: false },
  sender: { login: "alice", id: 1001, avatar_url: "https://avatars.githubusercontent.com/u/1001" },
};

const issueCommentPayload: IssueCommentPayload = {
  action: "created",
  issue: {
    number: 42,
    title: "Add caching",
    pull_request: { url: "https://api.github.com/repos/acme/widgets/pulls/42" },
  },
  comment: {
    id: 100,
    body: "@test-bot[bot] please fix the error handling",
    user: { login: "bob" },
  },
  repository: { id: 99, owner: { login: "acme" }, name: "widgets", private: false },
  sender: { login: "bob", id: 1002, avatar_url: "https://avatars.githubusercontent.com/u/1002" },
};

const reviewCommandPayload: IssueCommentPayload = {
  ...issueCommentPayload,
  comment: { id: 101, body: "@test-bot[bot] review", user: { login: "bob" } },
};

const reviewCommentPayload: ReviewCommentPayload = {
  action: "created",
  pull_request: {
    number: 42,
    title: "Add caching",
    head: { ref: "feature/cache", sha: "abc123" },
    base: { ref: "main" },
  },
  comment: {
    id: 200,
    body: "@test-bot[bot] can you fix this?",
    path: "src/cache.ts",
    diff_hunk: "@@ -10,3 +10,5 @@\n+const cache = new Map();",
    position: 5,
    user: { login: "carol" },
  },
  repository: { id: 99, owner: { login: "acme" }, name: "widgets", private: false },
  sender: { login: "carol", id: 1003, avatar_url: "https://avatars.githubusercontent.com/u/1003" },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(generateInstallationToken).mockResolvedValue("test-installation-token");
  vi.mocked(postReaction).mockResolvedValue(true);
  vi.mocked(checkSenderPermission).mockResolvedValue({ hasPermission: true });
  vi.mocked(postCommitStatus).mockResolvedValue(201);
  vi.mocked(readLatestCommitStatus).mockResolvedValue(null);
  vi.mocked(fetchPullRequest).mockResolvedValue({
    ...reviewRequestedPayload.pull_request,
    state: "open",
  });
  vi.mocked(getGitHubConfig).mockResolvedValue({ ...defaultConfig });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const routedHandlers = [
  {
    name: "review requested",
    senderId: 1001,
    run: (env: Env, log: Logger) =>
      handleReviewRequested(env, log, reviewRequestedPayload, "trace-route"),
  },
  {
    name: "issue comment mention",
    senderId: 1002,
    run: (env: Env, log: Logger) =>
      handleIssueComment(env, log, issueCommentPayload, "trace-route"),
  },
  {
    name: "review comment mention",
    senderId: 1003,
    run: (env: Env, log: Logger) =>
      handleReviewComment(env, log, reviewCommentPayload, "trace-route"),
  },
];

describe.each(routedHandlers)("GitHub routing: $name", ({ run, senderId }) => {
  it.each([
    { teamId: "team_pr", via: "pull_request_session" },
    { teamId: null, via: "pull_request_session" },
    { teamId: "team_sender", via: "sender_membership" },
    { teamId: null, via: "workspace" },
  ])("creates in the resolved scope $via", async (route) => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /\/github\/route\?/, () => Response.json(route));

    expect(await run(env, createMockLogger())).toMatchObject({ outcome: "processed" });

    const cpFetch = getControlPlaneFetch(env);
    const [url, init] = sessionFlowCalls(env)[0];
    const routeUrl = new URL(url);
    expect(routeUrl.origin + routeUrl.pathname).toBe("https://internal/github/route");
    expect(Object.fromEntries(routeUrl.searchParams)).toEqual({
      repositoryId: "99",
      pullNumber: "42",
      sender: `github:${senderId}`,
    });
    expect(init.method).toBe("GET");
    expect(new Headers(init.headers).get("X-OpenInspect-Service")).toBe("github-bot");
    expect(new Headers(init.headers).has("X-OpenInspect-Service-Signature")).toBe(true);
    expect(new Headers(init.headers).has("X-OpenInspect-Actor")).toBe(false);
    expect(sessionCreateBody(cpFetch).teamId).toBe(route.teamId);
    const create = cpFetch.mock.calls.find(([url]) => url === "https://internal/sessions")!;
    expect(new Headers(create[1].headers).get("X-OpenInspect-Actor")).toBe(`github:${senderId}`);
  });

  it.each([
    { name: "network failure", respond: () => Promise.reject(new Error("unavailable")) },
    { name: "HTTP failure", respond: () => new Response("unavailable", { status: 503 }) },
    { name: "invalid JSON", respond: () => new Response("not JSON") },
    { name: "missing team", respond: () => Response.json({ via: "workspace" }) },
    {
      name: "invalid team",
      respond: () => Response.json({ teamId: 123, via: "sender_membership" }),
    },
    {
      name: "empty team",
      respond: () => Response.json({ teamId: "", via: "pull_request_session" }),
    },
    {
      name: "null sender membership team",
      respond: () => Response.json({ teamId: null, via: "sender_membership" }),
    },
    {
      name: "empty sender membership team",
      respond: () => Response.json({ teamId: "", via: "sender_membership" }),
    },
    {
      name: "non-null workspace team",
      respond: () => Response.json({ teamId: "team_pr", via: "workspace" }),
    },
    { name: "invalid via", respond: () => Response.json({ teamId: null, via: "unknown" }) },
  ])("throws on $name before resolving a target so delivery can retry", async ({ respond }) => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /\/github\/route\?/, respond);

    await expect(run(env, createMockLogger())).rejects.toThrow();
    expect(sessionFlowCalls(env)).toHaveLength(1);
  });

  it("runs the allowlist before routing, target resolution, and reactions", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({ ...defaultConfig, allowedTriggerUsers: [] });
    const env = createMockEnv();

    expect(await run(env, createMockLogger())).toEqual({
      outcome: "skipped",
      skip_reason: "sender_not_allowed",
    });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(postReaction).not.toHaveBeenCalled();
  });
});

describe("GitHub routing", () => {
  it("routes a renamed repository by its stable numeric id", async () => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /\/github\/route\?/, () =>
      Response.json({ teamId: "team_pr", via: "pull_request_session" })
    );
    const payload = {
      ...reviewRequestedPayload,
      repository: { ...reviewRequestedPayload.repository, name: "renamed-widgets" },
    };

    await handleReviewRequested(env, createMockLogger(), payload, "trace-renamed");

    const cpFetch = getControlPlaneFetch(env);
    expect(new URL(sessionFlowCalls(env)[0][0]).searchParams.get("repositoryId")).toBe("99");
    expect(sessionCreateBody(cpFetch)).toMatchObject({
      repoName: "renamed-widgets",
      teamId: "team_pr",
    });
    expect(getGitHubConfig).toHaveBeenCalledWith(env, "acme/renamed-widgets", expect.any(Object));
  });

  it("keeps auto-review workspace-level without a routing lookup", async () => {
    const env = createMockEnv();
    await handlePullRequestOpened(env, createMockLogger(), pullRequestOpenedPayload, "trace-auto");

    const cpFetch = getControlPlaneFetch(env);
    expect(cpFetch.mock.calls.some(([url]) => String(url).includes("/github/route?"))).toBe(false);
    expect(sessionCreateBody(cpFetch).teamId).toBeNull();
  });

  it.each([
    { name: "network failure", respond: () => Promise.reject(new Error("unavailable")) },
    { name: "HTTP outage", respond: () => new Response("unavailable", { status: 503 }) },
    { name: "invalid JSON", respond: () => new Response("not JSON") },
    { name: "invalid contract", respond: () => Response.json({ teamId: null }) },
  ])("auto-review succeeds despite an unused route $name", async ({ respond }) => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /\/github\/route\?/, respond);
    expect(
      await handlePullRequestOpened(env, createMockLogger(), pullRequestOpenedPayload, "trace-auto")
    ).toMatchObject({ outcome: "processed", handler_action: "auto_review" });
    const cpFetch = getControlPlaneFetch(env);
    expect(cpFetch.mock.calls.some(([url]) => String(url).includes("/github/route?"))).toBe(false);
    expect(sessionCreateBody(cpFetch).teamId).toBeNull();
    expect(promptSendBody(cpFetch).content).toContain("Pull Request #42");
  });
});

describe.each([
  ...routedHandlers,
  {
    name: "auto-review",
    run: (env: Env, log: Logger) =>
      handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-denial"),
  },
])("session creation refusals: $name", ({ run }) => {
  it.each([
    { status: 403, code: "not_member", message: /not a member/i },
    { status: 409, code: "target_team_missing_grant", message: /acme\/widgets/ },
    { status: 409, code: "team_archived", message: /team is archived/i },
  ])(
    "comments on the PR and skips $code without delivering a prompt",
    async ({ status, code, message }) => {
      const env = createMockEnv();
      mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
        Response.json({ code, repository: "private/secondary" }, { status })
      );
      const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
      vi.stubGlobal("fetch", githubFetch);

      expect(await run(env, createMockLogger())).toEqual({ outcome: "skipped", skip_reason: code });

      const cpFetch = getControlPlaneFetch(env);
      expect(
        cpFetch.mock.calls.filter(([url]) => url === "https://internal/sessions")
      ).toHaveLength(1);
      expect(cpFetch.mock.calls.some(([url]) => String(url).endsWith("/prompt"))).toBe(false);
      expect(postReaction).toHaveBeenCalledTimes(1);
      expect(githubFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/acme/widgets/issues/42/comments",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ Authorization: "Bearer test-installation-token" }),
          signal: expect.any(AbortSignal),
        })
      );
      expect(JSON.parse(githubFetch.mock.calls[0][1].body).body).toMatch(message);
      expect(JSON.parse(githubFetch.mock.calls[0][1].body).body).not.toContain("private/secondary");
    }
  );

  it.each([
    {
      status: 400,
      code: "provider_not_connected",
      error: 'Model "noop/default" needs Noop, which is not connected.',
    },
    {
      status: 404,
      code: "provider_selection_unavailable",
      error: "Provider account not found. Choose another connection.",
    },
  ])("relays the control plane's $code message", async ({ status, code, error }) => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
      Response.json({ error, code }, { status })
    );
    const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
    vi.stubGlobal("fetch", githubFetch);

    expect(await run(env, createMockLogger())).toEqual({ outcome: "skipped", skip_reason: code });

    expect(
      getControlPlaneFetch(env).mock.calls.some(([url]) => String(url).endsWith("/prompt"))
    ).toBe(false);
    expect(JSON.parse(githubFetch.mock.calls[0][1].body).body).toBe(
      `I couldn't start a session. ${error}`
    );
  });

  it("relays a prompt refused because the model's provider is not connected", async () => {
    const env = createMockEnv();
    const error = 'Model "noop/default" needs Noop, which is not connected.';
    mockControlPlaneResponse(env, /\/prompt$/, () =>
      Response.json({ error, code: "provider_not_connected", provider: "noop" }, { status: 400 })
    );
    const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
    vi.stubGlobal("fetch", githubFetch);

    expect(await run(env, createMockLogger())).toEqual({
      outcome: "skipped",
      skip_reason: "provider_not_connected",
    });

    const comments = githubFetch.mock.calls.filter(([url]) =>
      String(url).endsWith("/issues/42/comments")
    );
    expect(comments.map(([, init]) => JSON.parse(init.body).body)).toEqual([
      `I couldn't start a session. ${error}`,
    ]);
  });

  it.each([
    { status: 403, code: "missing_permission" },
    { status: 403, code: "target_team_missing_grant" },
    { status: 409, code: "not_member" },
    { status: 500, code: "internal_error" },
  ])("still throws for unhandled create errors $status $code", async ({ status, code }) => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
      Response.json({ code }, { status })
    );
    const githubFetch = vi.fn();
    vi.stubGlobal("fetch", githubFetch);
    await expect(run(env, createMockLogger())).rejects.toThrow(
      `Session creation failed: ${status}`
    );
    expect(githubFetch).not.toHaveBeenCalled();
    expect(
      getControlPlaneFetch(env).mock.calls.some(([url]) => String(url).endsWith("/prompt"))
    ).toBe(false);
  });
});

describe.each(routedHandlers)("team-required refusals: $name", ({ run }) => {
  it.each([
    { teamId: null, via: "workspace" },
    { teamId: null, via: "pull_request_session" },
  ])("comments on the PR and skips when the $via route has no team", async (route) => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /\/github\/route\?/, () => Response.json(route));
    mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
      Response.json(
        { error: "A team is required", code: "team_required", repository: "private/secondary" },
        { status: 400 }
      )
    );
    const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
    vi.stubGlobal("fetch", githubFetch);

    expect(await run(env, createMockLogger())).toEqual({
      outcome: "skipped",
      skip_reason: "team_required",
    });

    const cpFetch = getControlPlaneFetch(env);
    expect(sessionCreateBody(cpFetch).teamId).toBeNull();
    expect(cpFetch.mock.calls.filter(([url]) => url === "https://internal/sessions")).toHaveLength(
      1
    );
    expect(cpFetch.mock.calls.some(([url]) => String(url).endsWith("/prompt"))).toBe(false);
    expect(postReaction).toHaveBeenCalledTimes(1);
    expect(githubFetch).toHaveBeenCalledTimes(1);
    expect(githubFetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/widgets/issues/42/comments",
      expect.objectContaining({ method: "POST" })
    );
    const comment = JSON.parse(githubFetch.mock.calls[0][1].body).body;
    expect(comment).toMatch(/requires every session to belong to a team/);
    expect(comment).toContain("`acme/widgets`");
    expect(comment).not.toContain("private/secondary");
  });

  it.each([403, 409, 500])(
    "still throws for team_required with unexpected status %i",
    async (status) => {
      const env = createMockEnv();
      mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
        Response.json({ code: "team_required" }, { status })
      );
      const githubFetch = vi.fn();
      vi.stubGlobal("fetch", githubFetch);

      await expect(run(env, createMockLogger())).rejects.toThrow(
        `Session creation failed: ${status}`
      );
      expect(githubFetch).not.toHaveBeenCalled();
    }
  );

  it("still throws for an uncoded 400", async () => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
      Response.json({ error: "Invalid request body" }, { status: 400 })
    );
    const githubFetch = vi.fn();
    vi.stubGlobal("fetch", githubFetch);

    await expect(run(env, createMockLogger())).rejects.toThrow("Session creation failed: 400");
    expect(githubFetch).not.toHaveBeenCalled();
  });
});

describe("team-required refusals: auto-review", () => {
  it("throws without blaming the PR author in a comment", async () => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
      Response.json({ error: "A team is required", code: "team_required" }, { status: 400 })
    );
    const githubFetch = vi.fn();
    vi.stubGlobal("fetch", githubFetch);

    await expect(
      handlePullRequestOpened(
        env,
        createMockLogger(),
        pullRequestOpenedPayload,
        "trace-auto-team-required"
      )
    ).rejects.toThrow("Session creation failed: 400");

    const cpFetch = getControlPlaneFetch(env);
    expect(sessionCreateBody(cpFetch).teamId).toBeNull();
    expect(cpFetch.mock.calls.some(([url]) => String(url).endsWith("/prompt"))).toBe(false);
    expect(githubFetch).not.toHaveBeenCalled();
  });
});

describe.each([
  { status: 403, code: "not_member" },
  { status: 409, code: "target_team_missing_grant" },
  { status: 409, code: "team_archived" },
  { status: 400, code: "team_required" },
])("refusal notifications: $code", ({ status, code }) => {
  it.each([
    {
      name: "GitHub denial",
      respond: () => Promise.resolve(new Response("Forbidden", { status: 403 })),
    },
    { name: "network error", respond: () => Promise.reject(new Error("unavailable")) },
  ])("throws without another create or prompt after a comment $name", async ({ respond }) => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
      Response.json({ code }, { status })
    );
    const githubFetch = vi.fn().mockImplementation(respond);
    vi.stubGlobal("fetch", githubFetch);
    const log = createMockLogger();

    await expect(
      handleReviewRequested(env, log, reviewRequestedPayload, "trace-comment-failure")
    ).rejects.toThrow(`Session refusal comment failed: ${code}`);

    expect(log.warn).toHaveBeenCalledWith(
      "session.refusal_comment_failed",
      expect.objectContaining({ code })
    );
    expect(
      getControlPlaneFetch(env).mock.calls.filter(([url]) => url === "https://internal/sessions")
    ).toHaveLength(1);
    expect(
      getControlPlaneFetch(env).mock.calls.some(([url]) => String(url).endsWith("/prompt"))
    ).toBe(false);
    expect(githubFetch).toHaveBeenCalledTimes(1);
  });
});

describe("session refusal details", () => {
  it.each([null, 123, ""])(
    "does not depend on an unused repository field %s to explain refusal",
    async (repository) => {
      const env = createMockEnv();
      mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
        Response.json({ code: "target_team_missing_grant", repository }, { status: 409 })
      );
      const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
      vi.stubGlobal("fetch", githubFetch);

      expect(
        await handleReviewRequested(
          env,
          createMockLogger(),
          reviewRequestedPayload,
          "trace-invalid-repository"
        )
      ).toEqual({ outcome: "skipped", skip_reason: "target_team_missing_grant" });
      expect(githubFetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(githubFetch.mock.calls[0][1].body).body).toContain("`acme/widgets`");
      expect(
        getControlPlaneFetch(env).mock.calls.filter(([url]) => url === "https://internal/sessions")
      ).toHaveLength(1);
      expect(
        getControlPlaneFetch(env).mock.calls.some(([url]) => String(url).endsWith("/prompt"))
      ).toBe(false);
    }
  );

  it("keeps an archived PR owner's team and posts an explanatory refusal", async () => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /\/github\/route\?/, () =>
      Response.json({ teamId: "team_archived_pr", via: "pull_request_session" })
    );
    mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
      Response.json({ code: "team_archived" }, { status: 409 })
    );
    const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
    vi.stubGlobal("fetch", githubFetch);

    expect(
      await handleReviewRequested(env, createMockLogger(), reviewRequestedPayload, "trace-archived")
    ).toEqual({ outcome: "skipped", skip_reason: "team_archived" });
    const cpFetch = getControlPlaneFetch(env);
    expect(sessionCreateBody(cpFetch).teamId).toBe("team_archived_pr");
    expect(cpFetch.mock.calls.filter(([url]) => url === "https://internal/sessions")).toHaveLength(
      1
    );
    expect(cpFetch.mock.calls.some(([url]) => String(url).endsWith("/prompt"))).toBe(false);
    expect(JSON.parse(githubFetch.mock.calls[0][1].body).body).toMatch(/team is archived/i);
  });
});

describe.each([
  {
    name: "issue comment",
    run: (env: Env, log: Logger, body: string) =>
      handleIssueComment(
        env,
        log,
        { ...issueCommentPayload, comment: { ...issueCommentPayload.comment, body } },
        "trace-flags"
      ),
  },
  {
    name: "review comment",
    run: (env: Env, log: Logger, body: string) =>
      handleReviewComment(
        env,
        log,
        { ...reviewCommentPayload, comment: { ...reviewCommentPayload.comment, body } },
        "trace-flags"
      ),
  },
])("inline model flags: $name", ({ run }) => {
  function modelPreferencesFetched(env: Env): boolean {
    return getControlPlaneFetch(env).mock.calls.some(([url]) =>
      String(url).startsWith("https://internal/model-preferences")
    );
  }

  it("starts the session on the flagged model and strips the flags from the prompt", async () => {
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await run(
      env,
      log,
      "@test-bot[bot] !model openai/gpt-5.6-sol !reasoning:xhigh fix the flaky test"
    );

    expect(result).toMatchObject({ outcome: "processed" });
    const cpFetch = getControlPlaneFetch(env);
    const modelPreferencesCall = cpFetch.mock.calls.find(([url]) =>
      String(url).startsWith("https://internal/model-preferences")
    )!;
    expect(new Headers(modelPreferencesCall[1].headers).has("X-OpenInspect-Actor")).toBe(false);
    expect(sessionCreateBody(cpFetch)).toMatchObject({
      model: "openai/gpt-5.6-sol",
      harness: "opencode",
      reasoningEffort: "xhigh",
    });
    const prompt = promptSendBody(cpFetch).content;
    expect(prompt).toContain("fix the flaky test");
    expect(prompt).not.toContain("!model");
    expect(prompt).not.toContain("!reasoning");
    expect(log.info).toHaveBeenCalledWith(
      "session.created",
      expect.objectContaining({ model: "openai/gpt-5.6-sol", inline_model_override: true })
    );
  });

  it("refuses an incompatible inline model without switching harnesses or sending a prompt", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({ ...defaultConfig, harness: "claude" });
    const env = createMockEnv();
    const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
    vi.stubGlobal("fetch", githubFetch);

    expect(await run(env, createMockLogger(), "@test-bot[bot] !model:gpt-5.6-sol fix it")).toEqual({
      outcome: "skipped",
      skip_reason: "harness_model_incompatible",
    });
    expect(modelPreferencesFetched(env)).toBe(true);
    expect(getControlPlaneFetch(env).mock.calls).toHaveLength(1);
    expect(postReaction).not.toHaveBeenCalled();
    expect(githubFetch).toHaveBeenCalledTimes(1);
    const comment = JSON.parse(githubFetch.mock.calls[0][1].body).body;
    expect(comment).toContain('Model "openai/gpt-5.6-sol" cannot run on the Claude Agent harness.');
    expect(comment).toContain("`!model`");
    expect(comment).toContain("default model");
    expect(comment).toContain("GitHub integration harness");
  });

  it("applies a reasoning-only flag to the configured model", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      model: TEST_MODELS.reasoning,
    });
    const env = createMockEnv();

    await run(env, createMockLogger(), "@test-bot[bot] !reasoning high fix it");

    expect(sessionCreateBody(getControlPlaneFetch(env))).toMatchObject({
      model: TEST_MODELS.reasoning,
      reasoningEffort: "high",
    });
  });

  it("treats flags after the request text as prompt content", async () => {
    const env = createMockEnv();

    await run(
      env,
      createMockLogger(),
      "@test-bot[bot] explain what !model openai/gpt-5.6-sol does"
    );

    const cpFetch = getControlPlaneFetch(env);
    expect(sessionCreateBody(cpFetch).model).toBe(TEST_MODELS.default);
    expect(promptSendBody(cpFetch).content).toContain("!model openai/gpt-5.6-sol");
  });

  it.each([
    {
      name: "a disabled model",
      body: "@test-bot[bot] !model anthropic/claude-sonnet-4-6 fix it",
      reason: "invalid_inline_flags",
      message: "I couldn't start a session. Model `anthropic/claude-sonnet-4-6` is not enabled.",
    },
    {
      name: "unsupported reasoning",
      body: "@test-bot[bot] !reasoning low fix it",
      reason: "invalid_inline_flags",
      message: `Reasoning effort \`low\` is not valid for \`${TEST_MODELS.default}\`.`,
    },
    {
      name: "a duplicate flag",
      body: "@test-bot[bot] !model gpt-5.6-sol !model gpt-5.6-sol fix it",
      reason: "invalid_inline_flags",
      message: "The !model flag can only be specified once.",
    },
  ])("comments and skips the session for $name", async ({ body, reason, message }) => {
    const env = createMockEnv();
    const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
    vi.stubGlobal("fetch", githubFetch);

    expect(await run(env, createMockLogger(), body)).toEqual({
      outcome: "skipped",
      skip_reason: reason,
    });

    const cpFetch = getControlPlaneFetch(env);
    expect(cpFetch.mock.calls.some(([url]) => url === "https://internal/sessions")).toBe(false);
    expect(postReaction).not.toHaveBeenCalled();
    expect(githubFetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/widgets/issues/42/comments",
      expect.objectContaining({ method: "POST" })
    );
    expect(JSON.parse(githubFetch.mock.calls[0][1].body).body).toContain(message);
  });

  it("comments and skips when enabled models cannot be loaded", async () => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /\/model-preferences/, () =>
      Response.json({ error: "unavailable" }, { status: 503 })
    );
    const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
    vi.stubGlobal("fetch", githubFetch);

    expect(
      await run(env, createMockLogger(), "@test-bot[bot] !model openai/gpt-5.6-sol fix it")
    ).toEqual({ outcome: "skipped", skip_reason: "model_preferences_unavailable" });
    expect(
      getControlPlaneFetch(env).mock.calls.some(([url]) => url === "https://internal/sessions")
    ).toBe(false);
    expect(JSON.parse(githubFetch.mock.calls[0][1].body).body).toMatch(/try again/);
  });

  it("checks sender gating before reacting to flags", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({ ...defaultConfig, allowedTriggerUsers: [] });
    const env = createMockEnv();
    const githubFetch = vi.fn();
    vi.stubGlobal("fetch", githubFetch);

    expect(await run(env, createMockLogger(), "@test-bot[bot] !model nope fix it")).toEqual({
      outcome: "skipped",
      skip_reason: "sender_not_allowed",
    });
    expect(githubFetch).not.toHaveBeenCalled();
  });

  it("throws so delivery can retry when the rejection comment fails", async () => {
    const env = createMockEnv();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 500 })));

    await expect(run(env, createMockLogger(), "@test-bot[bot] !model nope fix it")).rejects.toThrow(
      "Session refusal comment failed: invalid_inline_flags"
    );
  });
});

describe("handlePullRequestOpened", () => {
  it("creates session, posts reaction, and sends code review prompt", async () => {
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-0");

    expect(result).toEqual({
      outcome: "processed",
      session_id: "session-123",
      message_id: "msg-456",
      handler_action: "auto_review",
    });
    expect(generateInstallationToken).toHaveBeenCalled();
    expect(postReaction).toHaveBeenCalledWith(
      "test-installation-token",
      "https://api.github.com/repos/acme/widgets/issues/42/reactions",
      "eyes",
      "Open-Inspect"
    );

    const cpFetch = getControlPlaneFetch(env);
    expect(sessionFlowCalls(env)).toHaveLength(4);

    const sessionBody = sessionCreateBody(cpFetch);
    expect(sessionBody.repoOwner).toBe("acme");
    expect(sessionBody.repoName).toBe("widgets");
    expect(sessionBody.title).toContain("Review PR #42");
    expect(sessionBody.scmLogin).toBe("alice");
    expect(sessionBody.scmAvatarUrl).toBe("https://avatars.githubusercontent.com/u/1001");
    // Identity travels via the signed actor assertion, never the body.
    expect(sessionBody).not.toHaveProperty("scmUserId");
    expect(sessionBody).not.toHaveProperty("spawnSource");

    const promptBody = promptSendBody(cpFetch);
    expect(promptBody.source).toBe("github");
    expect(promptBody).not.toHaveProperty("authorId");
    expect(promptBody.content).toContain("Pull Request #42");

    expect(log.info).toHaveBeenCalledWith(
      "session.created",
      expect.objectContaining({ action: "auto_review" })
    );
  });

  it("rejects a malformed session creation response before sending a prompt", async () => {
    const env = createMockEnv();
    const cpFetch = getControlPlaneFetch(env);
    cpFetch.mockImplementation((url: string) => {
      if (url.startsWith("https://internal/github/route?")) {
        return Promise.resolve(Response.json({ teamId: null, via: "workspace" }));
      }
      if (url === "https://internal/sessions") {
        return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      }
      if (/\/sessions\/.+\/prompt$/.test(url)) {
        return Promise.resolve(
          new Response(JSON.stringify({ messageId: "msg-456" }), { status: 200 })
        );
      }
      return Promise.resolve(new Response("Not found", { status: 404 }));
    });
    const log = createMockLogger();

    await expect(
      handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-0")
    ).rejects.toThrow("Session creation failed: invalid response");

    expect(sessionFlowCalls(env)).toHaveLength(2);
  });

  it("returns early for draft PRs", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload: PullRequestOpenedPayload = {
      ...pullRequestOpenedPayload,
      pull_request: { ...pullRequestOpenedPayload.pull_request, draft: true },
    };

    const result = await handlePullRequestOpened(env, log, payload, "trace-0");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "draft_pr" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.draft_pr_skipped", expect.anything());
  });

  it("reviews a bot-authored PR when the bot is an allowed trigger user", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["test-bot[bot]"],
    });
    const env = createMockEnv();
    const log = createMockLogger();
    const payload: PullRequestOpenedPayload = {
      ...pullRequestOpenedPayload,
      pull_request: {
        ...pullRequestOpenedPayload.pull_request,
        user: { login: "test-bot[bot]" },
      },
      sender: {
        login: "test-bot[bot]",
        id: 1004,
        avatar_url: "https://avatars.githubusercontent.com/u/1004",
      },
    };

    const result = await handlePullRequestOpened(env, log, payload, "trace-0");

    expect(result).toEqual({
      outcome: "processed",
      session_id: "session-123",
      message_id: "msg-456",
      handler_action: "auto_review",
    });
    expect(sessionCreateBody(getControlPlaneFetch(env)).scmLogin).toBe("test-bot[bot]");
    expect(promptSendBody(getControlPlaneFetch(env)).content).toContain('"event": "COMMENT"');
  });

  it("approves a bot-authored PR when a separate reviewer App submits the review", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["test-bot[bot]"],
    });
    const env = { ...createMockEnv(), GITHUB_REVIEWER_USERNAME: "test-reviewer[bot]" };
    const log = createMockLogger();
    const payload: PullRequestOpenedPayload = {
      ...pullRequestOpenedPayload,
      pull_request: {
        ...pullRequestOpenedPayload.pull_request,
        user: { login: "test-bot[bot]" },
      },
      sender: {
        login: "test-bot[bot]",
        id: 1004,
        avatar_url: "https://avatars.githubusercontent.com/u/1004",
      },
    };

    await handlePullRequestOpened(env, log, payload, "trace-0");

    const content = promptSendBody(getControlPlaneFetch(env)).content;
    // The reviewer App is not the PR's author, so GitHub accepts an approval.
    expect(content).toContain('"event": "<APPROVE, REQUEST_CHANGES, or COMMENT>"');
    expect(content).toContain("/sessions/$session_id/review-token");
  });

  it("still comments on a PR the reviewer App itself opened", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["test-reviewer[bot]"],
    });
    const env = { ...createMockEnv(), GITHUB_REVIEWER_USERNAME: "test-reviewer[bot]" };
    const log = createMockLogger();
    const payload: PullRequestOpenedPayload = {
      ...pullRequestOpenedPayload,
      pull_request: {
        ...pullRequestOpenedPayload.pull_request,
        user: { login: "test-reviewer[bot]" },
      },
      sender: {
        login: "test-reviewer[bot]",
        id: 1005,
        avatar_url: "https://avatars.githubusercontent.com/u/1005",
      },
    };

    await handlePullRequestOpened(env, log, payload, "trace-0");

    expect(promptSendBody(getControlPlaneFetch(env)).content).toContain('"event": "COMMENT"');
  });

  it("omits the reviewer token fetch when no reviewer App is configured", async () => {
    const env = createMockEnv();
    const log = createMockLogger();

    await handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-0");

    expect(promptSendBody(getControlPlaneFetch(env)).content).not.toContain("review-token");
  });

  it("rejects a bot-authored PR when the bot is not an allowed trigger user", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["alice"],
    });
    const env = createMockEnv();
    const log = createMockLogger();
    const payload: PullRequestOpenedPayload = {
      ...pullRequestOpenedPayload,
      pull_request: {
        ...pullRequestOpenedPayload.pull_request,
        user: { login: "test-bot[bot]" },
      },
      sender: {
        login: "test-bot[bot]",
        id: 1004,
        avatar_url: "https://avatars.githubusercontent.com/u/1004",
      },
    };

    const result = await handlePullRequestOpened(env, log, payload, "trace-0");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "sender_not_allowed" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
  });

  it("returns early when autoReviewOnOpen is false", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      autoReviewOnOpen: false,
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-0");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "auto_review_disabled" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.auto_review_disabled", expect.anything());
  });

  it("returns early when repo not in enabledRepos", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      enabledRepos: ["other/repo"],
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-0");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "repo_not_enabled" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.repo_not_enabled", expect.anything());
  });

  it("fail-closed config skips auto-review (autoReviewOnOpen: false)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      autoReviewOnOpen: false,
      enabledRepos: null,
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handlePullRequestOpened(
      env,
      log,
      pullRequestOpenedPayload,
      "trace-failclosed"
    );

    expect(result).toEqual({ outcome: "skipped", skip_reason: "auto_review_disabled" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.auto_review_disabled", expect.anything());
  });

  it("uses config.model instead of env.DEFAULT_MODEL", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      model: TEST_MODELS.default,
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-0");

    const cpFetch = getControlPlaneFetch(env);
    const sessionBody = sessionCreateBody(cpFetch);
    expect(sessionBody.model).toBe(TEST_MODELS.default);
  });

  it("passes reasoningEffort from config to session creation", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      model: TEST_MODELS.reasoning,
      reasoningEffort: "high",
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-0");

    const cpFetch = getControlPlaneFetch(env);
    const sessionBody = sessionCreateBody(cpFetch);
    expect(sessionBody.reasoningEffort).toBe("high");
  });
});

describe("isReviewRequestedForBot", () => {
  const requestFor = (login: string) => ({ requested_reviewer: { login } });

  it("accepts the bot login and the configured reviewer App login", () => {
    const env = { ...createMockEnv(), GITHUB_REVIEWER_USERNAME: " test-reviewer[bot] " } as Env;
    const logins = reviewRequestLogins(env);

    expect(isReviewRequestedForBot(requestFor("test-bot[bot]"), logins)).toBe(true);
    expect(isReviewRequestedForBot(requestFor("test-reviewer[bot]"), logins)).toBe(true);
    expect(isReviewRequestedForBot(requestFor("someone-else"), logins)).toBe(false);
  });

  it("accepts only the bot login when no reviewer App login is configured", () => {
    for (const reviewer of [undefined, "", "   "]) {
      const env = { ...createMockEnv(), GITHUB_REVIEWER_USERNAME: reviewer } as Env;
      const logins = reviewRequestLogins(env);

      expect(isReviewRequestedForBot(requestFor("test-bot[bot]"), logins)).toBe(true);
      expect(isReviewRequestedForBot(requestFor("test-reviewer[bot]"), logins)).toBe(false);
      expect(isReviewRequestedForBot(requestFor(""), logins)).toBe(false);
    }
  });
});

describe("handleReviewRequested", () => {
  it("creates session, posts reaction, and sends prompt", async () => {
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleReviewRequested(env, log, reviewRequestedPayload, "trace-1");

    expect(result).toEqual({
      outcome: "processed",
      session_id: "session-123",
      message_id: "msg-456",
      handler_action: "review",
    });
    expect(generateInstallationToken).toHaveBeenCalledWith({
      appId: "12345",
      privateKey: "test-key",
      installationId: "67890",
      userAgent: "Open-Inspect",
    });

    expect(postReaction).toHaveBeenCalledWith(
      "test-installation-token",
      "https://api.github.com/repos/acme/widgets/issues/42/reactions",
      "eyes",
      "Open-Inspect"
    );

    const cpFetch = getControlPlaneFetch(env);
    expect(sessionFlowCalls(env)).toHaveLength(5);

    // Verify session creation
    const sessionBody = sessionCreateBody(cpFetch);
    expect(sessionBody.repoOwner).toBe("acme");
    expect(sessionBody.repoName).toBe("widgets");
    expect(sessionBody.title).toContain("Review PR #42");
    expect(sessionBody.scmLogin).toBe("alice");
    expect(sessionBody.scmAvatarUrl).toBe("https://avatars.githubusercontent.com/u/1001");
    // Identity travels via the signed actor assertion, never the body.
    expect(sessionBody).not.toHaveProperty("scmUserId");
    expect(sessionBody).not.toHaveProperty("spawnSource");

    // Verify prompt sending
    const promptBody = findCallBody(cpFetch, /^https:\/\/internal\/sessions\/session-123\/prompt$/);
    expect(promptBody.source).toBe("github");
    expect(promptBody).not.toHaveProperty("authorId");
    expect(promptBody.content).toContain("Pull Request #42");
    expect(promptBody.content).toContain("acme/widgets");
    expect(promptBody.content).toContain("gh pr diff 42");

    // Verify logging
    expect(log.info).toHaveBeenCalledWith(
      "session.created",
      expect.objectContaining({
        session_id: "session-123",
        action: "review",
      })
    );
    expect(log.info).toHaveBeenCalledWith(
      "prompt.sent",
      expect.objectContaining({
        session_id: "session-123",
        message_id: "msg-456",
      })
    );

    // The new review claims its PR, actorless, after the session exists and before its prompt.
    const urls = cpFetch.mock.calls.map(([url]) => String(url));
    const supersedeAt = urls.indexOf(SUPERSEDE_URL);
    expect(supersedeAt).toBeGreaterThan(urls.indexOf("https://internal/sessions"));
    expect(urls.findIndex((url) => url.endsWith("/prompt"))).toBeGreaterThan(supersedeAt);
    const supersede = cpFetch.mock.calls[supersedeAt][1] as RequestInit;
    expect(new Headers(supersede.headers).has("X-OpenInspect-Actor")).toBe(false);
    expect(JSON.parse(String(supersede.body))).toEqual({
      sessionId: "session-123",
      repositoryId: 99,
      pullNumber: 42,
    });
  });

  it.each(["review_superseded", "SESSION_NOT_PROMPTABLE"])(
    "skips when a newer review displaced this one before its prompt (%s)",
    async (code) => {
      const env = createMockEnv();
      mockControlPlaneResponse(env, /\/sessions\/.+\/prompt$/, () =>
        Response.json({ error: "replaced", code }, { status: 409 })
      );

      await expect(
        handleReviewRequested(env, createMockLogger(), reviewRequestedPayload, "trace-replaced")
      ).resolves.toEqual({ outcome: "skipped", skip_reason: "review_superseded" });
    }
  );

  it("still fails on any other prompt refusal", async () => {
    const env = createMockEnv();
    mockControlPlaneResponse(env, /\/sessions\/.+\/prompt$/, () =>
      Response.json({ error: "sandbox", code: "SANDBOX_RECOVERY_REQUIRED" }, { status: 409 })
    );

    await expect(
      handleReviewRequested(env, createMockLogger(), reviewRequestedPayload, "trace-other")
    ).rejects.toThrow("Prompt delivery failed: 409");
  });

  it("still prompts when supersession is unavailable", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    mockControlPlaneResponse(
      env,
      /^https:\/\/internal\/github\/reviews\/supersede$/,
      () => new Response("unavailable", { status: 503 })
    );

    await expect(
      handleReviewRequested(env, log, reviewRequestedPayload, "trace-unavailable")
    ).resolves.toMatchObject({ outcome: "processed", session_id: "session-123" });
    expect(log.warn).toHaveBeenCalledWith(
      "review.supersession_failed",
      expect.objectContaining({ session_id: "session-123" })
    );
  });

  it("does not supersede for a mention session", async () => {
    const env = createMockEnv();
    await handleIssueComment(env, createMockLogger(), issueCommentPayload, "trace-mention");
    expect(
      getControlPlaneFetch(env).mock.calls.some(([url]) => String(url) === SUPERSEDE_URL)
    ).toBe(false);
  });

  it("encodes nested repository owners in the reaction URL", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload = {
      ...reviewRequestedPayload,
      repository: {
        ...reviewRequestedPayload.repository,
        owner: { login: "group/platform" },
      },
    };

    await handleReviewRequested(env, log, payload, "trace-nested-owner");

    expect(postReaction).toHaveBeenCalledWith(
      "test-installation-token",
      "https://api.github.com/repos/group%2Fplatform/widgets/issues/42/reactions",
      "eyes",
      "Open-Inspect"
    );
  });

  it("returns early if reviewer is not the bot", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload = { ...reviewRequestedPayload, requested_reviewer: { login: "someone-else" } };

    const result = await handleReviewRequested(env, log, payload, "trace-1");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "review_not_for_bot" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.review_not_for_bot", expect.anything());
  });

  it("accepts a request aimed at the reviewer App's login when one is configured", async () => {
    const env = { ...createMockEnv(), GITHUB_REVIEWER_USERNAME: "test-reviewer[bot]" } as Env;
    const log = createMockLogger();
    const payload = {
      ...reviewRequestedPayload,
      requested_reviewer: { login: "test-reviewer[bot]" },
    };

    const result = await handleReviewRequested(env, log, payload, "trace-reviewer-login");

    expect(result).not.toEqual({ outcome: "skipped", skip_reason: "review_not_for_bot" });
    expect(generateInstallationToken).toHaveBeenCalled();
  });

  it("still rejects the reviewer App's login when none is configured", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload = {
      ...reviewRequestedPayload,
      requested_reviewer: { login: "test-reviewer[bot]" },
    };

    const result = await handleReviewRequested(env, log, payload, "trace-no-reviewer-login");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "review_not_for_bot" });
  });

  it("returns early if no reviewer specified", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload = { ...reviewRequestedPayload, requested_reviewer: undefined };

    const result = await handleReviewRequested(env, log, payload, "trace-1");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "review_not_for_bot" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
  });

  it.each([
    { author: "alice", commentOnly: false },
    { author: "test-bot[bot]", commentOnly: true },
    { author: "Test-Bot[bot]", commentOnly: true },
  ])(
    "limits the review of a PR authored by $author to COMMENT: $commentOnly",
    async ({ author, commentOnly }) => {
      const env = createMockEnv();
      const payload: ReviewRequestedPayload = {
        ...reviewRequestedPayload,
        pull_request: { ...reviewRequestedPayload.pull_request, user: { login: author } },
      };

      await handleReviewRequested(env, createMockLogger(), payload, "trace-self-review");

      const { content } = promptSendBody(getControlPlaneFetch(env));
      expect(content.includes("APPROVE")).toBe(!commentOnly);
      expect(content.includes("REQUEST_CHANGES")).toBe(!commentOnly);
      expect(content.includes("Use COMMENT because GitHub does not allow")).toBe(commentOnly);
    }
  );

  it("returns early when repo not in enabledRepos", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      enabledRepos: ["other/repo"],
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleReviewRequested(env, log, reviewRequestedPayload, "trace-1");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "repo_not_enabled" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.repo_not_enabled", expect.anything());
  });
});

describe("review session marking", () => {
  // Only a session marked as a review may mint the reviewer App's token, so a mention
  // answered on the PR or in a review thread can never approve under that App.
  it.each([
    {
      action: "review",
      githubReview: true,
      run: (env: Env) =>
        handleReviewRequested(env, createMockLogger(), reviewRequestedPayload, "trace-mark"),
    },
    {
      action: "auto_review",
      githubReview: true,
      run: (env: Env) =>
        handlePullRequestOpened(env, createMockLogger(), pullRequestOpenedPayload, "trace-mark"),
    },
    {
      action: "review command",
      githubReview: true,
      run: (env: Env) =>
        handleIssueComment(env, createMockLogger(), reviewCommandPayload, "trace-mark"),
    },
    {
      action: "comment",
      githubReview: false,
      run: (env: Env) =>
        handleIssueComment(env, createMockLogger(), issueCommentPayload, "trace-mark"),
    },
    {
      action: "review_comment",
      githubReview: false,
      run: (env: Env) =>
        handleReviewComment(env, createMockLogger(), reviewCommentPayload, "trace-mark"),
    },
  ])("marks a $action session githubReview=$githubReview", async ({ githubReview, run }) => {
    const env = createMockEnv();

    await run(env);

    expect(sessionCreateBody(getControlPlaneFetch(env)).githubReview).toBe(githubReview);
  });
});

describe("bot login matching", () => {
  const recasedBotLogin = "Test-Bot[bot]";
  const recasedBotSender = {
    login: recasedBotLogin,
    id: 2001,
    avatar_url: "https://avatars.githubusercontent.com/u/2001",
  };

  it.each([
    { login: "test-bot[bot]", forBot: true },
    { login: recasedBotLogin, forBot: true },
    { login: "test-bot", forBot: false },
    { login: "someone-else", forBot: false },
  ])("routes a review request for $login to the bot: $forBot", ({ login, forBot }) => {
    expect(isReviewRequestedForBot({ requested_reviewer: { login } }, ["test-bot[bot]"])).toBe(
      forBot
    );
  });

  it("routes a review request for the reviewer App when its configured login differs in case", async () => {
    const env = { ...createMockEnv(), GITHUB_REVIEWER_USERNAME: "Test-Reviewer[bot]" } as Env;
    const logins = reviewRequestLogins(env);
    const payload = {
      ...reviewRequestedPayload,
      requested_reviewer: { login: "test-reviewer[bot]" },
    };

    expect(isReviewRequestedForBot(payload, logins)).toBe(true);
    const result = await handleReviewRequested(env, createMockLogger(), payload, "trace-case");
    expect(result).toMatchObject({ outcome: "processed", handler_action: "review" });
  });

  it("comments on a PR the reviewer App opened when its configured login differs in case", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["test-reviewer[bot]"],
    });
    const env = { ...createMockEnv(), GITHUB_REVIEWER_USERNAME: "Test-Reviewer[bot]" } as Env;
    const payload: PullRequestOpenedPayload = {
      ...pullRequestOpenedPayload,
      pull_request: {
        ...pullRequestOpenedPayload.pull_request,
        user: { login: "test-reviewer[bot]" },
      },
      sender: {
        login: "test-reviewer[bot]",
        id: 1005,
        avatar_url: "https://avatars.githubusercontent.com/u/1005",
      },
    };

    await handlePullRequestOpened(env, createMockLogger(), payload, "trace-case");

    expect(promptSendBody(getControlPlaneFetch(env)).content).toContain('"event": "COMMENT"');
  });

  it("reviews when the requested reviewer differs from the bot login only in case", async () => {
    const env = createMockEnv();
    const payload = { ...reviewRequestedPayload, requested_reviewer: { login: recasedBotLogin } };

    const result = await handleReviewRequested(env, createMockLogger(), payload, "trace-case");

    expect(result).toMatchObject({ outcome: "processed", handler_action: "review" });
  });

  it("ignores the bot's own PR comment when its login differs only in case", async () => {
    const payload: IssueCommentPayload = { ...issueCommentPayload, sender: recasedBotSender };

    const result = await handleIssueComment(
      createMockEnv(),
      createMockLogger(),
      payload,
      "trace-case"
    );

    expect(result).toEqual({ outcome: "skipped", skip_reason: "self_comment" });
  });

  it("ignores the bot's own review comment when its login differs only in case", async () => {
    const payload: ReviewCommentPayload = { ...reviewCommentPayload, sender: recasedBotSender };

    const result = await handleReviewComment(
      createMockEnv(),
      createMockLogger(),
      payload,
      "trace-case"
    );

    expect(result).toEqual({ outcome: "skipped", skip_reason: "self_comment" });
  });
});

describe("handleIssueComment", () => {
  it("creates session and sends prompt for PR comment with @mention", async () => {
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleIssueComment(env, log, issueCommentPayload, "trace-2");

    expect(result).toEqual({
      outcome: "processed",
      session_id: "session-123",
      message_id: "msg-456",
      handler_action: "comment",
    });
    expect(postReaction).toHaveBeenCalledWith(
      "test-installation-token",
      "https://api.github.com/repos/acme/widgets/issues/comments/100/reactions",
      "eyes",
      "Open-Inspect"
    );

    const cpFetch = getControlPlaneFetch(env);
    expect(sessionFlowCalls(env)).toHaveLength(4);

    const sessionBody = sessionCreateBody(cpFetch);
    expect(sessionBody.scmLogin).toBe("bob");
    expect(sessionBody.scmAvatarUrl).toBe("https://avatars.githubusercontent.com/u/1002");
    // Identity travels via the signed actor assertion, never the body.
    expect(sessionBody).not.toHaveProperty("scmUserId");
    expect(sessionBody).not.toHaveProperty("spawnSource");

    const promptBody = promptSendBody(cpFetch);
    expect(promptBody.content).toContain("please fix the error handling");
    expect(promptBody.content).not.toContain("@test-bot[bot]");
    expect(promptBody).not.toHaveProperty("authorId");
  });

  it("returns early if not a PR", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload: IssueCommentPayload = {
      ...issueCommentPayload,
      issue: { number: 42, title: "Bug report", pull_request: undefined },
    };

    const result = await handleIssueComment(env, log, payload, "trace-2");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "not_a_pr" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.not_a_pr", expect.anything());
  });

  it("returns early if no @mention", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload: IssueCommentPayload = {
      ...issueCommentPayload,
      comment: { ...issueCommentPayload.comment, body: "just a regular comment" },
    };

    const result = await handleIssueComment(env, log, payload, "trace-2");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "no_mention" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
  });

  it("does not treat a longer username prefix as an @mention", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload: IssueCommentPayload = {
      ...issueCommentPayload,
      comment: {
        ...issueCommentPayload.comment,
        body: "Please ask @test-bot[bot]-clone to handle this.",
      },
    };

    const result = await handleIssueComment(env, log, payload, "trace-2");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "no_mention" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
  });

  it("returns early if comment is from the bot (loop prevention)", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload: IssueCommentPayload = {
      ...issueCommentPayload,
      sender: {
        login: "test-bot[bot]",
        id: 2001,
        avatar_url: "https://avatars.githubusercontent.com/u/2001",
      },
    };

    const result = await handleIssueComment(env, log, payload, "trace-2");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "self_comment" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.self_comment_ignored", expect.anything());
  });

  it("returns early when repo not in enabledRepos", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      enabledRepos: ["other/repo"],
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleIssueComment(env, log, issueCommentPayload, "trace-2");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "repo_not_enabled" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.repo_not_enabled", expect.anything());
  });
});

describe("review command", () => {
  it("starts the review a review request starts", async () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    vi.mocked(fetchPullRequest).mockResolvedValue({
      ...reviewRequestedPayload.pull_request,
      head: { ref: "feature/cache", sha: headSha },
      state: "open",
    });
    const env: Env = { ...createMockEnv(), WEB_APP_URL: "https://app.example.com/" };
    const log = createMockLogger();

    const result = await handleIssueComment(env, log, reviewCommandPayload, "trace-cmd");

    expect(result).toEqual({
      outcome: "processed",
      session_id: "session-123",
      message_id: "msg-456",
      handler_action: "review",
    });
    expect(fetchPullRequest).toHaveBeenCalledWith(
      "test-installation-token",
      "acme",
      "widgets",
      42,
      "Open-Inspect"
    );
    expect(postReaction).toHaveBeenCalledWith(
      "test-installation-token",
      "https://api.github.com/repos/acme/widgets/issues/comments/101/reactions",
      "eyes",
      "Open-Inspect"
    );
    const cpFetch = getControlPlaneFetch(env);
    expect(sessionCreateBody(cpFetch).title).toContain("Review PR #42");
    expect(sessionCreateBody(cpFetch).githubReview).toBe(true);
    const prompt = promptSendBody(cpFetch).content;
    expect(prompt).toContain("You are reviewing Pull Request #42");
    expect(prompt).toContain("gh pr diff 42");
    // Its status sits on the head it reviews, and it supersedes the PR's previous review.
    expect(postCommitStatus).toHaveBeenCalledWith(
      "test-installation-token",
      expect.objectContaining({ sha: headSha, state: "pending" }),
      "Open-Inspect"
    );
    expect(cpFetch.mock.calls.some(([url]) => url === SUPERSEDE_URL)).toBe(true);
  });

  it.each(["@test-bot[bot] review", "/oi-review"])("starts a review from %j", async (body) => {
    const env = createMockEnv();
    const payload = { ...reviewCommandPayload, comment: { ...reviewCommandPayload.comment, body } };

    const result = await handleIssueComment(env, createMockLogger(), payload, "trace-cmd");

    expect(result).toMatchObject({ outcome: "processed", handler_action: "review" });
    expect(sessionCreateBody(getControlPlaneFetch(env)).githubReview).toBe(true);
  });

  it("leaves a longer request to the comment flow", async () => {
    const env = createMockEnv();
    const body = "@test-bot[bot] review this please";
    const payload = { ...reviewCommandPayload, comment: { ...reviewCommandPayload.comment, body } };

    const result = await handleIssueComment(env, createMockLogger(), payload, "trace-cmd");

    expect(result).toMatchObject({ handler_action: "comment" });
    expect(fetchPullRequest).not.toHaveBeenCalled();
  });

  it("ignores a comment that is neither a command nor a mention", async () => {
    const env = createMockEnv();
    const payload = {
      ...reviewCommandPayload,
      comment: { ...reviewCommandPayload.comment, body: "/oi-review please" },
    };

    const result = await handleIssueComment(env, createMockLogger(), payload, "trace-cmd");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "no_mention" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
  });

  it.each(["@test-bot[bot] review", "/oi-review"])(
    "ignores %j from the bot itself",
    async (body) => {
      const env = createMockEnv();
      const payload: IssueCommentPayload = {
        ...reviewCommandPayload,
        comment: { ...reviewCommandPayload.comment, body },
        sender: { login: "test-bot[bot]", id: 2001, avatar_url: "https://avatars/2001" },
      };

      const result = await handleIssueComment(env, createMockLogger(), payload, "trace-cmd");

      expect(result).toEqual({ outcome: "skipped", skip_reason: "self_comment" });
      expect(fetchPullRequest).not.toHaveBeenCalled();
    }
  );

  it("skips a pull request that is no longer open", async () => {
    vi.mocked(fetchPullRequest).mockResolvedValue({
      ...reviewRequestedPayload.pull_request,
      state: "closed",
    });
    const env = createMockEnv();

    const result = await handleIssueComment(env, createMockLogger(), reviewCommandPayload, "t");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "pull_request_not_open" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
  });

  it("fails the delivery when the pull request cannot be read", async () => {
    vi.mocked(fetchPullRequest).mockResolvedValue(null);
    const env = createMockEnv();

    await expect(
      handleIssueComment(env, createMockLogger(), reviewCommandPayload, "t")
    ).rejects.toThrow("pull request #42 could not be read");
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
  });

  it("still applies the sender allowlist", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({ ...defaultConfig, allowedTriggerUsers: [] });
    const env = createMockEnv();

    const result = await handleIssueComment(env, createMockLogger(), reviewCommandPayload, "t");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "sender_not_allowed" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
  });
});

describe("handleReviewComment", () => {
  it("creates session and sends prompt with file context", async () => {
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleReviewComment(env, log, reviewCommentPayload, "trace-3");

    expect(result).toEqual({
      outcome: "processed",
      session_id: "session-123",
      message_id: "msg-456",
      handler_action: "review_comment",
    });
    expect(postReaction).toHaveBeenCalledWith(
      "test-installation-token",
      "https://api.github.com/repos/acme/widgets/pulls/comments/200/reactions",
      "eyes",
      "Open-Inspect"
    );

    const cpFetch = getControlPlaneFetch(env);

    const sessionBody = sessionCreateBody(cpFetch);
    expect(sessionBody.scmLogin).toBe("carol");
    expect(sessionBody.scmAvatarUrl).toBe("https://avatars.githubusercontent.com/u/1003");
    // Identity travels via the signed actor assertion, never the body.
    expect(sessionBody).not.toHaveProperty("scmUserId");
    expect(sessionBody).not.toHaveProperty("spawnSource");

    const promptBody = promptSendBody(cpFetch);
    expect(promptBody.content).toContain("src/cache.ts");
    expect(promptBody.content).toContain("const cache = new Map()");
    expect(promptBody.content).toContain("comments/200/replies");
    expect(promptBody).not.toHaveProperty("authorId");
  });

  it("replies to the thread's top-level comment when mentioned in a reply", async () => {
    const env = createMockEnv();
    // Parse through the webhook schema, as index.ts does, so a field it drops never arrives.
    // GitHub's replies endpoint only accepts a top-level review comment id.
    const payload = reviewCommentPayloadSchema.parse({
      ...reviewCommentPayload,
      comment: { ...reviewCommentPayload.comment, id: 201, in_reply_to_id: 200 },
    });

    await handleReviewComment(env, createMockLogger(), payload, "trace-reply");

    // The reaction stays on the comment that mentioned the bot.
    expect(postReaction).toHaveBeenCalledWith(
      "test-installation-token",
      "https://api.github.com/repos/acme/widgets/pulls/comments/201/reactions",
      "eyes",
      "Open-Inspect"
    );
    const content = promptSendBody(getControlPlaneFetch(env)).content;
    expect(content).toContain("comments/200/replies");
    expect(content).not.toContain("comments/201/replies");
  });

  it("returns early if no @mention", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload: ReviewCommentPayload = {
      ...reviewCommentPayload,
      comment: { ...reviewCommentPayload.comment, body: "just a comment" },
    };

    const result = await handleReviewComment(env, log, payload, "trace-3");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "no_mention" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
  });

  it("returns early if comment is from the bot (loop prevention)", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload: ReviewCommentPayload = {
      ...reviewCommentPayload,
      sender: {
        login: "test-bot[bot]",
        id: 2001,
        avatar_url: "https://avatars.githubusercontent.com/u/2001",
      },
    };

    const result = await handleReviewComment(env, log, payload, "trace-3");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "self_comment" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
  });

  it("returns early when repo not in enabledRepos", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      enabledRepos: ["other/repo"],
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleReviewComment(env, log, reviewCommentPayload, "trace-3");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "repo_not_enabled" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.repo_not_enabled", expect.anything());
  });
});

describe("error handling", () => {
  it("throws when session creation fails", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    let finishReaction!: (ok: boolean) => void;
    vi.mocked(postReaction).mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finishReaction = resolve;
      })
    );
    mockControlPlaneResponse(
      env,
      /^https:\/\/internal\/sessions$/,
      () => new Response("Internal Server Error", { status: 500 })
    );

    const handlerPromise = handleReviewRequested(env, log, reviewRequestedPayload, "trace-err");
    let handlerSettled = false;
    void handlerPromise
      .finally(() => {
        handlerSettled = true;
      })
      .catch(() => {});
    await vi.waitFor(() => expect(getControlPlaneFetch(env)).toHaveBeenCalled());
    expect(handlerSettled).toBe(false);

    finishReaction(true);
    await expect(handlerPromise).rejects.toThrow("Session creation failed: 500");
  });

  it("proceeds with session even if reaction fails", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    vi.mocked(postReaction).mockResolvedValue(false);

    await handleReviewRequested(env, log, reviewRequestedPayload, "trace-reaction");

    // Session should still be created despite reaction failure
    expect(sessionFlowCalls(env)).toHaveLength(5);
    expect(log.warn).toHaveBeenCalledWith("acknowledgment.failed", expect.any(Object));
  });
});

describe("integration config", () => {
  it("fetches config with the correct repo and logger", async () => {
    const env = createMockEnv();
    const log = createMockLogger();

    await handleReviewRequested(env, log, reviewRequestedPayload, "trace-config");

    expect(getGitHubConfig).toHaveBeenCalledWith(env, "acme/widgets", log);
  });

  it("uses config.model in session creation", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      model: TEST_MODELS.reasoning,
      reasoningEffort: "high",
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handleReviewRequested(env, log, reviewRequestedPayload, "trace-model");

    const cpFetch = getControlPlaneFetch(env);
    const sessionBody = sessionCreateBody(cpFetch);
    expect(sessionBody.model).toBe(TEST_MODELS.reasoning);
    expect(sessionBody.reasoningEffort).toBe("high");
  });

  it("always sends a harness, defaulting to the built-in one when unconfigured", async () => {
    const env = createMockEnv();
    const log = createMockLogger();

    await handleReviewRequested(env, log, reviewRequestedPayload, "trace-no-harness");

    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.harness).toBe("opencode");
  });

  it("sends the configured harness for every session-creating trigger", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      model: TEST_MODELS.default,
      harness: "claude",
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handleReviewRequested(env, log, reviewRequestedPayload, "trace-harness-1");
    expect(sessionCreateBody(getControlPlaneFetch(env)).harness).toBe("claude");

    const env2 = createMockEnv();
    await handlePullRequestOpened(
      env2,
      createMockLogger(),
      pullRequestOpenedPayload,
      "trace-harness-2"
    );
    expect(sessionCreateBody(getControlPlaneFetch(env2)).harness).toBe("claude");

    const env3 = createMockEnv();
    await handleIssueComment(env3, createMockLogger(), issueCommentPayload, "trace-harness-3");
    expect(sessionCreateBody(getControlPlaneFetch(env3)).harness).toBe("claude");

    const env4 = createMockEnv();
    await handleReviewComment(env4, createMockLogger(), reviewCommentPayload, "trace-harness-4");
    expect(sessionCreateBody(getControlPlaneFetch(env4)).harness).toBe("claude");
  });

  it("launches Codex with its max reasoning effort", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      model: "openai/gpt-5.6-sol",
      harness: "codex",
      reasoningEffort: "max",
    });
    const env = createMockEnv();

    await handleReviewRequested(env, createMockLogger(), reviewRequestedPayload, "trace-codex-max");

    expect(sessionCreateBody(getControlPlaneFetch(env))).toMatchObject({
      model: "openai/gpt-5.6-sol",
      harness: "codex",
      reasoningEffort: "max",
    });
  });

  it("refuses Codex none reasoning before session creation", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      model: "openai/gpt-5.6-sol",
      harness: "codex",
      reasoningEffort: "none",
    });
    const env = createMockEnv();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 201 })));

    expect(
      await handleReviewRequested(
        env,
        createMockLogger(),
        reviewRequestedPayload,
        "trace-codex-none"
      )
    ).toEqual({ outcome: "skipped", skip_reason: "harness_model_incompatible" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalledWith(
      "https://internal/sessions",
      expect.anything()
    );
  });

  it("refuses a Codex-only configured effort inherited by OpenCode", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      model: "openai/gpt-5.6-sol",
      harness: "opencode",
      reasoningEffort: "max",
    });
    const env = createMockEnv();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 201 })));

    expect(
      await handleReviewRequested(
        env,
        createMockLogger(),
        reviewRequestedPayload,
        "trace-opencode-max"
      )
    ).toEqual({ outcome: "skipped", skip_reason: "harness_model_incompatible" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalledWith(
      "https://internal/sessions",
      expect.anything()
    );
  });

  it.each([
    ...routedHandlers,
    {
      name: "pull request opened",
      run: (env: Env, log: Logger) =>
        handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-mismatch"),
    },
  ])("refuses a harness/model mismatch for $name", async ({ run }) => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      model: "openai/gpt-5.4",
      harness: "claude",
    });
    const env = createMockEnv();
    const log = createMockLogger();
    const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
    vi.stubGlobal("fetch", githubFetch);

    expect(await run(env, log)).toEqual({
      outcome: "skipped",
      skip_reason: "harness_model_incompatible",
    });

    expect(sessionFlowCalls(env)).toHaveLength(0);
    expect(postReaction).not.toHaveBeenCalled();
    expect(githubFetch).toHaveBeenCalledTimes(1);
    expect(githubFetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/widgets/issues/42/comments",
      expect.objectContaining({ method: "POST" })
    );
    const comment = JSON.parse(githubFetch.mock.calls[0][1].body).body;
    expect(comment).toContain('Model "openai/gpt-5.4" cannot run on the Claude Agent harness.');
    expect(comment).toContain("`!model`");
    expect(comment).toContain("default model");
    expect(comment).toContain("GitHub integration harness");
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("fail-closed config skips webhook (empty enabledRepos)", async () => {
    // Fail-closed defaults (enabledRepos: [], autoReviewOnOpen: false) cause the
    // handler to return early — no session created, no webhook processed.
    vi.mocked(getGitHubConfig).mockResolvedValue({
      model: TEST_MODELS.default,
      harness: "opencode",
      reasoningEffort: null,
      autoReviewOnOpen: false,
      enabledRepos: [],
      allowedTriggerUsers: [],
      codeReviewInstructions: null,
      commentActionInstructions: null,
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleReviewRequested(
      env,
      log,
      reviewRequestedPayload,
      "trace-failclosed"
    );

    expect(result).toEqual({ outcome: "skipped", skip_reason: "repo_not_enabled" });
    // No session should have been created
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("handler.repo_not_enabled", expect.anything());
  });

  it("null enabledRepos (no settings configured) allows all repos", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      enabledRepos: null,
      model: TEST_MODELS.default,
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handleReviewRequested(env, log, reviewRequestedPayload, "trace-null");

    // Should proceed normally — null means all repos allowed
    expect(sessionFlowCalls(env)).toHaveLength(5);
  });

  it("rejects sender not in allowedTriggerUsers (handleIssueComment)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["alice"],
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleIssueComment(env, log, issueCommentPayload, "trace-allowlist");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "sender_not_allowed" });
    // bob is the sender, not in ["alice"] → rejected before token generation
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      "handler.sender_not_allowed",
      expect.objectContaining({ sender: "bob" })
    );
  });

  it("allows sender in allowedTriggerUsers (case-insensitive)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["BoB"],
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handleIssueComment(env, log, issueCommentPayload, "trace-allowed");

    // bob matches → proceeds to session creation
    expect(sessionFlowCalls(env)).toHaveLength(4);
  });

  it("empty allowedTriggerUsers rejects all senders (handleReviewRequested)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: [],
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleReviewRequested(env, log, reviewRequestedPayload, "trace-empty");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "sender_not_allowed" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      "handler.sender_not_allowed",
      expect.objectContaining({ sender: "alice" })
    );
  });

  it("rejects sender when permission check fails (no allowlist)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: null,
    });
    vi.mocked(checkSenderPermission).mockResolvedValue({ hasPermission: false });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleIssueComment(env, log, issueCommentPayload, "trace-noperm");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "sender_insufficient_permission" });
    // Token generated (needed for permission check), but no session created
    expect(generateInstallationToken).toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      "handler.sender_insufficient_permission",
      expect.objectContaining({ sender: "bob", repo: "acme/widgets" })
    );
  });

  it("logs permission_check_failed when permission API returns error", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: null,
    });
    vi.mocked(checkSenderPermission).mockResolvedValue({ hasPermission: false, error: true });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleIssueComment(env, log, issueCommentPayload, "trace-apierr");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "permission_check_failed" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      "handler.permission_check_failed",
      expect.objectContaining({ sender: "bob", repo: "acme/widgets" })
    );
  });

  // GitHub reports a GitHub App's collaborator permission as `none`, so the write-access check
  // alone never admits the App's own pull requests.
  const appOpenedPayload: PullRequestOpenedPayload = {
    ...pullRequestOpenedPayload,
    pull_request: { ...pullRequestOpenedPayload.pull_request, user: { login: "test-bot[bot]" } },
    sender: {
      login: "test-bot[bot]",
      id: 2002,
      avatar_url: "https://avatars.githubusercontent.com/in/1",
    },
  };

  it("rejects the App's own pull request in write-access mode when it is not listed", async () => {
    vi.mocked(checkSenderPermission).mockResolvedValue({ hasPermission: false });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handlePullRequestOpened(env, log, appOpenedPayload, "trace-app-unlisted");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "sender_insufficient_permission" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
  });

  it("reviews the App's own pull request when it is an additional trigger user", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      additionalTriggerUsers: ["Test-Bot[bot]"],
    });
    vi.mocked(checkSenderPermission).mockResolvedValue({ hasPermission: false });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handlePullRequestOpened(env, log, appOpenedPayload, "trace-app-listed");

    expect(result).toMatchObject({ outcome: "processed", handler_action: "auto_review" });
    expect(checkSenderPermission).not.toHaveBeenCalled();
  });

  it("still checks write access for senders who are not additional trigger users", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      additionalTriggerUsers: ["test-bot[bot]"],
    });
    vi.mocked(checkSenderPermission).mockResolvedValue({ hasPermission: false });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handleIssueComment(env, log, issueCommentPayload, "trace-add-other");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "sender_insufficient_permission" });
    expect(checkSenderPermission).toHaveBeenCalledWith(
      "test-installation-token",
      "acme",
      "widgets",
      "bob",
      expect.any(String)
    );
  });

  it("ignores additional trigger users under an explicit allowlist", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["someone-else"],
      additionalTriggerUsers: ["test-bot[bot]"],
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handlePullRequestOpened(env, log, appOpenedPayload, "trace-add-al");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "sender_not_allowed" });
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
  });

  it("handlePullRequestOpened rejects sender not in allowedTriggerUsers", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["someone-else"],
    });
    const env = createMockEnv();
    const log = createMockLogger();

    const result = await handlePullRequestOpened(
      env,
      log,
      pullRequestOpenedPayload,
      "trace-pr-gating"
    );

    expect(result).toEqual({ outcome: "skipped", skip_reason: "sender_not_allowed" });
    expect(generateInstallationToken).not.toHaveBeenCalled();
    expect(getControlPlaneFetch(env)).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      "handler.sender_not_allowed",
      expect.objectContaining({ sender: "alice" })
    );
  });

  it("config fetch called after cheap early exit (not-for-bot)", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    const payload = { ...reviewRequestedPayload, requested_reviewer: { login: "someone-else" } };

    const result = await handleReviewRequested(env, log, payload, "trace-early");

    expect(result).toEqual({ outcome: "skipped", skip_reason: "review_not_for_bot" });
    // Config fetch should NOT happen for cheap early exits
    expect(getGitHubConfig).not.toHaveBeenCalled();
  });

  it("codeReviewInstructions flows into review prompt (handleReviewRequested)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      codeReviewInstructions: "Focus on security.",
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handleReviewRequested(env, log, reviewRequestedPayload, "trace-review-instr");

    const cpFetch = getControlPlaneFetch(env);
    const promptBody = promptSendBody(cpFetch);
    expect(promptBody.content).toContain("## Custom Instructions");
    expect(promptBody.content).toContain("Focus on security.");
  });

  it("commentActionInstructions flows into comment prompt (handleIssueComment)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      commentActionInstructions: "Run tests first.",
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handleIssueComment(env, log, issueCommentPayload, "trace-comment-instr");

    const cpFetch = getControlPlaneFetch(env);
    const promptBody = promptSendBody(cpFetch);
    expect(promptBody.content).toContain("## Custom Instructions");
    expect(promptBody.content).toContain("Run tests first.");
  });

  it("codeReviewInstructions flows into review prompt (handlePullRequestOpened)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      codeReviewInstructions: "Check for SQL injection.",
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handlePullRequestOpened(env, log, pullRequestOpenedPayload, "trace-pr-instr");

    const cpFetch = getControlPlaneFetch(env);
    const promptBody = promptSendBody(cpFetch);
    expect(promptBody.content).toContain("## Custom Instructions");
    expect(promptBody.content).toContain("Check for SQL injection.");
  });

  it("commentActionInstructions flows into comment prompt (handleReviewComment)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      commentActionInstructions: "Prefer minimal diffs.",
    });
    const env = createMockEnv();
    const log = createMockLogger();

    await handleReviewComment(env, log, reviewCommentPayload, "trace-rc-instr");

    const cpFetch = getControlPlaneFetch(env);
    const promptBody = promptSendBody(cpFetch);
    expect(promptBody.content).toContain("## Custom Instructions");
    expect(promptBody.content).toContain("Prefer minimal diffs.");
  });

  it("null instructions produce no Custom Instructions section (backward compat)", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({ ...defaultConfig });
    const env = createMockEnv();
    const log = createMockLogger();

    await handleReviewRequested(env, log, reviewRequestedPayload, "trace-null-instr");

    const cpFetch = getControlPlaneFetch(env);
    const promptBody = promptSendBody(cpFetch);
    expect(promptBody.content).not.toContain("## Custom Instructions");
  });
});

describe("default environment targets", () => {
  const fullstackEnvironment = {
    id: "env_abc",
    name: "Fullstack",
    ownerTeamId: null,
    repositories: [
      { repoOwner: "acme", repoName: "widgets" },
      { repoOwner: "acme", repoName: "gadgets" },
    ],
  };

  /**
   * Point the metadata lookup at a default environment and control what the
   * environment fetch returns (null → 404, as for a deleted environment).
   */
  function mockSessionTarget(
    env: Env,
    opts: {
      metadata?: { defaultEnvironmentId?: string } | null;
      metadataStatus?: number;
      environment?:
        (Omit<typeof fullstackEnvironment, "ownerTeamId"> & { ownerTeamId?: string | null }) | null;
      teamId?: string | null;
    }
  ) {
    getControlPlaneFetch(env).mockImplementation((url: string) => {
      if (url.startsWith("https://internal/github/route?")) {
        return Promise.resolve(
          Response.json({
            teamId: opts.teamId ?? null,
            via: opts.teamId ? "pull_request_session" : "workspace",
          })
        );
      }
      if (/\/repos\/[^/]+\/[^/]+\/metadata$/.test(url)) {
        if (opts.metadataStatus) {
          return Promise.resolve(new Response("Error", { status: opts.metadataStatus }));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ repo: "acme/widgets", metadata: opts.metadata ?? null }), {
            status: 200,
          })
        );
      }
      if (/^https:\/\/internal\/environments\//.test(url)) {
        return opts.environment
          ? Promise.resolve(
              new Response(JSON.stringify({ environment: opts.environment }), { status: 200 })
            )
          : Promise.resolve(new Response("Not found", { status: 404 }));
      }
      if (url === "https://internal/sessions") {
        return Promise.resolve(
          new Response(JSON.stringify({ sessionId: "session-123", status: "created" }), {
            status: 200,
          })
        );
      }
      if (/\/sessions\/.+\/prompt$/.test(url)) {
        return Promise.resolve(
          new Response(JSON.stringify({ messageId: "msg-456" }), { status: 200 })
        );
      }
      return Promise.resolve(new Response("Not found", { status: 404 }));
    });
  }

  it.each(["acme/gadgets", undefined])(
    "keeps secondary repository details %s out of public PR refusals",
    async (repository) => {
      const env = createMockEnv();
      mockSessionTarget(env, {
        metadata: { defaultEnvironmentId: "env_abc" },
        environment: fullstackEnvironment,
        teamId: "team_pr",
      });
      mockControlPlaneResponse(env, /^https:\/\/internal\/sessions$/, () =>
        Response.json({ code: "target_team_missing_grant", repository }, { status: 409 })
      );
      const githubFetch = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
      vi.stubGlobal("fetch", githubFetch);

      expect(
        await handleReviewRequested(
          env,
          createMockLogger(),
          reviewRequestedPayload,
          "trace-secondary-grant"
        )
      ).toEqual({ outcome: "skipped", skip_reason: "target_team_missing_grant" });

      const cpFetch = getControlPlaneFetch(env);
      expect(sessionCreateBody(cpFetch)).toMatchObject({
        environmentId: "env_abc",
        teamId: "team_pr",
      });
      expect(
        cpFetch.mock.calls.filter(([url]) => url === "https://internal/sessions")
      ).toHaveLength(1);
      expect(cpFetch.mock.calls.some(([url]) => String(url).endsWith("/prompt"))).toBe(false);
      expect(githubFetch).toHaveBeenCalledTimes(1);
      expect(githubFetch.mock.calls[0][0]).toBe(
        "https://api.github.com/repos/acme/widgets/issues/42/comments"
      );
      const comment = JSON.parse(githubFetch.mock.calls[0][1].body).body;
      expect(comment).toContain("`acme/widgets`");
      expect(comment).not.toContain("acme/gadgets");
    }
  );

  it.each(["team_pr", null])(
    "uses actor-signed environment reads for routed teams with environment owner %s",
    async (ownerTeamId) => {
      const env = createMockEnv();
      mockSessionTarget(env, {
        metadata: { defaultEnvironmentId: "env_abc" },
        environment: { ...fullstackEnvironment, ownerTeamId },
        teamId: "team_pr",
      });

      await handleReviewRequested(
        env,
        createMockLogger(),
        reviewRequestedPayload,
        "trace-team-env"
      );

      const cpFetch = getControlPlaneFetch(env);
      const environmentCall = cpFetch.mock.calls.find(
        ([url]) => url === "https://internal/environments/env_abc"
      )!;
      expect(new Headers(environmentCall[1].headers).get("X-OpenInspect-Actor")).toBe(
        "github:1001"
      );
      expect(sessionCreateBody(cpFetch)).toMatchObject({
        teamId: "team_pr",
        environmentId: "env_abc",
      });
    }
  );

  it.each(["team_pr", null])(
    "rejects another team's environment even for an allowlisted sender in scope %s",
    async (teamId) => {
      vi.mocked(getGitHubConfig).mockResolvedValue({
        ...defaultConfig,
        allowedTriggerUsers: ["alice"],
      });
      const env = createMockEnv();
      mockSessionTarget(env, {
        metadata: { defaultEnvironmentId: "env_abc" },
        environment: { ...fullstackEnvironment, ownerTeamId: "team_other" },
        teamId,
      });

      await handleReviewRequested(
        env,
        createMockLogger(),
        reviewRequestedPayload,
        "trace-mismatch"
      );

      const body = sessionCreateBody(getControlPlaneFetch(env));
      expect(body).toMatchObject({ repoOwner: "acme", repoName: "widgets", teamId });
      expect(body).not.toHaveProperty("environmentId");
      expect(checkSenderPermission).not.toHaveBeenCalled();
    }
  );

  it("falls back to the scalar repo when environment ownership is missing", async () => {
    const env = createMockEnv();
    const { ownerTeamId: _ownerTeamId, ...environment } = fullstackEnvironment;
    mockSessionTarget(env, {
      metadata: { defaultEnvironmentId: "env_abc" },
      environment,
      teamId: "team_pr",
    });

    await handleReviewRequested(
      env,
      createMockLogger(),
      reviewRequestedPayload,
      "trace-missing-owner"
    );

    const body = sessionCreateBody(getControlPlaneFetch(env));
    expect(body).toMatchObject({ repoOwner: "acme", repoName: "widgets", teamId: "team_pr" });
    expect(body).not.toHaveProperty("environmentId");
  });

  it.each([403, 404, 500])(
    "falls back to the routed scalar repo on environment HTTP %s",
    async (status) => {
      const env = createMockEnv();
      mockSessionTarget(env, {
        metadata: { defaultEnvironmentId: "env_abc" },
        environment: fullstackEnvironment,
        teamId: "team_pr",
      });
      mockControlPlaneResponse(
        env,
        /\/environments\//,
        () => new Response("unavailable", { status })
      );

      await handleReviewRequested(
        env,
        createMockLogger(),
        reviewRequestedPayload,
        "trace-denied-env"
      );

      const body = sessionCreateBody(getControlPlaneFetch(env));
      expect(body).toMatchObject({ repoOwner: "acme", repoName: "widgets", teamId: "team_pr" });
      expect(body).not.toHaveProperty("environmentId");
    }
  );

  it("launches the default environment when it contains the trigger repo", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    mockSessionTarget(env, {
      metadata: { defaultEnvironmentId: "env_abc" },
      environment: fullstackEnvironment,
    });

    const result = await handleReviewRequested(env, log, reviewRequestedPayload, "trace-env");

    expect(result).toMatchObject({ outcome: "processed", session_id: "session-123" });
    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.environmentId).toBe("env_abc");
    expect(sessionBody.repoOwner).toBeUndefined();
    expect(sessionBody.repoName).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(
      "target.environment_selected",
      expect.objectContaining({ environment_id: "env_abc", repo: "acme/widgets" })
    );
    // Sender permission is verified on the environment's other repository
    // (the trigger repo was already checked by caller gating).
    expect(checkSenderPermission).toHaveBeenCalledWith(
      "test-installation-token",
      "acme",
      "gadgets",
      "alice",
      expect.any(String)
    );
  });

  it("falls back to the repo when the sender lacks permission on another environment repo", async () => {
    vi.mocked(checkSenderPermission).mockImplementation(async (_token, _owner, repo) => ({
      hasPermission: repo !== "gadgets",
    }));
    const env = createMockEnv();
    const log = createMockLogger();
    mockSessionTarget(env, {
      metadata: { defaultEnvironmentId: "env_abc" },
      environment: fullstackEnvironment,
    });

    const result = await handleReviewRequested(env, log, reviewRequestedPayload, "trace-env-authz");

    expect(result).toMatchObject({ outcome: "processed" });
    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.repoOwner).toBe("acme");
    expect(sessionBody.environmentId).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      "target.environment_sender_not_authorized",
      expect.objectContaining({
        environment_id: "env_abc",
        denied_repo: "acme/gadgets",
        sender: "alice",
      })
    );
  });

  it("falls back to the repo when a sender permission check errors", async () => {
    vi.mocked(checkSenderPermission).mockImplementation(async (_token, _owner, repo) =>
      repo === "gadgets" ? { hasPermission: false, error: true } : { hasPermission: true }
    );
    const env = createMockEnv();
    const log = createMockLogger();
    mockSessionTarget(env, {
      metadata: { defaultEnvironmentId: "env_abc" },
      environment: fullstackEnvironment,
    });

    const result = await handleReviewRequested(env, log, reviewRequestedPayload, "trace-env-err");

    expect(result).toMatchObject({ outcome: "processed" });
    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.environmentId).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      "target.environment_sender_not_authorized",
      expect.objectContaining({ denied_repo: "acme/gadgets", permission_check_error: true })
    );
  });

  it("allowlisted senders launch environments without per-repo permission checks", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      allowedTriggerUsers: ["alice"],
    });
    const env = createMockEnv();
    const log = createMockLogger();
    mockSessionTarget(env, {
      metadata: { defaultEnvironmentId: "env_abc" },
      environment: fullstackEnvironment,
    });

    const result = await handleReviewRequested(env, log, reviewRequestedPayload, "trace-env-al");

    expect(result).toMatchObject({ outcome: "processed" });
    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.environmentId).toBe("env_abc");
    // Allowlist mode never consults GitHub repo permissions — for the trigger
    // repo or the environment's repositories.
    expect(checkSenderPermission).not.toHaveBeenCalled();
  });

  it("additional trigger users launch environments without per-repo permission checks", async () => {
    vi.mocked(getGitHubConfig).mockResolvedValue({
      ...defaultConfig,
      additionalTriggerUsers: ["alice"],
    });
    vi.mocked(checkSenderPermission).mockResolvedValue({ hasPermission: false });
    const env = createMockEnv();
    const log = createMockLogger();
    mockSessionTarget(env, {
      metadata: { defaultEnvironmentId: "env_abc" },
      environment: fullstackEnvironment,
    });

    const result = await handleReviewRequested(env, log, reviewRequestedPayload, "trace-env-add");

    expect(result).toMatchObject({ outcome: "processed" });
    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.environmentId).toBe("env_abc");
    expect(checkSenderPermission).not.toHaveBeenCalled();
  });

  it("falls back to the repo when the environment no longer exists", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    mockSessionTarget(env, {
      metadata: { defaultEnvironmentId: "env_gone" },
      environment: null,
    });

    const result = await handleReviewRequested(env, log, reviewRequestedPayload, "trace-env-gone");

    expect(result).toMatchObject({ outcome: "processed" });
    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.repoOwner).toBe("acme");
    expect(sessionBody.repoName).toBe("widgets");
    expect(sessionBody.environmentId).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      "target.environment_not_found",
      expect.objectContaining({ environment_id: "env_gone" })
    );
  });

  it("falls back to the repo when the environment lacks the trigger repo", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    mockSessionTarget(env, {
      metadata: { defaultEnvironmentId: "env_abc" },
      environment: {
        ...fullstackEnvironment,
        repositories: [{ repoOwner: "acme", repoName: "gadgets" }],
      },
    });

    const result = await handlePullRequestOpened(
      env,
      log,
      pullRequestOpenedPayload,
      "trace-env-nm"
    );

    expect(result).toMatchObject({ outcome: "processed" });
    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.repoOwner).toBe("acme");
    expect(sessionBody.environmentId).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      "target.environment_missing_trigger_repo",
      expect.objectContaining({ environment_id: "env_abc", repo: "acme/widgets" })
    );
  });

  it("falls back to the repo when the metadata lookup fails", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    mockSessionTarget(env, { metadataStatus: 500 });

    const result = await handleIssueComment(env, log, issueCommentPayload, "trace-env-meta");

    expect(result).toMatchObject({ outcome: "processed" });
    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.repoOwner).toBe("acme");
    expect(sessionBody.environmentId).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      "target.metadata_fetch_failed",
      expect.objectContaining({ repo: "acme/widgets", status: 500 })
    );
  });

  it("membership check is case-insensitive", async () => {
    const env = createMockEnv();
    const log = createMockLogger();
    mockSessionTarget(env, {
      metadata: { defaultEnvironmentId: "env_abc" },
      environment: {
        ...fullstackEnvironment,
        repositories: [{ repoOwner: "ACME", repoName: "Widgets" }],
      },
    });

    await handleReviewComment(env, log, reviewCommentPayload, "trace-env-case");

    const sessionBody = sessionCreateBody(getControlPlaneFetch(env));
    expect(sessionBody.environmentId).toBe("env_abc");
  });
});

describe("review commit status", () => {
  const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
  const SESSION_URL = "https://app.example.com/session/session-123";
  const reviewPayload: ReviewRequestedPayload = {
    ...reviewRequestedPayload,
    pull_request: {
      ...reviewRequestedPayload.pull_request,
      head: { ...reviewRequestedPayload.pull_request.head, sha: HEAD_SHA },
    },
  };

  function envWithWebApp(): Env {
    return { ...createMockEnv(), WEB_APP_URL: "https://app.example.com/" };
  }

  it("writes pending before superseding and hands its commit to the prompt", async () => {
    const env = envWithWebApp();
    const cpFetch = getControlPlaneFetch(env);
    let supersededBeforePending: boolean | undefined;
    vi.mocked(postCommitStatus).mockImplementation(async () => {
      supersededBeforePending = cpFetch.mock.calls.some(([url]) => url === SUPERSEDE_URL);
      return 201;
    });

    await handleReviewRequested(env, createMockLogger(), reviewPayload, "trace-status");

    expect(postCommitStatus).toHaveBeenCalledWith(
      "test-installation-token",
      {
        repositoryPath: "acme/widgets",
        sha: HEAD_SHA,
        state: "pending",
        context: "open-inspect/review",
        description: "Review in progress",
        targetUrl: SESSION_URL,
      },
      "Open-Inspect"
    );
    expect(supersededBeforePending).toBe(false);
    const promptBody = findCallBody(cpFetch, /\/sessions\/session-123\/prompt$/);
    expect(promptBody.callbackContext).toEqual({
      source: "github_review",
      repositoryId: 99,
      repoOwner: "acme",
      repoName: "widgets",
      headSha: HEAD_SHA,
    });
  });

  it("writes the status for an auto-review too", async () => {
    const env = envWithWebApp();
    const payload: PullRequestOpenedPayload = {
      ...pullRequestOpenedPayload,
      pull_request: {
        ...pullRequestOpenedPayload.pull_request,
        head: { ...pullRequestOpenedPayload.pull_request.head, sha: HEAD_SHA },
      },
    };

    await handlePullRequestOpened(env, createMockLogger(), payload, "trace-auto");

    expect(postCommitStatus).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ state: "pending", sha: HEAD_SHA }),
      expect.any(String)
    );
  });

  it("prompts without a callback when the pending write is refused", async () => {
    const env = envWithWebApp();
    vi.mocked(postCommitStatus).mockResolvedValue(403);

    await expect(
      handleReviewRequested(env, createMockLogger(), reviewPayload, "trace-no-permission")
    ).resolves.toMatchObject({ outcome: "processed" });

    const promptBody = findCallBody(getControlPlaneFetch(env), /\/sessions\/session-123\/prompt$/);
    expect(promptBody).not.toHaveProperty("callbackContext");
  });

  it("writes no status without a web app URL", async () => {
    await handleReviewRequested(createMockEnv(), createMockLogger(), reviewPayload, "trace-off");

    expect(postCommitStatus).not.toHaveBeenCalled();
  });

  it("writes no status for a mention", async () => {
    await handleIssueComment(envWithWebApp(), createMockLogger(), issueCommentPayload, "trace-m");

    expect(postCommitStatus).not.toHaveBeenCalled();
  });

  it("fails its own status when the prompt is refused", async () => {
    const env = envWithWebApp();
    mockControlPlaneResponse(env, /\/sessions\/.+\/prompt$/, () =>
      Response.json({ error: "sandbox", code: "SANDBOX_RECOVERY_REQUIRED" }, { status: 409 })
    );
    vi.mocked(readLatestCommitStatus).mockResolvedValue({
      state: "pending",
      targetUrl: SESSION_URL,
    });

    await expect(
      handleReviewRequested(env, createMockLogger(), reviewPayload, "trace-refused")
    ).rejects.toThrow("Prompt delivery failed: 409");

    expect(postCommitStatus).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ state: "failure", description: "Review did not start" }),
      expect.any(String)
    );
  });

  it("leaves a newer review's status alone when the prompt is refused", async () => {
    const env = envWithWebApp();
    mockControlPlaneResponse(env, /\/sessions\/.+\/prompt$/, () =>
      Response.json({ error: "sandbox", code: "SANDBOX_RECOVERY_REQUIRED" }, { status: 409 })
    );
    vi.mocked(readLatestCommitStatus).mockResolvedValue({
      state: "pending",
      targetUrl: "https://app.example.com/session/session-newer",
    });

    await expect(
      handleReviewRequested(env, createMockLogger(), reviewPayload, "trace-newer")
    ).rejects.toThrow();

    expect(postCommitStatus).toHaveBeenCalledTimes(1);
  });

  it("leaves a newer review's status on the same head when displaced", async () => {
    const env = envWithWebApp();
    mockControlPlaneResponse(env, /\/sessions\/.+\/prompt$/, () =>
      Response.json({ error: "replaced", code: "review_superseded" }, { status: 409 })
    );
    vi.mocked(readLatestCommitStatus).mockResolvedValue({
      state: "pending",
      targetUrl: "https://app.example.com/session/session-newer",
    });

    await expect(
      handleReviewRequested(env, createMockLogger(), reviewPayload, "trace-displaced")
    ).resolves.toEqual({ outcome: "skipped", skip_reason: "review_superseded" });

    expect(postCommitStatus).toHaveBeenCalledTimes(1);
  });

  it("fails its own status when displaced by a review of another head", async () => {
    const env = envWithWebApp();
    mockControlPlaneResponse(env, /\/sessions\/.+\/prompt$/, () =>
      Response.json({ error: "replaced", code: "review_superseded" }, { status: 409 })
    );
    vi.mocked(readLatestCommitStatus).mockResolvedValue({
      state: "pending",
      targetUrl: SESSION_URL,
    });

    await expect(
      handleReviewRequested(env, createMockLogger(), reviewPayload, "trace-other-head")
    ).resolves.toEqual({ outcome: "skipped", skip_reason: "review_superseded" });

    expect(postCommitStatus).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ state: "failure", description: "Review did not start" }),
      expect.any(String)
    );
  });

  it("fails its own status when the prompt request errors before an answer", async () => {
    const env = envWithWebApp();
    mockControlPlaneResponse(env, /\/sessions\/.+\/prompt$/, () => {
      throw new Error("network down");
    });
    vi.mocked(readLatestCommitStatus).mockResolvedValue({
      state: "pending",
      targetUrl: SESSION_URL,
    });

    await expect(
      handleReviewRequested(env, createMockLogger(), reviewPayload, "trace-network")
    ).rejects.toThrow("network down");

    expect(postCommitStatus).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ state: "failure" }),
      expect.any(String)
    );
  });

  it("keeps a status the prompt's own completion already replaced", async () => {
    const env = envWithWebApp();
    mockControlPlaneResponse(env, /\/sessions\/.+\/prompt$/, () => {
      throw new Error("response lost");
    });
    vi.mocked(readLatestCommitStatus).mockResolvedValue({
      state: "success",
      targetUrl: SESSION_URL,
    });

    await expect(
      handleReviewRequested(env, createMockLogger(), reviewPayload, "trace-late")
    ).rejects.toThrow("response lost");

    expect(postCommitStatus).toHaveBeenCalledTimes(1);
  });
});
