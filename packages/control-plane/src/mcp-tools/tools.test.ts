import { TEST_MODELS } from "@open-inspect/shared/models";
import {
  isPersonalAccessTokenGrantable,
  isPersonalAccessTokenReadOnlyPermission,
} from "@open-inspect/shared/types/personal-access-tokens";
import { describe, expect, it, vi } from "vitest";
import { MAX_AUTOMATION_NAME_LENGTH } from "@open-inspect/shared/types/automations";
import {
  PERSONAL_ACCESS_TOKEN_GRANT_PREREQUISITES,
  PERSONAL_ACCESS_TOKEN_GRANTABLE_PERMISSIONS,
  type PersonalAccessTokenGrantablePermission,
} from "@open-inspect/shared/types/personal-access-tokens";
import { z } from "zod";
import { MAX_SESSION_TITLE_LENGTH } from "../session/title";
import { ControlPlaneError, MISSING_PERMISSION_HINT, type ControlPlaneClient } from "./client";
import { callTool } from "./registration";
import { PERMISSION_IDS } from "@open-inspect/shared/rbac";
import { TOOL_READ_SCOPES } from "./permissions";
import type { ToolDefinition } from "./definition";
import { TOOLS } from "./tools";
import { fakeToolClient as fakeClient } from "./tool-surface.test-support";

function tool(name: string): ToolDefinition {
  const found = TOOLS.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`No such tool: ${name}`);
  return found;
}

const GRANTABLE = new Set<string>(PERSONAL_ACCESS_TOKEN_GRANTABLE_PERMISSIONS);

const SOURCE_SHA256 = "5".repeat(64);
const REVISION_SHA256 = "d".repeat(64);

/** A preview as the control plane returns it, including the content the tools never report. */
function preview(overrides: Record<string, unknown> = {}) {
  return {
    name: "deploy-service",
    description: "How to deploy",
    body: "# Deploy\n",
    license: null,
    compatibility: null,
    metadata: {},
    nameAvailable: true,
    revisionSha256: REVISION_SHA256,
    totalBytes: 512,
    source: {
      provider: "github",
      repoOwner: "acme",
      repoName: "skills",
      requestedRef: "main",
      resolvedRef: "main",
      commitSha: "c".repeat(40),
      subdirectory: "skills/deploy",
      sourceSha256: SOURCE_SHA256,
    },
    warnings: [{ code: "name-derived", message: "Name taken from frontmatter" }],
    files: [{ path: "SKILL.md", content: "# Deploy\n", sizeBytes: 10, executable: false }],
    ...overrides,
  };
}

/** A skill as the control plane returns it, with its body, files, and recorded provenance. */
function storedSkill(overrides: Record<string, unknown> = {}) {
  return {
    skill: {
      id: "skill_1",
      name: "deploy-service",
      description: "How to deploy",
      enabled: true,
      currentRevisionId: "skillrev_2",
      revisionNumber: 2,
      source: {
        provider: "github",
        repoOwner: "acme",
        repoName: "skills",
        requestedRef: "main",
        resolvedRef: "main",
        commitSha: "a".repeat(40),
        subdirectory: "skills/deploy",
        sourceSha256: SOURCE_SHA256,
        importedAt: 1,
        revisionId: "skillrev_2",
      },
      body: "# Deploy\n",
      files: [{ path: "SKILL.md", content: "# Deploy\n" }],
      ...overrides,
    },
  };
}

describe("the grant each tool requires", () => {
  /** Every permission a tool's `requires` names. */
  const named = (definition: ToolDefinition) =>
    new Set(definition.requires.match(/[a-z_]+(?:\.[a-z_]+)+/g) ?? []);

  it.each(TOOLS.map((definition) => [definition.name, definition] as const))(
    "%s names only grantable permissions, with the prerequisites each needs in a grant",
    (_name, definition) => {
      const permissions = named(definition);
      expect(permissions.size).toBeGreaterThan(0);
      for (const permission of permissions) {
        expect(GRANTABLE, permission).toContain(permission);
        const prerequisites =
          PERSONAL_ACCESS_TOKEN_GRANT_PREREQUISITES[
            permission as PersonalAccessTokenGrantablePermission
          ] ?? [];
        for (const prerequisite of prerequisites) {
          expect(permissions, `${permission} needs ${prerequisite}`).toContain(prerequisite);
        }
      }
    }
  );
});

describe("tool arguments", () => {
  it("are parsed by the tool's own schema before its handler runs, whoever calls it", async () => {
    const { client, get } = fakeClient({ get: () => ({ sessions: [] }) });

    await expect(tool("list_sessions").run(client, { status: "running" })).rejects.toThrow();
    await expect(tool("get_session_events").run(client, {})).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();

    // The schema's own transforms apply too.
    await tool("list_automations").run(client, { search: "  nightly " });
    expect(get).toHaveBeenCalledWith(
      "/automations",
      expect.objectContaining({ search: "nightly" })
    );
  });
});

describe("session diffs", () => {
  it("reads one file's patch with the ids the manifest lists", async () => {
    const getText = vi.fn(async () => "@@");
    const client = { getText } as unknown as ControlPlaneClient;

    await tool("get_session_diff_file").run(client, {
      session_id: "session/1",
      revision_id: "rev 1",
      file_id: "file/../2",
    });

    expect(getText).toHaveBeenCalledWith("/sessions/session%2F1/diff/rev%201/files/file%2F..%2F2");
  });
});

describe("get_session", () => {
  it("reads the snapshot without the timeline that get_session_events pages through", async () => {
    const { client, get } = fakeClient({
      get: () => ({
        session: { id: "sess_1", status: "active", branchName: "open-inspect/fix" },
        artifacts: [{ type: "pr", url: "https://github.com/acme/web/pull/1" }],
        timeline: { events: [{ eventId: "e1" }], hasMore: true, cursor: null },
        promptQueue: [],
      }),
    });

    const result = await tool("get_session").run(client, { session_id: "sess/1" });

    expect(get).toHaveBeenCalledWith("/sessions/sess%2F1");
    expect(result).toEqual({
      session: { id: "sess_1", status: "active", branchName: "open-inspect/fix" },
      artifacts: [{ type: "pr", url: "https://github.com/acme/web/pull/1" }],
      promptQueue: [],
    });
  });
});

describe("create_session", () => {
  it("creates the session from the pushed branch, then sends its first prompt", async () => {
    const { client, post } = fakeClient({
      post: (path) =>
        path === "/sessions"
          ? { sessionId: "sess_1", status: "created" }
          : { messageId: "msg_1", status: "queued" },
    });

    const result = await tool("create_session").run(client, {
      prompt: "continue: finish the retry logic",
      repo_owner: "acme/platform",
      repo_name: "web",
      branch: "my-wip",
      team_id: "team_1",
      model: TEST_MODELS.default,
    });

    expect(post).toHaveBeenNthCalledWith(1, "/sessions", {
      repoOwner: "acme/platform",
      repoName: "web",
      branch: "my-wip",
      teamId: "team_1",
      model: TEST_MODELS.default,
    });
    expect(post).toHaveBeenNthCalledWith(2, "/sessions/sess_1/prompt", {
      content: "continue: finish the retry logic",
    });
    expect(result).toEqual({
      sessionId: "sess_1",
      prompt: { messageId: "msg_1", status: "queued" },
    });
  });

  it("sends no identity, and leaves omitted fields out of the body", async () => {
    const { client, post } = fakeClient({
      post: (path) =>
        path === "/sessions" ? { sessionId: "sess_1", status: "created" } : { messageId: "m" },
    });

    await tool("create_session").run(client, { prompt: "Investigate", environment_id: "env_1" });

    const [, body] = post.mock.calls[0];
    expect(JSON.parse(JSON.stringify(body))).toEqual({ environmentId: "env_1" });
  });

  /** A create that succeeds, then a first prompt that fails with `failure`. */
  function createThenPromptFails(failure: Error) {
    return fakeClient({
      post: (path) => {
        if (path === "/sessions") return { sessionId: "sess_1", status: "created" };
        throw failure;
      },
    });
  }

  it("names the created session when its first prompt is refused, so it is not created twice", async () => {
    const { client, post } = createThenPromptFails(
      new ControlPlaneError("POST /sessions/sess_1/prompt returned 403: permission_required", 403)
    );

    await expect(tool("create_session").run(client, { prompt: "Investigate" })).rejects.toThrow(
      /Session sess_1 was created, but its first prompt was not sent: .*403.*send_prompt/
    );
    expect(post).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a timeout", new ControlPlaneError("POST /sessions/sess_1/prompt failed: timed out", null)],
    ["a dropped connection", new TypeError("fetch failed")],
  ])(
    "does not call the first prompt unsent after %s, since it may already be queued",
    async (_case, failure) => {
      const { client } = createThenPromptFails(failure);

      const outcome = tool("create_session").run(client, { prompt: "Investigate" });

      await expect(outcome).rejects.toThrow(/Session sess_1 was created/);
      await expect(outcome).rejects.toThrow(/may already be queued.*get_session/);
      await expect(outcome).rejects.not.toThrow(/was not sent/);
    }
  );

  it("refuses a creation response it does not recognize rather than prompting nothing", async () => {
    const { client, post } = fakeClient({ post: () => ({ status: "created" }) });

    await expect(tool("create_session").run(client, { prompt: "Investigate" })).rejects.toThrow(
      /unrecognized session creation response/
    );
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("refuses a blank prompt before creating anything", async () => {
    const { client, post } = fakeClient({});

    await expect(tool("create_session").run(client, { prompt: "  \n " })).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("session web links", () => {
  const WEB = "https://app.example.com";

  it("create_session returns the web url of the new session", async () => {
    const { client } = fakeClient(
      {
        post: (path) =>
          path === "/sessions" ? { sessionId: "sess/1" } : { messageId: "msg_1", status: "queued" },
      },
      WEB
    );

    const result = await tool("create_session").run(client, { prompt: "Investigate" });

    expect(result).toEqual({
      sessionId: "sess/1",
      url: "https://app.example.com/session/sess%2F1",
      prompt: { messageId: "msg_1", status: "queued" },
    });
  });

  it("create_session omits the url when no web app URL is configured", async () => {
    const { client } = fakeClient({
      post: (path) => (path === "/sessions" ? { sessionId: "sess_1" } : { messageId: "msg_1" }),
    });

    const result = await tool("create_session").run(client, { prompt: "Investigate" });

    expect(result).toEqual({ sessionId: "sess_1", prompt: { messageId: "msg_1" } });
    expect(JSON.parse(JSON.stringify(result))).not.toHaveProperty("url");
  });

  it("get_session puts the url on the session, beside the fields the control plane sent", async () => {
    const { client } = fakeClient(
      {
        get: () => ({
          session: { id: "sess_1", status: "active" },
          artifacts: [],
          timeline: { events: [], hasMore: false, cursor: null },
        }),
      },
      WEB
    );

    const result = await tool("get_session").run(client, { session_id: "sess_1" });

    expect(result).toEqual({
      session: { id: "sess_1", status: "active", url: "https://app.example.com/session/sess_1" },
      artifacts: [],
    });
  });

  it("list_sessions gives every session its url, and leaves the paging fields alone", async () => {
    const { client } = fakeClient(
      { get: () => ({ sessions: [{ id: "a", status: "active" }, { id: "b" }], hasMore: true }) },
      WEB
    );

    const result = await tool("list_sessions").run(client, {});

    expect(result).toEqual({
      sessions: [
        { id: "a", status: "active", url: "https://app.example.com/session/a" },
        { id: "b", url: "https://app.example.com/session/b" },
      ],
      hasMore: true,
    });
  });

  it("list_session_children gives every child its url", async () => {
    const { client } = fakeClient({ get: () => ({ children: [{ id: "child_1" }] }) }, WEB);

    const result = await tool("list_session_children").run(client, { session_id: "p" });

    expect(result).toEqual({
      children: [{ id: "child_1", url: "https://app.example.com/session/child_1" }],
    });
  });

  it("get_session_child puts the url on the child session", async () => {
    const { client } = fakeClient(
      { get: () => ({ session: { id: "child_1" }, hasUnfinishedPrompt: false }) },
      WEB
    );

    const result = await tool("get_session_child").run(client, {
      session_id: "p",
      child_id: "child_1",
    });

    expect(result).toEqual({
      session: { id: "child_1", url: "https://app.example.com/session/child_1" },
      hasUnfinishedPrompt: false,
    });
  });

  it("builds on the configured path, without doubling its trailing slash", async () => {
    const { client } = fakeClient(
      { get: () => ({ sessions: [{ id: "a" }] }) },
      "https://x.test/oi"
    );

    expect(await tool("list_sessions").run(client, {})).toEqual({
      sessions: [{ id: "a", url: "https://x.test/oi/session/a" }],
    });
  });

  it.each([
    ["list_sessions", {}, { sessions: [{ id: "a" }], hasMore: false }],
    ["get_session", { session_id: "a" }, { session: { id: "a" }, artifacts: [] }],
    ["list_session_children", { session_id: "p" }, { children: [{ id: "a" }] }],
    ["get_session_child", { session_id: "p", child_id: "a" }, { session: { id: "a" } }],
  ])(
    "%s returns the control plane's answer unchanged without a web app URL",
    async (name, args, answer) => {
      const { client } = fakeClient({ get: () => structuredClone(answer) });

      expect(await tool(name).run(client, args)).toEqual(answer);
    }
  );

  it("passes through an answer that holds no session it can link", async () => {
    const { client } = fakeClient({ get: () => ({ sessions: [{ title: "no id" }, null] }) }, WEB);

    expect(await tool("list_sessions").run(client, {})).toEqual({
      sessions: [{ title: "no id" }, null],
    });
  });

  it("describes the url on every tool that returns it", () => {
    for (const name of [
      "create_session",
      "list_sessions",
      "get_session",
      "list_session_children",
      "get_session_child",
    ]) {
      expect(tool(name).description, name).toMatch(/url/);
      expect(tool(name).description, name).toMatch(/web app URL is configured/);
    }
  });
});

describe("send_prompt", () => {
  it("posts the prompt to the session, camel-casing its options", async () => {
    const { client, post } = fakeClient({ post: () => ({ messageId: "msg_2", status: "queued" }) });

    const result = await tool("send_prompt").run(client, {
      session_id: "sess/1",
      content: "  also handle the timeout case  ",
      reasoning_effort: "high",
    });

    expect(post).toHaveBeenCalledWith("/sessions/sess%2F1/prompt", {
      content: "  also handle the timeout case  ",
      reasoningEffort: "high",
    });
    expect(result).toEqual({ messageId: "msg_2", status: "queued" });
  });
});

describe("session lifecycle", () => {
  it.each([
    ["stop_session", "stop", { status: "stopping" }],
    ["archive_session", "archive", { status: "archived", outcome: "archived" }],
    ["unarchive_session", "unarchive", { status: "completed" }],
  ] as const)("%s posts to the session's %s route", async (name, route, answer) => {
    const { client, post } = fakeClient({ post: () => answer });

    const result = await tool(name).run(client, { session_id: "sess/1" });

    expect(post).toHaveBeenCalledWith(`/sessions/sess%2F1/${route}`, {});
    expect(result).toEqual(answer);
  });

  it("renames with the title trimmed, as the control plane stores it", async () => {
    const { client, patch } = fakeClient({ patch: () => ({ title: "Fix the flaky test" }) });

    const result = await tool("rename_session").run(client, {
      session_id: "sess/1",
      title: "  Fix the flaky test\n",
    });

    expect(patch).toHaveBeenCalledWith("/sessions/sess%2F1/title", {
      title: "Fix the flaky test",
    });
    expect(result).toEqual({ title: "Fix the flaky test" });
  });

  it("refuses a title the control plane would refuse, before sending anything", async () => {
    const { client, patch } = fakeClient({});
    const rename = tool("rename_session");

    await expect(rename.run(client, { session_id: "s1", title: " " })).rejects.toThrow();
    await expect(
      rename.run(client, { session_id: "s1", title: "x".repeat(MAX_SESSION_TITLE_LENGTH + 1) })
    ).rejects.toThrow();
    // The cap counts the title as stored, after trimming.
    await rename.run(client, {
      session_id: "s1",
      title: ` ${"x".repeat(MAX_SESSION_TITLE_LENGTH)} `,
    });
    expect(patch).toHaveBeenCalledTimes(1);
  });
});

describe("child sessions", () => {
  it("lists a session's children", async () => {
    const { client, get } = fakeClient({ get: () => ({ children: [] }) });

    await tool("list_session_children").run(client, { session_id: "sess/1" });

    expect(get).toHaveBeenCalledWith("/sessions/sess%2F1/children");
  });

  it("reads one child with only the summary unless more is asked for", async () => {
    const { client, get } = fakeClient({ get: () => ({ session: { id: "child/1" } }) });

    await tool("get_session_child").run(client, { session_id: "sess/1", child_id: "child/1" });

    expect(get).toHaveBeenCalledWith("/sessions/sess%2F1/children/child%2F1", {
      include: undefined,
      trajectoryLimit: undefined,
      trajectoryCursor: undefined,
    });
  });

  it("includes the final response and a trajectory page, passing the page options through", async () => {
    const { client, get } = fakeClient({ get: () => ({}) });

    await tool("get_session_child").run(client, {
      session_id: "s1",
      child_id: "c1",
      include_result: true,
      include_trajectory: true,
      trajectory_limit: 50,
      trajectory_cursor: "cursor-1",
    });

    expect(get).toHaveBeenCalledWith("/sessions/s1/children/c1", {
      include: "result,trajectory",
      trajectoryLimit: 50,
      trajectoryCursor: "cursor-1",
    });
  });

  it("includes the trajectory whenever a page of it is asked for", async () => {
    const { client, get } = fakeClient({ get: () => ({}) });

    await tool("get_session_child").run(client, {
      session_id: "s1",
      child_id: "c1",
      trajectory_cursor: "cursor-2",
    });

    expect(get).toHaveBeenCalledWith("/sessions/s1/children/c1", {
      include: "trajectory",
      trajectoryLimit: undefined,
      trajectoryCursor: "cursor-2",
    });
  });

  it("caps a trajectory page as get_session_events caps its pages", async () => {
    const { client, get } = fakeClient({});

    await expect(
      tool("get_session_child").run(client, {
        session_id: "s1",
        child_id: "c1",
        trajectory_limit: 201,
      })
    ).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    await tool("get_session_child").run(client, {
      session_id: "s1",
      child_id: "c1",
      trajectory_limit: 200,
    });
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("automation invocations and runs", () => {
  it("lists invocations, then reads each child run by its own id", async () => {
    const invocations = {
      invocations: [
        { id: "inv_2", runs: [{ id: "run_b" }, { id: "run_c" }] },
        { id: "inv_1", runs: [] },
      ],
      total: 2,
    };
    const { client, get } = fakeClient({
      get: (path) =>
        path.endsWith("/invocations") ? invocations : { run: { id: path.split("/").at(-1) } },
    });

    const listed = (await tool("list_automation_invocations").run(client, {
      automation_id: "auto_1",
      limit: 10,
    })) as typeof invocations;
    expect(get).toHaveBeenCalledWith("/automations/auto_1/invocations", { limit: 10 });

    const childIds = listed.invocations.flatMap((invocation) =>
      invocation.runs.map((run) => run.id)
    );
    expect(childIds).toEqual(["run_b", "run_c"]);
    for (const runId of childIds) {
      await expect(
        tool("get_automation_run").run(client, { automation_id: "auto_1", run_id: runId })
      ).resolves.toEqual({ run: { id: runId } });
    }
    expect(get).toHaveBeenCalledWith("/automations/auto_1/runs/run_b");
    expect(get).toHaveBeenCalledWith("/automations/auto_1/runs/run_c");
  });
});

describe("list_skills", () => {
  it("pages through the catalog with the caller's cursor", async () => {
    const { client, get } = fakeClient({ get: () => ({ skills: [], hasMore: false }) });

    await tool("list_skills").run(client, { limit: 25, cursor: "deploy-service" });

    expect(get).toHaveBeenCalledWith("/skills", { limit: 25, cursor: "deploy-service" });
  });
});

describe("list_automations", () => {
  it("camel-cases the filters and passes the caller's cursor through", async () => {
    const { client, get } = fakeClient({
      get: () => ({ automations: [], hasMore: false, nextCursor: null }),
    });

    await tool("list_automations").run(client, {
      search: "nightly",
      repo_owner: "group/subgroup",
      repo_name: "api",
      limit: 50,
      cursor: "opaque",
    });

    expect(get).toHaveBeenCalledWith("/automations", {
      search: "nightly",
      repoOwner: "group/subgroup",
      repoName: "api",
      limit: 50,
      cursor: "opaque",
    });
  });

  it("refuses a blank or over-long search rather than letting the route answer", () => {
    // The route trims search and drops the filter when nothing survives, so a
    // blank one would answer with every automation; past its own cap it answers
    // 400, which the tool should not have let the model reach.
    const schema = z.object(tool("list_automations").inputSchema);

    expect(schema.safeParse({ search: "   " }).success).toBe(false);
    expect(schema.safeParse({ search: "x".repeat(MAX_AUTOMATION_NAME_LENGTH + 1) }).success).toBe(
      false
    );
    expect(schema.parse({ search: " nightly " }).search).toBe("nightly");
  });

  it("sends no filters of its own, leaving the control plane's page size", async () => {
    // Every value here is undefined, which the client drops from the query
    // string — a limit invented locally would override the server default and
    // then have to be kept in step with it.
    const { client, get } = fakeClient({
      get: () => ({ automations: [], hasMore: false, nextCursor: null }),
    });

    await tool("list_automations").run(client, {});

    expect(get).toHaveBeenCalledWith("/automations", {
      search: undefined,
      repoOwner: undefined,
      repoName: undefined,
      limit: undefined,
      cursor: undefined,
    });
  });
});

describe("create_automation", () => {
  it("camel-cases the body and defaults a schedule's timezone", async () => {
    const { client, post } = fakeClient({ post: () => ({ automation: { id: "auto_1" } }) });

    await tool("create_automation").run(client, {
      name: "Nightly sync",
      instructions: "Run the tests",
      schedule_cron: "0 9 * * *",
      repositories: [{ repo_owner: "acme", repo_name: "web-app", base_branch: "develop" }],
    });

    expect(post).toHaveBeenCalledWith("/automations", {
      teamId: undefined,
      name: "Nightly sync",
      instructions: "Run the tests",
      triggerType: undefined,
      scheduleCron: "0 9 * * *",
      scheduleTz: "UTC",
      eventType: undefined,
      triggerConfig: undefined,
      repositories: [{ repoOwner: "acme", repoName: "web-app", baseBranch: "develop" }],
      environmentIds: undefined,
      harness: undefined,
      model: undefined,
      reasoningEffort: undefined,
    });
  });

  it("forwards the owning team, which a workspace may require on creation", async () => {
    const { client, post } = fakeClient({ post: () => ({ automation: { id: "auto_1" } }) });

    await tool("create_automation").run(client, {
      team_id: "team_platform",
      name: "Nightly sync",
      instructions: "Run the tests",
      schedule_cron: "0 9 * * *",
    });

    expect(post).toHaveBeenCalledWith(
      "/automations",
      expect.objectContaining({ teamId: "team_platform" })
    );
    await expect(
      tool("create_automation").run(client, {
        team_id: "platform",
        name: "Nightly sync",
        instructions: "Run the tests",
      })
    ).rejects.toThrow();
  });

  it("forwards the concurrent run limit and refuses one outside its range", async () => {
    const { client, post } = fakeClient({ post: () => ({ automation: { id: "auto_1" } }) });

    await tool("create_automation").run(client, {
      name: "Implement tickets",
      instructions: "Pick the next ticket",
      schedule_cron: "*/5 * * * *",
      max_concurrent_runs: 10,
    });

    expect(post).toHaveBeenCalledWith(
      "/automations",
      expect.objectContaining({ maxConcurrentRuns: 10 })
    );
    await expect(
      tool("create_automation").run(client, {
        name: "Implement tickets",
        instructions: "Pick the next ticket",
        max_concurrent_runs: 11,
      })
    ).rejects.toThrow();
  });

  it("forwards cancel_in_progress for a GitHub event automation", async () => {
    const { client, post } = fakeClient({ post: () => ({ automation: { id: "auto_1" } }) });

    await tool("create_automation").run(client, {
      name: "Review pushes",
      instructions: "Review the new commits",
      trigger_type: "github_event",
      event_type: "pull_request.synchronize",
      cancel_in_progress: true,
    });

    expect(post).toHaveBeenCalledWith(
      "/automations",
      expect.objectContaining({ cancelInProgress: true })
    );
  });

  it("forwards commit_status_context for a PR event automation", async () => {
    const { client, post } = fakeClient({ post: () => ({ automation: { id: "auto_1" } }) });

    await tool("create_automation").run(client, {
      name: "Review pushes",
      instructions: "Review the new commits",
      trigger_type: "github_event",
      event_type: "pull_request.synchronize",
      commit_status_context: "open-inspect",
    });

    expect(post).toHaveBeenCalledWith(
      "/automations",
      expect.objectContaining({ commitStatusContext: "open-inspect" })
    );
  });

  it("keeps the caller's timezone rather than the default", async () => {
    const { client, post } = fakeClient({ post: () => ({ automation: { id: "auto_1" } }) });

    await tool("create_automation").run(client, {
      name: "Nightly sync",
      instructions: "Run the tests",
      schedule_cron: "0 9 * * *",
      schedule_tz: "Europe/Berlin",
    });

    expect(post).toHaveBeenCalledWith(
      "/automations",
      expect.objectContaining({ scheduleTz: "Europe/Berlin" })
    );
  });

  it("sends no timezone on an event trigger, which the control plane refuses one on", async () => {
    const { client, post } = fakeClient({ post: () => ({ automation: { id: "auto_1" } }) });

    await tool("create_automation").run(client, {
      name: "Review PRs",
      instructions: "Review the diff",
      trigger_type: "github_event",
      event_type: "pull_request.opened",
      repositories: [{ repo_owner: "acme", repo_name: "web-app" }],
    });

    expect(post).toHaveBeenCalledWith(
      "/automations",
      expect.objectContaining({
        triggerType: "github_event",
        eventType: "pull_request.opened",
        scheduleCron: undefined,
        scheduleTz: undefined,
        // Omitted, not null: the control plane reads an omitted base branch as
        // "the repository's own default" and a null one the same way, but only
        // the list entry itself carries that null.
        repositories: [{ repoOwner: "acme", repoName: "web-app", baseBranch: null }],
      })
    );
  });

  it("forwards the Sentry client secret, without which a sentry trigger is refused", async () => {
    // The control plane 400s every sentry create that carries no secret, so a
    // tool that could not send one advertised a trigger it could never use.
    const { client, post } = fakeClient({ post: () => ({ automation: { id: "auto_1" } }) });

    await tool("create_automation").run(client, {
      name: "Triage Sentry issues",
      instructions: "Investigate the issue",
      trigger_type: "sentry",
      sentry_client_secret: "sntrys_abc123",
    });

    expect(post).toHaveBeenCalledWith(
      "/automations",
      expect.objectContaining({ triggerType: "sentry", sentryClientSecret: "sntrys_abc123" })
    );
  });

  it("omits the Sentry secret entirely when none was given", async () => {
    const { client, post } = fakeClient({ post: () => ({ automation: { id: "auto_1" } }) });

    await tool("create_automation").run(client, {
      name: "Nightly sync",
      instructions: "Run the tests",
      schedule_cron: "0 9 * * *",
    });

    expect(post).toHaveBeenCalledWith(
      "/automations",
      expect.objectContaining({ sentryClientSecret: undefined })
    );
  });

  it("returns what the control plane reported, including a one-time webhook key", async () => {
    // The key is shown once at creation and never again, so narrowing the
    // response would make a webhook automation uncallable.
    const created = {
      automation: { id: "auto_1", name: "On push" },
      webhookApiKey: "whk_secret",
      webhookUrl: "https://cp.test/webhooks/automation/auto_1",
      warning: "Next scheduled run is more than 31 days away",
    };
    const { client } = fakeClient({ post: () => created });

    await expect(
      tool("create_automation").run(client, {
        name: "On push",
        instructions: "Do the thing",
        trigger_type: "webhook",
      })
    ).resolves.toEqual(created);
  });
});

describe("trigger_automation", () => {
  it("posts to the automation's trigger route", async () => {
    const { client, post } = fakeClient({
      post: () => ({ invocationId: "inv_1", runs: [{ id: "run_1" }] }),
    });

    const result = await tool("trigger_automation").run(client, { automation_id: "auto_1" });

    expect(post).toHaveBeenCalledWith("/automations/auto_1/trigger", {});
    expect(result).toEqual({ invocationId: "inv_1", runs: [{ id: "run_1" }] });
  });

  it("escapes the automation id into the path", async () => {
    const { client, post } = fakeClient({ post: () => ({ invocationId: "inv_1", runs: [] }) });

    await tool("trigger_automation").run(client, { automation_id: "auto/../1" });

    expect(post).toHaveBeenCalledWith("/automations/auto%2F..%2F1/trigger", {});
  });
});

describe("import_skill_from_git", () => {
  it("confirms the import against the digests the preview returned", async () => {
    const { client, post } = fakeClient({
      post: (path) => (path.endsWith("/preview") ? preview() : storedSkill()),
    });

    await tool("import_skill_from_git").run(client, {
      repo_owner: "acme",
      repo_name: "skills",
      ref: "main",
      subdirectory: "skills/deploy",
    });

    // Unconfirmed, the control plane would store whatever the source says at
    // apply time rather than what the preview showed.
    expect(post).toHaveBeenLastCalledWith("/skills/import", {
      source: {
        repository: { repoOwner: "acme", repoName: "skills" },
        ref: "main",
        subdirectory: "skills/deploy",
      },
      name: null,
      assignments: [],
      expectedCommitSha: "c".repeat(40),
      expectedSourceSha256: SOURCE_SHA256,
      expectedRevisionSha256: REVISION_SHA256,
    });
  });

  it("passes assignments through, since an unassigned skill loads nowhere", async () => {
    const { client, post } = fakeClient({
      post: (path) => (path.endsWith("/preview") ? preview() : storedSkill()),
    });

    await tool("import_skill_from_git").run(client, {
      repo_owner: "acme",
      repo_name: "skills",
      assignments: [{ type: "global" }],
    });

    expect(post).toHaveBeenLastCalledWith(
      "/skills/import",
      expect.objectContaining({ assignments: [{ type: "global" }] })
    );
  });

  it("names the tool that takes over when the skill already exists", async () => {
    const { client, post } = fakeClient({
      post: (path) =>
        path.endsWith("/preview") ? preview({ nameAvailable: false }) : storedSkill(),
    });

    await expect(
      tool("import_skill_from_git").run(client, { repo_owner: "acme", repo_name: "skills" })
    ).rejects.toThrow(/update_skill_from_git/);

    // Refused before the write, not after a 409 from the control plane.
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("reports file paths rather than file contents", async () => {
    const { client } = fakeClient({
      post: (path) => (path.endsWith("/preview") ? preview() : storedSkill()),
    });

    const report = (await tool("import_skill_from_git").run(client, {
      repo_owner: "acme",
      repo_name: "skills",
    })) as { files: string[]; skill: Record<string, unknown>; warnings: unknown[] };

    expect(report.files).toEqual(["SKILL.md"]);
    expect(report.skill).not.toHaveProperty("body");
    expect(report.skill).not.toHaveProperty("files");
    expect(report.warnings).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain("# Deploy");
  });
});

describe("update_skill_from_git", () => {
  it("pins the re-import to the revision it read, so a concurrent edit loses", async () => {
    const { client, post } = fakeClient({
      get: () => storedSkill({ currentRevisionId: "skillrev_1", revisionNumber: 1 }),
      post: (path) =>
        path.endsWith("/preview") ? preview() : { ...storedSkill(), revisionCreated: true },
    });

    await tool("update_skill_from_git").run(client, { skill_id: "skill_1", ref: "v2" });

    expect(post).toHaveBeenLastCalledWith(
      "/skills/skill_1/reimport",
      {
        ref: "v2",
        expectedCommitSha: "c".repeat(40),
        expectedSourceSha256: SOURCE_SHA256,
        expectedRevisionSha256: REVISION_SHA256,
      },
      { headers: { "If-Match": '"skillrev_1"' } }
    );
  });

  it("defaults the ref to the one the skill recorded", async () => {
    const { client, post } = fakeClient({
      get: () => storedSkill(),
      post: (path) =>
        path.endsWith("/preview") ? preview() : { ...storedSkill(), revisionCreated: true },
    });

    await tool("update_skill_from_git").run(client, { skill_id: "skill_1" });

    expect(post).toHaveBeenCalledWith("/skills/skill_1/reimport/preview", { ref: null });
  });

  it("surfaces an unchanged source rather than reporting a revision that was not added", async () => {
    const { client } = fakeClient({
      get: () => storedSkill(),
      post: (path) =>
        path.endsWith("/preview") ? preview() : { ...storedSkill(), revisionCreated: false },
    });

    const report = (await tool("update_skill_from_git").run(client, { skill_id: "skill_1" })) as {
      revisionCreated: boolean;
      previousRevisionId: string;
    };

    expect(report.revisionCreated).toBe(false);
    expect(report.previousRevisionId).toBe("skillrev_2");
  });

  it("reports the provenance that was stored, not the one that was previewed", async () => {
    // A ref that advanced without changing the generated bytes keeps the old
    // revision and the commit it was recorded at. Reporting the previewed
    // commit would tell the model the skill moved when it did not.
    const { client } = fakeClient({
      get: () => storedSkill(),
      post: (path) =>
        path.endsWith("/preview")
          ? preview({ source: { ...preview().source, commitSha: "b".repeat(40) } })
          : { ...storedSkill(), revisionCreated: false },
    });

    const report = (await tool("update_skill_from_git").run(client, { skill_id: "skill_1" })) as {
      source: { commitSha: string };
      revisionCreated: boolean;
    };

    expect(report.source.commitSha).toBe("a".repeat(40));
    expect(report.revisionCreated).toBe(false);
  });

  it("refuses a re-import result it does not recognize rather than inventing one", async () => {
    // The route always reports whether a revision was added; a result without it is not one this
    // build can describe, and guessing would report a storage fact nobody stated.
    const { client } = fakeClient({
      get: () => storedSkill(),
      post: (path) => (path.endsWith("/preview") ? preview() : storedSkill()),
    });

    await expect(
      tool("update_skill_from_git").run(client, { skill_id: "skill_1" })
    ).rejects.toThrow(/unrecognized re-import result/);
  });

  it("tolerates fields a newer control plane adds", async () => {
    const { client } = fakeClient({
      get: () => storedSkill({ pinned: true }),
      post: (path) =>
        path.endsWith("/preview")
          ? preview({ provenanceNote: "new", warnings: [{ code: "future-code", message: "m" }] })
          : { ...storedSkill(), revisionCreated: true, auditId: "a1" },
    });

    await expect(
      tool("update_skill_from_git").run(client, { skill_id: "skill_1" })
    ).resolves.toMatchObject({ revisionCreated: true, warnings: [{ code: "future-code" }] });
  });

  it("escapes the skill id into the path", async () => {
    const { client, get } = fakeClient({
      get: () => storedSkill(),
      post: (path) =>
        path.endsWith("/preview") ? preview() : { ...storedSkill(), revisionCreated: true },
    });

    await tool("update_skill_from_git").run(client, { skill_id: "skill/../1" });

    expect(get).toHaveBeenCalledWith("/skills/skill%2F..%2F1");
  });
});

describe("tool scopes", () => {
  const { client } = fakeClient({});

  it("asks only for grantable permissions the tool's description names", () => {
    for (const tool of TOOLS) {
      expect(tool.scopes.length, tool.name).toBeGreaterThan(0);
      for (const scope of tool.scopes) {
        expect(isPersonalAccessTokenGrantable(scope), `${tool.name} ${scope}`).toBe(true);
        expect(tool.requires, `${tool.name} ${scope}`).toContain(scope);
      }
    }
  });

  it("asks a read tool for reads, and for sessions.create only to choose where a session goes", () => {
    // A discovery tool writes nothing, but it reads teams and models only for creating a session,
    // and a token reaches them only with sessions.create.
    const discovery = new Set(["list_session_targets", "list_models"]);
    for (const tool of TOOLS.filter((candidate) => candidate.readOnly)) {
      const writes = tool.scopes.filter((scope) => !isPersonalAccessTokenReadOnlyPermission(scope));
      expect(writes, tool.name).toEqual(discovery.has(tool.name) ? ["sessions.create"] : []);
    }
  });

  it("lists exactly the scopes of the tools a read-only connection can use as the reads sign-in asks for", () => {
    const reads = new Set<string>(
      TOOLS.filter(
        (tool) => tool.readOnly && tool.scopes.every(isPersonalAccessTokenReadOnlyPermission)
      ).flatMap((tool) => [...tool.scopes])
    );
    expect(TOOL_READ_SCOPES).toEqual(PERMISSION_IDS.filter((permission) => reads.has(permission)));
  });

  it("adds the use permission for the target a call names", async () => {
    const create = TOOLS.find((tool) => tool.name === "create_session")!;
    const base = ["sessions.create", "sessions.read", "sessions.collaborate"];
    await expect(
      create.needs(client, { prompt: "x", repo_owner: "acme", repo_name: "web" }, [])
    ).resolves.toEqual({ needed: [...base, "repositories.use"], lookUp: [] });
    await expect(
      create.needs(client, { prompt: "x", environment_id: "env_1" }, [])
    ).resolves.toEqual({ needed: [...base, "environments.use"], lookUp: [] });

    const automation = TOOLS.find((tool) => tool.name === "create_automation")!;
    await expect(
      automation.needs(
        client,
        { name: "n", instructions: "i", schedule_cron: "0 * * * *", environment_ids: ["env_1"] },
        []
      )
    ).resolves.toEqual({
      needed: ["automations.create", "sessions.create", "environments.use"],
      lookUp: [],
    });
  });

  it("needs nothing of arguments the tool refuses", async () => {
    const create = TOOLS.find((tool) => tool.name === "create_session")!;
    await expect(create.needs(client, { prompt: 1 }, [])).resolves.toBeNull();
  });
});

describe("trigger_automation scope lookup", () => {
  const trigger = TOOLS.find((tool) => tool.name === "trigger_automation")!;
  const own = ["automations.trigger.own", "sessions.create"];
  const automation = {
    automation: { repositories: [{ repoOwner: "acme", repoName: "web" }], environmentIds: [] },
  };

  it("does not look when the token already holds both use permissions", async () => {
    const { client, get } = fakeClient({ get: () => automation });
    await expect(
      trigger.needs(client, { automation_id: "a" }, [
        "automations.read",
        "repositories.use",
        "environments.use",
      ])
    ).resolves.toEqual({ needed: own, lookUp: [] });
    expect(get).not.toHaveBeenCalled();
  });

  it("asks for automations.read, without looking, when the token cannot read it", async () => {
    const { client, get } = fakeClient({ get: () => automation });
    await expect(
      trigger.needs(client, { automation_id: "a" }, ["automations.trigger.own"])
    ).resolves.toEqual({ needed: own, lookUp: ["automations.read"] });
    expect(get).not.toHaveBeenCalled();
  });

  it("names the use permission the automation's targets need", async () => {
    const { client, get } = fakeClient({ get: () => automation });
    await expect(
      trigger.needs(client, { automation_id: "a" }, ["automations.read"])
    ).resolves.toEqual({ needed: [...own, "repositories.use"], lookUp: [] });
    expect(get).toHaveBeenCalledWith("/automations/a");
  });

  it("finds out nothing for arguments the tool refuses", async () => {
    const { client, get } = fakeClient({ get: () => automation });
    await expect(trigger.needs(client, {}, ["automations.read"])).resolves.toBeNull();
    expect(get).not.toHaveBeenCalled();
  });
});

describe("analytics tools", () => {
  const DAY = 86_400_000;
  const endAt = Date.UTC(2026, 8, 24, 12);

  /** A dashboard as the control plane returns it, with the fields these tools never report. */
  function dashboard(overrides: { privateSessionsCostUsd?: number | null } = {}) {
    return {
      generatedAt: endAt,
      window: { days: 7, scope: "all", startAt: endAt - 7 * DAY, endAt },
      summary: {
        totalSessions: 6,
        activeUsers: 2,
        totalCost: 107,
        privateSessionsCostUsd: overrides.privateSessionsCostUsd ?? null,
        avgCost: 107 / 6,
        totalPrs: 1,
        cacheHitRatio: 0.75,
        statusBreakdown: {},
        inputTokens: 100,
        outputTokens: 40,
        reasoningTokens: 0,
        cacheReadTokens: 300,
        cacheWriteTokens: 0,
      },
      breakdowns: {
        provider: { entries: [{ sessions: 4, subscriptionSessions: 1 }, { sessions: 2 }] },
        user: { entries: [{ key: "user-1", displayName: "Zoe" }] },
      },
      pullRequests: { funnel: {} },
      runs: [{ rootSessionId: "s1" }],
      spend: {
        daily: [
          { date: "2026-09-18", sources: { user: 2, automation: 1 } },
          { date: "2026-09-22", sources: { user: 3, "github-review": 1 } },
          // Still accruing: the run rate leaves the day the window ends in out.
          { date: "2026-09-24", sources: { user: 100 } },
        ],
        sources: [
          { source: "github-review", runs: 1, cost: 1, previousCost: 2 },
          { source: "user", runs: 4, cost: 105, previousCost: 50 },
          {
            source: "automation",
            automationId: "auto_1",
            automationName: "Nightly",
            runs: 1,
            cost: 1,
            previousCost: 0,
          },
          { source: "agent", runs: 0, cost: 0, previousCost: 3 },
        ],
      },
      reliability: {
        daily: [
          {
            date: "2026-09-18",
            sources: {
              user: { turns: 10, failedTurns: 1 },
              automation: { turns: 4, failedTurns: 1 },
            },
          },
        ],
        sources: [
          {
            source: "user",
            turns: 20,
            failedTurns: 2,
            failedCost: 3,
            previous: { turns: 10, failedTurns: 2 },
          },
          {
            source: "automation",
            automationId: "auto_1",
            automationName: "Nightly",
            turns: 4,
            failedTurns: 1,
            failedCost: 0.5,
            previous: { turns: 0, failedTurns: 0 },
          },
        ],
        reasons: [
          {
            reason: "Sandbox timed out",
            failures: 2,
            cost: 2.123456,
            topSource: "user",
            lastFailedAt: Date.UTC(2026, 8, 22, 9),
          },
        ],
        recent: [
          {
            messageId: "msg_1",
            failedAt: Date.UTC(2026, 8, 22, 9),
            source: "user",
            sessionId: "sess_1",
            sessionTitle: "Fix the build",
            reason: "Sandbox timed out",
            cost: 1,
          },
        ],
        automationRuns: { runs: 4, failed: 1 },
      },
    };
  }

  it("reports the Cost tab's totals, spend per day, and by-source table", async () => {
    const { client, get } = fakeClient({ get: () => dashboard() });

    const report = (await tool("get_cost_analytics").run(client, {
      days: 7,
      scope: "all",
    })) as Record<string, any>;

    expect(get).toHaveBeenCalledWith("/analytics/dashboard", { days: 7, scope: "all" });
    expect(report.window).toEqual({
      days: 7,
      scope: "all",
      startAt: "2026-09-17T12:00:00.000Z",
      endAt: "2026-09-24T12:00:00.000Z",
    });
    expect(report.totals).toEqual({
      spend: 107,
      sessions: 6,
      spendPerSession: 17.8333,
      // Sep 17–23 are complete: (3 + 4) / 7 × 30.
      runRatePerMonth: 30,
      runRateBasis: "7-day average of complete UTC days × 30",
      cacheHitRatio: 0.75,
      subscriptionSessionShare: 0.1667,
      inputTokens: 100,
      outputTokens: 40,
    });
    // Every day the window touches, quiet days as zero.
    expect(report.daily).toHaveLength(8);
    expect(report.daily[1]).toEqual({
      date: "2026-09-18",
      spend: 3,
      bySource: { user: 2, automation: 1 },
    });
    expect(report.daily[2]).toEqual({ date: "2026-09-19", spend: 0, bySource: {} });
    // Largest spend first, sources without spend left out, as the tab lists them.
    expect(report.bySource).toEqual([
      {
        source: "user",
        runs: 4,
        spend: 105,
        share: 0.9813,
        spendPerRun: 26.25,
        previousSpend: 50,
        changeVsPrevious: 1.1,
        turnErrorRate: 0.1,
      },
      {
        source: "github-review",
        runs: 1,
        spend: 1,
        share: 0.0093,
        spendPerRun: 1,
        previousSpend: 2,
        changeVsPrevious: -0.5,
        turnErrorRate: null,
      },
      {
        source: "automation",
        automationId: "auto_1",
        automationName: "Nightly",
        runs: 1,
        spend: 1,
        share: 0.0093,
        spendPerRun: 1,
        previousSpend: 0,
        changeVsPrevious: null,
        turnErrorRate: 0.25,
      },
    ]);
    expect(JSON.stringify(report)).not.toContain("Zoe");
  });

  it("reports private-session spend only to a viewer the control plane sends it to", async () => {
    const { client } = fakeClient({ get: () => dashboard({ privateSessionsCostUsd: 12.5 }) });
    const report = (await tool("get_cost_analytics").run(client, {})) as Record<string, any>;
    expect(report.totals.privateSessionsSpend).toBe(12.5);
  });

  it("reports the Reliability tab's KPIs, daily error rate, reasons, sources, and failures", async () => {
    const { client, get } = fakeClient({ get: () => dashboard() });

    const report = (await tool("get_reliability_analytics").run(client, {
      days: 14,
      scope: "automation",
    })) as Record<string, any>;

    expect(get).toHaveBeenCalledWith("/analytics/dashboard", { days: 14, scope: "automation" });
    expect(report.totals).toEqual({
      turns: 24,
      failedTurns: 3,
      turnErrorRate: 0.125,
      failedTurnSpend: 3.5,
      // Against the 107 booked on the window's days.
      failedTurnSpendShare: 0.0327,
      automationRuns: 4,
      failedAutomationRuns: 1,
      automationRunFailureRate: 0.25,
    });
    expect(report.daily).toHaveLength(8);
    expect(report.daily[1]).toEqual({
      date: "2026-09-18",
      turns: 14,
      failedTurns: 2,
      turnErrorRate: 0.1429,
      bySource: {
        user: { turns: 10, failedTurns: 1, turnErrorRate: 0.1 },
        automation: { turns: 4, failedTurns: 1, turnErrorRate: 0.25 },
      },
    });
    expect(report.daily[0]).toEqual({
      date: "2026-09-17",
      turns: 0,
      failedTurns: 0,
      turnErrorRate: null,
      bySource: {},
    });
    expect(report.topFailureReasons).toEqual([
      {
        reason: "Sandbox timed out",
        failures: 2,
        spend: 2.1235,
        topSource: "user",
        lastFailedAt: "2026-09-22T09:00:00.000Z",
      },
    ]);
    // Highest error rate first, with the change in points against the previous window.
    expect(report.bySource).toEqual([
      {
        source: "automation",
        automationId: "auto_1",
        automationName: "Nightly",
        turns: 4,
        failedTurns: 1,
        turnErrorRate: 0.25,
        failedTurnSpend: 0.5,
        previousTurnErrorRate: null,
        errorRateChange: null,
      },
      {
        source: "user",
        turns: 20,
        failedTurns: 2,
        turnErrorRate: 0.1,
        failedTurnSpend: 3,
        previousTurnErrorRate: 0.2,
        errorRateChange: -0.1,
      },
    ]);
    expect(report.recentFailures).toEqual([
      {
        failedAt: "2026-09-22T09:00:00.000Z",
        source: "user",
        sessionId: "sess_1",
        sessionTitle: "Fix the build",
        reason: "Sandbox timed out",
        spend: 1,
      },
    ]);
  });

  it.each(["get_cost_analytics", "get_reliability_analytics"])(
    "%s leaves unset filters to the route's defaults and refuses ones it does not offer",
    async (name) => {
      const { client, get } = fakeClient({ get: () => dashboard() });

      await tool(name).run(client, {});
      expect(get).toHaveBeenCalledWith("/analytics/dashboard", {
        days: undefined,
        scope: undefined,
      });

      await expect(tool(name).run(client, { days: 10 })).rejects.toThrow(/days/);
      await expect(tool(name).run(client, { scope: "bots" })).rejects.toThrow(/scope/);
      expect(get).toHaveBeenCalledTimes(1);
    }
  );

  it.each(["get_cost_analytics", "get_reliability_analytics"])(
    "%s needs analytics.read, and names it when the token lacks it",
    async (name) => {
      const definition = tool(name);
      const { client } = fakeClient({
        get: () => {
          throw new ControlPlaneError(
            `GET /analytics/dashboard returned 403: {"reason_code":"missing_permission"}\n` +
              MISSING_PERMISSION_HINT,
            403,
            "missing_permission"
          );
        },
      });

      expect(definition.requires).toBe("analytics.read");
      await expect(definition.needs(client, {}, [])).resolves.toEqual({
        needed: ["analytics.read"],
        lookUp: [],
      });
      const refused = await callTool(definition, client, {});
      expect(refused.isError).toBe(true);
      expect(refused.content[0]?.text).toContain(
        "This tool needs a token granted analytics.read, which this token lacks"
      );
    }
  );

  it("refuses a dashboard it does not recognize rather than reporting zeros", async () => {
    const { client } = fakeClient({ get: () => ({ window: {} }) });
    await expect(tool("get_cost_analytics").run(client, {})).rejects.toThrow(
      /unrecognized analytics dashboard/
    );
  });
});
