/**
 * What the analytics tools report: the Cost and Reliability tabs of the web dashboard, projected
 * from the same `/analytics/dashboard` response onto the figures each tab shows.
 *
 * The figures are derived with the helpers the web app uses, so a tool and the tab it mirrors
 * agree. Amounts are US dollars and rates are fractions, both rounded only to drop float noise.
 */

import {
  getAnalyticsWindowDates,
  getAutomationRunFailureRate,
  getCacheHitRatio,
  getDailySpendTotal,
  getErrorRateChange,
  getMonthlySpendRunRate,
  getReliabilityTotals,
  getSourceRowKey,
  getSpendChange,
  getSubscriptionShare,
  getTurnErrorRate,
  getWindowSpend,
  RUN_RATE_DAYS,
  RUN_RATE_PERIOD_DAYS,
  type AnalyticsDashboardResponse,
} from "@open-inspect/shared/types/analytics";
import { z } from "zod";

/**
 * The dashboard fields these tools read. Strings stand in for the shared enums (sources, scope)
 * and unknown keys are stripped, since this server may be built from a checkout a version behind
 * the deployment it talks to; every field read still has to be there.
 */
const sourceRowKey = {
  source: z.string(),
  automationId: z.string().nullable().optional(),
  automationName: z.string().nullable().optional(),
};
const turnOutcomes = z.object({ turns: z.number(), failedTurns: z.number() });

export const dashboardSchema = z.object({
  window: z.object({
    days: z.number(),
    scope: z.string(),
    startAt: z.number(),
    endAt: z.number(),
  }),
  summary: z.object({
    totalSessions: z.number(),
    totalCost: z.number(),
    avgCost: z.number(),
    privateSessionsCostUsd: z.number().nullable(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
  }),
  breakdowns: z.object({
    provider: z.object({
      entries: z.array(
        z.object({ sessions: z.number(), subscriptionSessions: z.number().optional() })
      ),
    }),
  }),
  spend: z.object({
    daily: z.array(z.object({ date: z.string(), sources: z.record(z.string(), z.number()) })),
    sources: z.array(
      z.object({
        ...sourceRowKey,
        runs: z.number(),
        cost: z.number(),
        previousCost: z.number(),
      })
    ),
  }),
  reliability: z.object({
    daily: z.array(z.object({ date: z.string(), sources: z.record(z.string(), turnOutcomes) })),
    sources: z.array(
      turnOutcomes.extend({ ...sourceRowKey, failedCost: z.number(), previous: turnOutcomes })
    ),
    reasons: z.array(
      z.object({
        reason: z.string(),
        failures: z.number(),
        cost: z.number(),
        topSource: z.string(),
        lastFailedAt: z.number(),
      })
    ),
    recent: z.array(
      z.object({
        failedAt: z.number(),
        source: z.string(),
        sessionId: z.string(),
        sessionTitle: z.string().nullable(),
        reason: z.string(),
        cost: z.number(),
      })
    ),
    automationRuns: z.object({ runs: z.number(), failed: z.number() }),
  }),
});

type Dashboard = z.output<typeof dashboardSchema>;

/** Fails typecheck when a change to the dashboard's contract would stop these tools parsing it. */
type DashboardContractHolds =
  AnalyticsDashboardResponse extends z.input<typeof dashboardSchema> ? true : never;
true satisfies DashboardContractHolds;
type SourceRow = Dashboard["spend"]["sources"][number];

/**
 * Four decimal places drop float noise: dollars keep a hundredth of a cent, and a rate still reads
 * to a hundredth of a percent.
 */
function dollars(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function fraction(value: number | null): number | null {
  return value === null ? null : dollars(value);
}

function reportWindow(dashboard: Dashboard) {
  const { days, scope, startAt, endAt } = dashboard.window;
  return {
    days,
    scope,
    startAt: new Date(startAt).toISOString(),
    endAt: new Date(endAt).toISOString(),
  };
}

/** A row's source, and for an automation which one; a deleted automation's id and name are null. */
function rowSource(row: Pick<SourceRow, "source" | "automationId" | "automationName">) {
  return row.source === "automation"
    ? {
        source: row.source,
        automationId: row.automationId ?? null,
        automationName: row.automationName ?? null,
      }
    : { source: row.source };
}

function roundedSources(sources: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(sources).map(([source, cost]) => [source, dollars(cost)])
  );
}

/** The Cost tab: headline totals, spend per day by source, and the by-source table. */
export function costReport(dashboard: Dashboard) {
  const { summary, spend } = dashboard;
  const spendByDate = new Map(spend.daily.map((point) => [point.date, point]));
  const errorRates = new Map(
    dashboard.reliability.sources.map((row) => [getSourceRowKey(row), getTurnErrorRate(row)])
  );
  // The rows the tab lists, largest spend first.
  const rows = spend.sources.filter((row) => row.cost > 0).sort((a, b) => b.cost - a.cost);
  const sourcesSpend = rows.reduce((sum, row) => sum + row.cost, 0);

  return {
    window: reportWindow(dashboard),
    totals: {
      spend: dollars(summary.totalCost),
      sessions: summary.totalSessions,
      spendPerSession: dollars(summary.avgCost),
      runRatePerMonth: dollars(getMonthlySpendRunRate(dashboard)),
      runRateBasis: `${RUN_RATE_DAYS}-day average of complete UTC days × ${RUN_RATE_PERIOD_DAYS}`,
      cacheHitRatio: fraction(getCacheHitRatio(summary)),
      subscriptionSessionShare: fraction(
        getSubscriptionShare(dashboard.breakdowns.provider.entries)
      ),
      inputTokens: summary.inputTokens,
      outputTokens: summary.outputTokens,
      // Only owners and administrators receive private-session cost; it is not in `spend`.
      ...(summary.privateSessionsCostUsd === null
        ? {}
        : { privateSessionsSpend: dollars(summary.privateSessionsCostUsd) }),
    },
    daily: getAnalyticsWindowDates(dashboard.window).map((date) => {
      const point = spendByDate.get(date);
      return {
        date,
        spend: dollars(point ? getDailySpendTotal(point) : 0),
        bySource: roundedSources(point?.sources ?? {}),
      };
    }),
    bySource: rows.map((row) => ({
      ...rowSource(row),
      runs: row.runs,
      spend: dollars(row.cost),
      share: fraction(row.cost / sourcesSpend),
      spendPerRun: dollars(row.runs > 0 ? row.cost / row.runs : 0),
      previousSpend: dollars(row.previousCost),
      changeVsPrevious: fraction(getSpendChange(row)),
      turnErrorRate: fraction(errorRates.get(getSourceRowKey(row)) ?? null),
    })),
  };
}

/** The Reliability tab: KPIs, error rate per day by source, reasons, by source, recent failures. */
export function reliabilityReport(dashboard: Dashboard) {
  const { reliability } = dashboard;
  const totals = getReliabilityTotals(dashboard);
  const windowSpend = getWindowSpend(dashboard);
  const turnsByDate = new Map(reliability.daily.map((point) => [point.date, point.sources]));

  return {
    window: reportWindow(dashboard),
    totals: {
      turns: totals.turns,
      failedTurns: totals.failedTurns,
      turnErrorRate: fraction(getTurnErrorRate(totals)),
      failedTurnSpend: dollars(totals.failedCost),
      failedTurnSpendShare: fraction(windowSpend > 0 ? totals.failedCost / windowSpend : null),
      automationRuns: reliability.automationRuns.runs,
      failedAutomationRuns: reliability.automationRuns.failed,
      automationRunFailureRate: fraction(getAutomationRunFailureRate(reliability.automationRuns)),
    },
    daily: getAnalyticsWindowDates(dashboard.window).map((date) => {
      const sources = Object.entries(turnsByDate.get(date) ?? {});
      const day = sources.reduce(
        (sum, [, outcomes]) => ({
          turns: sum.turns + outcomes.turns,
          failedTurns: sum.failedTurns + outcomes.failedTurns,
        }),
        { turns: 0, failedTurns: 0 }
      );
      return {
        date,
        ...day,
        turnErrorRate: fraction(getTurnErrorRate(day)),
        bySource: Object.fromEntries(
          sources.map(([source, outcomes]) => [
            source,
            { ...outcomes, turnErrorRate: fraction(getTurnErrorRate(outcomes)) },
          ])
        ),
      };
    }),
    topFailureReasons: reliability.reasons.map((entry) => ({
      reason: entry.reason,
      failures: entry.failures,
      spend: dollars(entry.cost),
      topSource: entry.topSource,
      lastFailedAt: new Date(entry.lastFailedAt).toISOString(),
    })),
    // Highest error rate first, as the tab sorts it; a row with no turns this window sorts last.
    bySource: [...reliability.sources]
      .sort(
        (a, b) => (getTurnErrorRate(b) ?? -1) - (getTurnErrorRate(a) ?? -1) || b.turns - a.turns
      )
      .map((row) => ({
        ...rowSource(row),
        turns: row.turns,
        failedTurns: row.failedTurns,
        turnErrorRate: fraction(getTurnErrorRate(row)),
        failedTurnSpend: dollars(row.failedCost),
        previousTurnErrorRate: fraction(getTurnErrorRate(row.previous)),
        // Percentage points as a fraction: 0.02 is two points worse than the previous window.
        errorRateChange: fraction(getErrorRateChange(row)),
      })),
    recentFailures: reliability.recent.map((failure) => ({
      failedAt: new Date(failure.failedAt).toISOString(),
      source: failure.source,
      sessionId: failure.sessionId,
      sessionTitle: failure.sessionTitle,
      reason: failure.reason,
      spend: dollars(failure.cost),
    })),
  };
}
