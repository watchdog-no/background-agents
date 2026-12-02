import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GITHUB_REVIEW_STATUS_CONTEXT } from "@open-inspect/shared/types/session-api";
import type * as GitHubApp from "../auth/github-app";
import { getCachedInstallationToken } from "../auth/github-app";
import type { GitHubPrReviewStore } from "../db/github-pr-review-store";
import type { SqlDatabase } from "../db/sql-database";
import type { Logger } from "../logger";
import {
  completeGitHubReviewStatus,
  REVIEW_STATUS_TOKEN_PERMISSIONS,
  reviewStatusDescription,
  type GitHubReviewStatusEnv,
} from "./github-review-status";

vi.mock("../auth/github-app", async (importOriginal) => ({
  ...(await importOriginal<typeof GitHubApp>()),
  getCachedInstallationToken: vi.fn(async () => "status-token"),
}));

const isSuperseded = vi.fn<GitHubPrReviewStore["isSuperseded"]>(async () => false);
vi.mock("../db/github-pr-review-store", () => ({
  GitHubPrReviewStore: vi.fn(function () {
    return { isSuperseded };
  }),
}));

const HEAD_SHA = "a".repeat(40);
const CONTEXT = {
  source: "github_review" as const,
  repositoryId: 42,
  repoOwner: "acme",
  repoName: "app",
  headSha: HEAD_SHA,
};
const ENV: GitHubReviewStatusEnv = {
  REPOS_CACHE: {} as GitHubReviewStatusEnv["REPOS_CACHE"],
  WEB_APP_URL: "https://app.example.com",
  GITHUB_APP_ID: "1",
  GITHUB_APP_PRIVATE_KEY: "key",
  GITHUB_APP_INSTALLATION_ID: "2",
};
const DB = {} as SqlDatabase;
const STATUSES_URL = `https://api.github.com/repos/acme/app/commits/${HEAD_SHA}/statuses?per_page=100`;
const WRITE_URL = `https://api.github.com/repos/acme/app/statuses/${HEAD_SHA}`;

function logger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => logger()),
  };
}

function latestStatus(sessionId: string, state = "pending") {
  return {
    context: GITHUB_REVIEW_STATUS_CONTEXT,
    state,
    target_url: `https://app.example.com/session/${sessionId}`,
  };
}

describe("completeGitHubReviewStatus", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    isSuperseded.mockReset();
    isSuperseded.mockResolvedValue(false);
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  function respondWith(statuses: unknown[], writeStatus = 201) {
    fetchMock.mockImplementation(async (input) =>
      String(input).startsWith(STATUSES_URL)
        ? Response.json(statuses)
        : new Response(null, { status: writeStatus })
    );
  }

  function writtenBody(): Record<string, unknown> {
    const write = fetchMock.mock.calls.find(([input]) => String(input) === WRITE_URL);
    return JSON.parse(String(write?.[1]?.body));
  }

  it("marks a completed review successful, whatever its verdict, with a repository-scoped token", async () => {
    respondWith([{ context: "ci", state: "success", target_url: null }, latestStatus("s1")]);

    const outcome = await completeGitHubReviewStatus(ENV, DB, logger(), {
      sessionId: "s1",
      messageId: "m1",
      context: CONTEXT,
      success: true,
    });

    expect(outcome).toBe("written");
    expect(writtenBody()).toEqual({
      state: "success",
      context: GITHUB_REVIEW_STATUS_CONTEXT,
      description: "Review completed",
      target_url: "https://app.example.com/session/s1",
    });
    expect(getCachedInstallationToken).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      scope: { kind: "repositories", repositoryIds: [42] },
      permissions: REVIEW_STATUS_TOKEN_PERMISSIONS,
    });
  });

  it("marks a review that did not finish as failed, with the reason", async () => {
    respondWith([latestStatus("s1")]);

    await completeGitHubReviewStatus(ENV, DB, logger(), {
      sessionId: "s1",
      messageId: "m1",
      context: CONTEXT,
      success: false,
      error: "Sandbox lost",
    });

    expect(writtenBody()).toMatchObject({
      state: "failure",
      description: "Review did not finish: Sandbox lost",
    });
  });

  it("leaves a newer review's status alone once this review was superseded", async () => {
    isSuperseded.mockResolvedValue(true);
    respondWith([latestStatus("s2")]);

    const outcome = await completeGitHubReviewStatus(ENV, DB, logger(), {
      sessionId: "s1",
      messageId: "m1",
      context: CONTEXT,
      success: false,
      error: "Execution was cancelled",
    });

    expect(outcome).toBe("owned_by_newer_review");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("closes out its own status on a head no newer review wrote, even when superseded", async () => {
    isSuperseded.mockResolvedValue(true);
    respondWith([latestStatus("s1")]);

    const outcome = await completeGitHubReviewStatus(ENV, DB, logger(), {
      sessionId: "s1",
      messageId: "m1",
      context: CONTEXT,
      success: false,
      error: "Execution was cancelled",
    });

    expect(outcome).toBe("written");
    expect(isSuperseded).not.toHaveBeenCalled();
  });

  it("replaces a stale status while it is still the pull request's current review", async () => {
    respondWith([latestStatus("s0")]);

    const outcome = await completeGitHubReviewStatus(ENV, DB, logger(), {
      sessionId: "s1",
      messageId: "m1",
      context: CONTEXT,
      success: true,
    });

    expect(outcome).toBe("written");
  });

  it("finds the review's status past a full page of other statuses", async () => {
    const others = Array.from({ length: 100 }, (_, i) => ({
      context: `ci/${i}`,
      state: "success",
      target_url: null,
    }));
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === `${STATUSES_URL}&page=1`) return Response.json(others);
      if (url === `${STATUSES_URL}&page=2`) return Response.json([latestStatus("s1")]);
      return new Response(null, { status: 201 });
    });

    const outcome = await completeGitHubReviewStatus(ENV, DB, logger(), {
      sessionId: "s1",
      messageId: "m1",
      context: CONTEXT,
      success: true,
    });

    expect(outcome).toBe("written");
  });

  it("writes nothing when the head carries no review status", async () => {
    respondWith([]);

    const outcome = await completeGitHubReviewStatus(ENV, DB, logger(), {
      sessionId: "s1",
      messageId: "m1",
      context: CONTEXT,
      success: true,
    });

    expect(outcome).toBe("no_review_status");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a refused write without throwing", async () => {
    respondWith([latestStatus("s1")], 403);
    const log = logger();

    const outcome = await completeGitHubReviewStatus(ENV, DB, log, {
      sessionId: "s1",
      messageId: "m1",
      context: CONTEXT,
      success: true,
    });

    expect(outcome).toBe("write_failed");
    expect(log.warn).toHaveBeenCalledWith(
      "github_review_status.complete",
      expect.objectContaining({ outcome: "write_failed" })
    );
  });

  it("does nothing without a GitHub App", async () => {
    const outcome = await completeGitHubReviewStatus(
      { ...ENV, GITHUB_APP_ID: undefined },
      DB,
      logger(),
      { sessionId: "s1", messageId: "m1", context: CONTEXT, success: true }
    );

    expect(outcome).toBe("no_github_app");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("reviewStatusDescription", () => {
  it("fits GitHub's description limit", () => {
    const description = reviewStatusDescription(false, "x".repeat(500));
    expect(description).toHaveLength(140);
    expect(description.endsWith("…")).toBe(true);
  });
});
