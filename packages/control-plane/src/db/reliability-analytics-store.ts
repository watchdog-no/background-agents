import type {
  AnalyticsDailyTurnOutcomePoint,
  AnalyticsFailureReasonEntry,
  AnalyticsRecentFailure,
  AnalyticsReliabilityResponse,
  AnalyticsReliabilitySourceEntry,
} from "@open-inspect/shared/types/analytics";
import { z } from "zod";
import type { TeamsEnforcementMode } from "../authorization/teams-enforcement";
import { parseRows, scopePredicate, type AnalyticsFilters } from "./analytics-store";
import { analyticsVisibilityPredicate, type SessionReadScope } from "./session-visibility";
import {
  decodeSourceRowKey,
  getSpendWindowDays,
  ROOT_AUTOMATION_ID,
  SPEND_SOURCE_EXPRESSION,
  spendSourceSchema,
  USAGE_FROM,
} from "./spend-analytics-store";
import type { SqlDatabase, SqlResult, SqlStatement } from "./sql-database";
import { MS_PER_DAY, utcDateFromDayIndex } from "./utc-day";

export const RELIABILITY_REASONS_LIMIT = 8;
export const RELIABILITY_RECENT_FAILURES_LIMIT = 10;

const dailyRowSchema = z.object({
  day_index: z.number(),
  source: spendSourceSchema,
  turns: z.number(),
  failed_turns: z.number(),
});

const sourceRowSchema = z.object({
  source: spendSourceSchema,
  automation_id: z.string().nullable(),
  automation_name: z.string().nullable(),
  turns: z.number(),
  failed_turns: z.number(),
  failed_cost: z.number(),
  previous_turns: z.number(),
  previous_failed_turns: z.number(),
});

const reasonRowSchema = z.object({
  reason: z.string(),
  failures: z.number(),
  cost: z.number(),
  top_source: spendSourceSchema,
  last_failed_at: z.number(),
});

const recentRowSchema = z.object({
  message_id: z.string(),
  failed_at: z.number(),
  source: spendSourceSchema,
  session_id: z.string(),
  session_title: z.string().nullable(),
  reason: z.string(),
  cost: z.number(),
});

const automationRunsRowSchema = z.object({
  runs: z.number(),
  failed: z.number(),
});

/** Failed turns, attributed to a source the way usage is. */
const FAILED_TURNS_FROM = `session_failed_turns f
  JOIN sessions s ON s.id = f.session_id
  LEFT JOIN sessions r ON r.id = s.root_session_id`;

export class ReliabilityAnalyticsStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly readScope: SessionReadScope,
    private readonly mode: TeamsEnforcementMode
  ) {}

  prepare(filters: AnalyticsFilters): SqlStatement[] {
    const { firstDay, lastDay, previousFirstDay } = getSpendWindowDays(filters);
    // Failures and runs are bounded by the same whole UTC days as the daily rows.
    const windowStart = firstDay * MS_PER_DAY;
    const windowEnd = (lastDay + 1) * MS_PER_DAY;
    const scope = scopePredicate(filters.scope, "s.spawn_source");
    const visible = analyticsVisibilityPredicate("s", this.readScope, this.mode);
    const filtersSql = `${scope.sql} ${visible.sql ? `AND ${visible.sql}` : ""}`;
    const filterBinds = [...scope.binds, ...visible.params];

    const daily = this.db
      .prepare(
        `SELECT d.day_index, ${SPEND_SOURCE_EXPRESSION} AS source,
                SUM(d.turns) AS turns, SUM(d.failed_turns) AS failed_turns
         FROM ${USAGE_FROM}
         WHERE d.day_index BETWEEN ? AND ? AND d.turns > 0 ${filtersSql}
         GROUP BY d.day_index, source
         ORDER BY d.day_index ASC, source ASC`
      )
      .bind(firstDay, lastDay, ...filterBinds);

    const sources = this.db
      .prepare(
        `WITH attributed AS (
           SELECT ${SPEND_SOURCE_EXPRESSION} AS source,
                  ${ROOT_AUTOMATION_ID} AS automation_id,
                  d.day_index >= ? AS in_window,
                  d.turns,
                  d.failed_turns,
                  d.failed_cost_usd
           FROM ${USAGE_FROM}
           WHERE d.day_index BETWEEN ? AND ? AND d.turns > 0 ${filtersSql}
         )
         SELECT attributed.source,
                attributed.automation_id,
                MAX(a.name) AS automation_name,
                COALESCE(SUM(CASE WHEN in_window THEN turns END), 0) AS turns,
                COALESCE(SUM(CASE WHEN in_window THEN failed_turns END), 0) AS failed_turns,
                COALESCE(SUM(CASE WHEN in_window THEN failed_cost_usd END), 0) AS failed_cost,
                COALESCE(SUM(CASE WHEN NOT in_window THEN turns END), 0) AS previous_turns,
                COALESCE(SUM(CASE WHEN NOT in_window THEN failed_turns END), 0)
                  AS previous_failed_turns
         FROM attributed
         LEFT JOIN automations a ON a.id = attributed.automation_id
         GROUP BY attributed.source, attributed.automation_id
         ORDER BY turns DESC, previous_turns DESC, attributed.source ASC, attributed.automation_id ASC`
      )
      .bind(firstDay, previousFirstDay, lastDay, ...filterBinds);

    const reasons = this.db
      .prepare(
        `WITH by_source AS (
           SELECT f.reason,
                  ${SPEND_SOURCE_EXPRESSION} AS source,
                  COUNT(*) AS failures,
                  SUM(f.cost_usd) AS cost,
                  MAX(f.failed_at) AS last_failed_at
           FROM ${FAILED_TURNS_FROM}
           WHERE f.failed_at >= ? AND f.failed_at < ? ${filtersSql}
           GROUP BY f.reason, source
         ),
         ranked AS (
           SELECT reason,
                  source,
                  SUM(failures) OVER (PARTITION BY reason) AS reason_failures,
                  SUM(cost) OVER (PARTITION BY reason) AS reason_cost,
                  MAX(last_failed_at) OVER (PARTITION BY reason) AS reason_last_failed_at,
                  ROW_NUMBER() OVER (PARTITION BY reason ORDER BY failures DESC, source ASC)
                    AS source_rank
           FROM by_source
         )
         SELECT reason,
                reason_failures AS failures,
                reason_cost AS cost,
                source AS top_source,
                reason_last_failed_at AS last_failed_at
         FROM ranked
         WHERE source_rank = 1
         ORDER BY failures DESC, cost DESC, reason ASC
         LIMIT ?`
      )
      .bind(windowStart, windowEnd, ...filterBinds, RELIABILITY_REASONS_LIMIT);

    const recent = this.db
      .prepare(
        `SELECT f.message_id,
                f.failed_at,
                ${SPEND_SOURCE_EXPRESSION} AS source,
                s.id AS session_id,
                s.title AS session_title,
                f.reason,
                f.cost_usd AS cost
         FROM ${FAILED_TURNS_FROM}
         WHERE f.failed_at >= ? AND f.failed_at < ? ${filtersSql}
         ORDER BY f.failed_at DESC, f.session_id ASC, f.message_id ASC
         LIMIT ?`
      )
      .bind(windowStart, windowEnd, ...filterBinds, RELIABILITY_RECENT_FAILURES_LIMIT);

    // Sessionless runs (grant denials, launch failures) have no session to check visibility on.
    const automationRuns = this.db
      .prepare(
        `SELECT COUNT(*) AS runs,
                COALESCE(SUM(CASE WHEN ar.status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
         FROM automation_runs ar
         JOIN sessions s ON s.id = ar.session_id
         WHERE ar.status IN ('completed', 'failed')
           AND ar.completed_at >= ? AND ar.completed_at < ? ${filtersSql}`
      )
      .bind(windowStart, windowEnd, ...filterBinds);

    return [daily, sources, reasons, recent, automationRuns];
  }

  decode([
    daily,
    sources,
    reasons,
    recent,
    automationRuns,
  ]: SqlResult[]): AnalyticsReliabilityResponse {
    const runs = parseRows(
      automationRuns?.results,
      automationRunsRowSchema,
      "automation run outcomes"
    )[0];
    return {
      daily: this.decodeDaily(daily),
      sources: this.decodeSources(sources),
      reasons: this.decodeReasons(reasons),
      recent: this.decodeRecent(recent),
      automationRuns: { runs: runs?.runs ?? 0, failed: runs?.failed ?? 0 },
    };
  }

  private decodeDaily(result: SqlResult | undefined): AnalyticsDailyTurnOutcomePoint[] {
    const points: AnalyticsDailyTurnOutcomePoint[] = [];
    for (const row of parseRows(result?.results, dailyRowSchema, "analytics daily turns row")) {
      const date = utcDateFromDayIndex(row.day_index);
      const outcomes = { turns: row.turns, failedTurns: row.failed_turns };
      const last = points[points.length - 1];
      if (last?.date === date) {
        last.sources[row.source] = outcomes;
      } else {
        points.push({ date, sources: { [row.source]: outcomes } });
      }
    }
    return points;
  }

  private decodeSources(result: SqlResult | undefined): AnalyticsReliabilitySourceEntry[] {
    return parseRows(result?.results, sourceRowSchema, "analytics reliability source row")
      .filter((row) => row.turns > 0)
      .map((row) => ({
        turns: row.turns,
        failedTurns: row.failed_turns,
        failedCost: row.failed_cost,
        previous: { turns: row.previous_turns, failedTurns: row.previous_failed_turns },
        ...decodeSourceRowKey(row),
      }));
  }

  private decodeReasons(result: SqlResult | undefined): AnalyticsFailureReasonEntry[] {
    return parseRows(result?.results, reasonRowSchema, "analytics failure reason row").map(
      (row) => ({
        reason: row.reason,
        failures: row.failures,
        cost: row.cost,
        topSource: row.top_source,
        lastFailedAt: row.last_failed_at,
      })
    );
  }

  private decodeRecent(result: SqlResult | undefined): AnalyticsRecentFailure[] {
    return parseRows(result?.results, recentRowSchema, "analytics recent failure row").map(
      (row) => ({
        messageId: row.message_id,
        failedAt: row.failed_at,
        source: row.source,
        sessionId: row.session_id,
        sessionTitle: row.session_title,
        reason: row.reason,
        cost: row.cost,
      })
    );
  }
}
