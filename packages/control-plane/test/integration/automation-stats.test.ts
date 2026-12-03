import { TEST_MODELS } from "@open-inspect/shared/models";
import type {
  AutomationStatsResponse,
  ListAutomationInvocationsResponse,
} from "@open-inspect/shared/types/automations";
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MS_PER_DAY } from "../../src/db/utc-day";
import { cleanD1Tables } from "./cleanup";
import { seedActiveUser, serviceFetch, type ServiceRequestInit } from "./helpers";
import { makeRunRow, seedRun } from "./run-helpers";

const OWNER = "11111111111111111111111111111111";
const OTHER_USER = "22222222222222222222222222222222";
const AUTOMATION_ID = "auto-stats";
const OTHER_AUTOMATION_ID = "auto-stats-other";
const AS_OWNER: ServiceRequestInit = { as: { userId: OWNER, role: "member" } };

const NOW = Date.now();
const TODAY = Math.floor(NOW / MS_PER_DAY);
const YESTERDAY = TODAY - 1;
const LONG_AGO = TODAY - 60;
const IN_WINDOW_AT = YESTERDAY * MS_PER_DAY + 1000;
const OUT_OF_WINDOW_AT = LONG_AGO * MS_PER_DAY;

async function seedAutomation(id: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO automations (id, name, instructions, model, created_by, user_id, created_at, updated_at)
     VALUES (?, 'Stats', 'Fixture only; never execute', '${TEST_MODELS.default}', ?, ?, 1000, 1000)`
  )
    .bind(id, OWNER, OWNER)
    .run();
}

async function seedSession(
  id: string,
  options: {
    automationId?: string;
    parentSessionId?: string;
    userId?: string;
    visibility?: "workspace" | "private";
    totalCost: number;
    dailyCost?: Array<[day: number, cost: number]>;
  }
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO sessions
       (id, title, user_id, visibility, repo_owner, repo_name, status, automation_id,
        parent_session_id, spawn_source, total_cost, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'acme', 'web', 'completed', ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      id,
      options.userId ?? OWNER,
      options.visibility ?? "workspace",
      options.automationId ?? null,
      options.parentSessionId ?? null,
      options.parentSessionId ? "agent" : "automation",
      options.totalCost,
      IN_WINDOW_AT,
      IN_WINDOW_AT
    )
    .run();
  for (const [day, cost] of options.dailyCost ?? []) {
    await env.DB.prepare(
      "INSERT INTO session_usage_daily (session_id, day_index, cost_usd) VALUES (?, ?, ?)"
    )
      .bind(id, day, cost)
      .run();
  }
}

let nextPullRequestNumber = 1;

async function seedMergedPullRequest(id: string, sessionId: string, mergedAt: number) {
  const prNumber = nextPullRequestNumber++;
  await env.DB.prepare(
    `INSERT INTO session_pull_requests
       (artifact_id, session_id, repo_owner, repo_name, pr_number, url, lifecycle_state,
        is_draft, head_branch, base_branch, created_at, updated_at, merged_at)
     VALUES (?, ?, 'acme', 'web', ?, ?, 'merged', 0, 'feature', 'main', ?, ?, ?)`
  )
    .bind(
      id,
      sessionId,
      prNumber,
      `https://example.com/pr/${prNumber}`,
      mergedAt,
      mergedAt,
      mergedAt
    )
    .run();
}

async function seedSkippedInvocation(id: string, createdAt: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO automation_invocations
       (id, automation_id, source, scheduled_at, skip_reason, created_at, updated_at)
     VALUES (?, ?, 'manual', NULL, 'concurrent_run_active', ?, ?)`
  )
    .bind(id, AUTOMATION_ID, createdAt, createdAt)
    .run();
}

async function seedAutomationRun(
  id: string,
  status: "completed" | "failed" | "unauthorized" | "skipped" | "running",
  sessionId: string | null,
  createdAt = IN_WINDOW_AT,
  automationId = AUTOMATION_ID
): Promise<void> {
  await seedRun(
    makeRunRow(automationId, {
      id,
      invocation_id: `inv-${id}`,
      session_id: sessionId,
      status,
      skip_reason: status === "skipped" ? "concurrent_run_active" : null,
      failure_reason: status === "failed" ? "boom" : null,
      scheduled_at: createdAt,
      created_at: createdAt,
    })
  );
}

async function getStats(init: ServiceRequestInit = AS_OWNER): Promise<Response> {
  return serviceFetch(`https://cp.test/automations/${AUTOMATION_ID}/stats`, init);
}

describe("GET /automations/:id/stats (real D1)", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await seedActiveUser(OWNER);
    await seedActiveUser(OTHER_USER);
    await seedAutomation(AUTOMATION_ID);
    await seedAutomation(OTHER_AUTOMATION_ID);
  });
  afterEach(cleanD1Tables);

  it("counts runs by outcome and splits spend between completed and failed runs", async () => {
    await seedSession("s-completed", {
      automationId: AUTOMATION_ID,
      totalCost: 3,
      dailyCost: [
        [YESTERDAY, 1],
        [TODAY, 2],
      ],
    });
    // A sub-session's spend rolls up to the run session at its root.
    await seedSession("s-child", {
      parentSessionId: "s-completed",
      totalCost: 0.5,
      dailyCost: [[TODAY, 0.5]],
    });
    await seedSession("s-failed", {
      automationId: AUTOMATION_ID,
      totalCost: 4,
      dailyCost: [
        [LONG_AGO, 1],
        [YESTERDAY, 3],
      ],
    });
    await seedSession("s-unauthorized", { automationId: AUTOMATION_ID, totalCost: 0 });
    await seedSession("s-other-automation", {
      automationId: OTHER_AUTOMATION_ID,
      totalCost: 9,
      dailyCost: [[TODAY, 9]],
    });
    await seedAutomationRun("run-completed", "completed", "s-completed");
    await seedAutomationRun("run-failed", "failed", "s-failed");
    await seedAutomationRun("run-unauthorized", "unauthorized", "s-unauthorized");
    await seedAutomationRun("run-running", "running", null);
    await seedAutomationRun("run-skipped", "skipped", null);
    await seedAutomationRun("run-old", "failed", null, OUT_OF_WINDOW_AT);
    await seedAutomationRun(
      "run-other",
      "completed",
      "s-other-automation",
      IN_WINDOW_AT,
      OTHER_AUTOMATION_ID
    );
    await seedSkippedInvocation("inv-skipped", IN_WINDOW_AT);
    await seedSkippedInvocation("inv-skipped-old", OUT_OF_WINDOW_AT);
    await seedMergedPullRequest("pr-child", "s-child", IN_WINDOW_AT);
    await seedMergedPullRequest("pr-old", "s-completed", OUT_OF_WINDOW_AT);
    await seedMergedPullRequest("pr-other", "s-other-automation", IN_WINDOW_AT);

    const res = await getStats();

    expect(res.status).toBe(200);
    const body = await res.json<AutomationStatsResponse>();
    expect(body.window.endAt - body.window.startAt).toBe(30 * MS_PER_DAY);
    expect(body).toMatchObject({
      runs: 4,
      failedRuns: 2,
      skippedRuns: 2,
      mergedPullRequests: 1,
      daily: [
        {
          date: new Date(YESTERDAY * MS_PER_DAY).toISOString().slice(0, 10),
          completedCost: 1,
          failedCost: 3,
        },
        {
          date: new Date(TODAY * MS_PER_DAY).toISOString().slice(0, 10),
          completedCost: 2.5,
          failedCost: 0,
        },
      ],
    });
  });

  it("counts a session continued by several runs once", async () => {
    await seedSession("s-thread", {
      automationId: AUTOMATION_ID,
      totalCost: 2,
      dailyCost: [[TODAY, 2]],
    });
    await seedAutomationRun("run-first", "completed", "s-thread");
    await seedAutomationRun("run-follow-up", "failed", "s-thread");

    const body = await (await getStats()).json<AutomationStatsResponse>();

    expect(body.runs).toBe(2);
    expect(body.daily).toEqual([expect.objectContaining({ completedCost: 0, failedCost: 2 })]);
  });

  it("leaves out spend and pull requests of sessions the viewer cannot read", async () => {
    await seedSession("s-private", {
      automationId: AUTOMATION_ID,
      userId: OTHER_USER,
      visibility: "private",
      totalCost: 5,
      dailyCost: [[TODAY, 5]],
    });
    await seedAutomationRun("run-private", "completed", "s-private");
    await seedMergedPullRequest("pr-private", "s-private", IN_WINDOW_AT);

    const asOwner = await (await getStats()).json<AutomationStatsResponse>();
    expect(asOwner).toMatchObject({ runs: 1, mergedPullRequests: 0, daily: [] });

    const asSessionOwner = await (
      await getStats({ as: { userId: OTHER_USER, role: "member" } })
    ).json<AutomationStatsResponse>();
    expect(asSessionOwner).toMatchObject({ runs: 1, mergedPullRequests: 1 });
    expect(asSessionOwner.daily).toHaveLength(1);
  });

  it("refuses actorless bots", async () => {
    const res = await getStats({ service: "slack-bot" });
    expect(res.status).toBe(403);
  });

  it("shows each run's session cost with its sub-sessions in the run history", async () => {
    await seedSession("s-root", { automationId: AUTOMATION_ID, totalCost: 1.25 });
    await seedSession("s-sub", { parentSessionId: "s-root", totalCost: 0.75 });
    await seedAutomationRun("run-root", "completed", "s-root");
    await seedAutomationRun("run-sessionless", "failed", null);

    const res = await serviceFetch(
      `https://cp.test/automations/${AUTOMATION_ID}/invocations`,
      AS_OWNER
    );

    expect(res.status).toBe(200);
    const body = await res.json<ListAutomationInvocationsResponse>();
    const costs = Object.fromEntries(
      body.invocations.flatMap((invocation) =>
        invocation.runs.map((run) => [run.id, run.sessionCost])
      )
    );
    expect(costs).toEqual({ "run-root": 2, "run-sessionless": null });
  });

  it("leaves sub-sessions the viewer cannot read out of a run's cost", async () => {
    await seedSession("s-root", { automationId: AUTOMATION_ID, totalCost: 1.25 });
    await seedSession("s-sub-private", {
      parentSessionId: "s-root",
      userId: OTHER_USER,
      visibility: "private",
      totalCost: 0.75,
    });
    await seedAutomationRun("run-root", "completed", "s-root");

    const costFor = async (userId: string) => {
      const res = await serviceFetch(`https://cp.test/automations/${AUTOMATION_ID}/runs/run-root`, {
        as: { userId, role: "member" },
      });
      expect(res.status).toBe(200);
      return (await res.json<{ run: { sessionCost: number | null } }>()).run.sessionCost;
    };

    expect(await costFor(OWNER)).toBe(1.25);
    expect(await costFor(OTHER_USER)).toBe(2);
  });
});
