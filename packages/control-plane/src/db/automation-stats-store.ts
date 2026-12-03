/**
 * An automation's recent runs, spend and merged pull requests, for its detail page.
 *
 * Run counts come from `automation_runs` and are not filtered by session visibility, like the
 * run history beside them. Spend and pull requests are read through the sessions the viewer may
 * read, with sub-sessions rolled up to the run session at their root, as in Analytics. Run
 * History's per-run cost is read the same way.
 */

import type { SessionViewer } from "@open-inspect/shared";
import type {
  AutomationStatsDay,
  AutomationStatsResponse,
} from "@open-inspect/shared/types/automations";
import { z } from "zod";
import type { TeamsEnforcementMode } from "../authorization/teams-enforcement";
import { parseRows } from "./analytics-store";
import { MAX_D1_QUERY_PARAMETERS } from "./query-limits";
import { visibleSessionsPredicate } from "./session-visibility";
import { getSpendWindowDays } from "./spend-analytics-store";
import type { SqlDatabase } from "./sql-database";
import { MS_PER_DAY, utcDateFromDayIndex } from "./utc-day";

/** Run statuses counted as failures; skipped runs are counted on their own. */
const FAILED_RUN_STATUSES_SQL = "('failed', 'unauthorized')";

const runCountsRowSchema = z.object({
  runs: z.number(),
  failed_runs: z.number(),
  skipped_runs: z.number(),
});

const dailyRowSchema = z.object({
  day_index: z.number(),
  completed_cost: z.number(),
  failed_cost: z.number(),
});

const mergedRowSchema = z.object({ merged: z.number() });

const runSessionCostRowSchema = z.object({ root_session_id: z.string(), cost: z.number() });

/**
 * Each session the automation's runs used, once. A session that several runs continued (Slack
 * thread or webhook session continuity) counts as failed when any of them failed.
 */
const RUN_SESSIONS_CTE = `run_sessions AS (
  SELECT session_id,
         MAX(CASE WHEN status IN ${FAILED_RUN_STATUSES_SQL} THEN 1 ELSE 0 END) AS failed
  FROM automation_runs
  WHERE automation_id = ? AND session_id IS NOT NULL
  GROUP BY session_id
)`;

export class AutomationStatsStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly viewer: SessionViewer,
    private readonly mode: TeamsEnforcementMode
  ) {}

  /** Everything is bounded by the whole UTC days the window touches, as in Analytics. */
  async get(
    automationId: string,
    window: AutomationStatsResponse["window"]
  ): Promise<AutomationStatsResponse> {
    const { firstDay, lastDay } = getSpendWindowDays(window);
    const windowStart = firstDay * MS_PER_DAY;
    const windowEnd = (lastDay + 1) * MS_PER_DAY;
    const visible = visibleSessionsPredicate("s", this.viewer, { mode: this.mode });

    const [counts, daily, merged] = await this.db.batch([
      this.db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN status <> 'skipped' THEN 1 ELSE 0 END), 0) AS runs,
             COALESCE(SUM(CASE WHEN status IN ${FAILED_RUN_STATUSES_SQL} THEN 1 ELSE 0 END), 0)
               AS failed_runs,
             COALESCE(SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END), 0)
               + (SELECT COUNT(*) FROM automation_invocations i
                  WHERE i.automation_id = ? AND i.created_at >= ? AND i.created_at < ?
                    AND NOT EXISTS (SELECT 1 FROM automation_runs c WHERE c.invocation_id = i.id))
               AS skipped_runs
           FROM automation_runs
           WHERE automation_id = ? AND created_at >= ? AND created_at < ?`
        )
        .bind(automationId, windowStart, windowEnd, automationId, windowStart, windowEnd),
      this.db
        .prepare(
          `WITH ${RUN_SESSIONS_CTE}
           SELECT d.day_index,
                  SUM(CASE WHEN rs.failed = 1 THEN 0 ELSE d.cost_usd END) AS completed_cost,
                  SUM(CASE WHEN rs.failed = 1 THEN d.cost_usd ELSE 0 END) AS failed_cost
           FROM run_sessions rs
           JOIN sessions s ON s.root_session_id = rs.session_id
           JOIN session_usage_daily d ON d.session_id = s.id
           WHERE d.day_index BETWEEN ? AND ? AND d.cost_usd > 0 AND ${visible.sql}
           GROUP BY d.day_index
           ORDER BY d.day_index ASC`
        )
        .bind(automationId, firstDay, lastDay, ...visible.params),
      this.db
        .prepare(
          `WITH ${RUN_SESSIONS_CTE}
           SELECT COUNT(*) AS merged
           FROM run_sessions rs
           JOIN sessions s ON s.root_session_id = rs.session_id
           JOIN session_pull_requests p ON p.session_id = s.id
           WHERE p.lifecycle_state = 'merged' AND p.merged_at >= ? AND p.merged_at < ?
             AND ${visible.sql}`
        )
        .bind(automationId, windowStart, windowEnd, ...visible.params),
    ]);

    const runCounts = parseRows(counts?.results, runCountsRowSchema, "automation run counts")[0];
    return {
      window,
      runs: runCounts?.runs ?? 0,
      failedRuns: runCounts?.failed_runs ?? 0,
      skippedRuns: runCounts?.skipped_runs ?? 0,
      mergedPullRequests:
        parseRows(merged?.results, mergedRowSchema, "automation merged pull requests")[0]?.merged ??
        0,
      daily: parseRows(daily?.results, dailyRowSchema, "automation daily spend row").map(
        (row): AutomationStatsDay => ({
          date: utcDateFromDayIndex(row.day_index),
          completedCost: row.completed_cost,
          failedCost: row.failed_cost,
        })
      ),
    };
  }

  /**
   * Each run session's cost with the sub-sessions the viewer may read rolled up to it, keyed by
   * run session. The run sessions themselves were already admitted, so their own cost always
   * counts. Served by idx_sessions_root_updated.
   */
  async getRunSessionCosts(sessionIds: readonly string[]): Promise<Map<string, number>> {
    const costs = new Map<string, number>();
    const visible = visibleSessionsPredicate("c", this.viewer, { mode: this.mode });
    const idsPerQuery = MAX_D1_QUERY_PARAMETERS - visible.params.length;
    for (let offset = 0; offset < sessionIds.length; offset += idsPerQuery) {
      const ids = sessionIds.slice(offset, offset + idsPerQuery);
      const result = await this.db
        .prepare(
          `SELECT c.root_session_id, SUM(c.total_cost) AS cost
           FROM sessions c
           WHERE c.root_session_id IN (${ids.map(() => "?").join(", ")})
             AND (c.id = c.root_session_id OR ${visible.sql})
           GROUP BY c.root_session_id`
        )
        .bind(...ids, ...visible.params)
        .all();
      for (const row of parseRows(
        result.results,
        runSessionCostRowSchema,
        "automation run session cost"
      )) {
        costs.set(row.root_session_id, row.cost);
      }
    }
    return costs;
  }
}
