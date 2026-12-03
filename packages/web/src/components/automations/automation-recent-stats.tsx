"use client";

import Link from "next/link";
import type { TooltipContentProps } from "recharts";
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis } from "recharts";
import {
  AUTOMATION_STATS_DAYS,
  type AutomationStatsDay,
  type AutomationStatsResponse,
} from "@open-inspect/shared/types/automations";
import {
  buildAnalyticsSearch,
  formatAnalyticsCost,
  formatAnalyticsCount,
  formatAnalyticsDate,
  formatAnalyticsErrorRate,
  formatAnalyticsLongDate,
  getCostPerMergedPullRequest,
} from "@/lib/analytics";
import {
  getAutomationFailedRunRate,
  getAutomationStatsDays,
  getAutomationStatsSpend,
} from "@/lib/automation-stats";

const CHART_HEIGHT_PX = 140;

/** Spend by run outcome: the analytics palette's green for completed, orange for failed. */
const OUTCOMES = [
  { key: "completedCost", label: "Spend on completed runs", color: "var(--chart-3)" },
  { key: "failedCost", label: "Spend on failed runs", color: "var(--chart-2)" },
] as const satisfies ReadonlyArray<{
  key: keyof Omit<AutomationStatsDay, "date">;
  label: string;
  color: string;
}>;

/**
 * The Cost tab lists each automation as its own row. Analytics has no per-automation filter,
 * so this opens the closest view: automation spend over the same number of days.
 */
const AUTOMATION_ANALYTICS_HREF = `/analytics?${buildAnalyticsSearch(new URLSearchParams(), {
  tab: "cost",
  scope: "automation",
  days: AUTOMATION_STATS_DAYS,
})}`;

function Swatch({ color }: { color: string }) {
  return (
    <span
      aria-hidden="true"
      className="size-2.5 shrink-0 rounded-sm"
      style={{ background: color }}
    />
  );
}

function OutcomeTooltip({ active, payload }: TooltipContentProps) {
  const day = payload?.[0]?.payload as AutomationStatsDay | undefined;
  if (!active || !day) return null;
  return (
    <div className="min-w-44 rounded-md border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
      <div className="mb-1.5 flex justify-between gap-3 text-muted-foreground">
        <span>{formatAnalyticsLongDate(day.date)}</span>
        <span className="font-semibold tabular-nums text-foreground">
          {formatAnalyticsCost(day.completedCost + day.failedCost)}
        </span>
      </div>
      <div className="space-y-1">
        {OUTCOMES.map((outcome) => (
          <div key={outcome.key} className="flex items-center gap-2">
            <Swatch color={outcome.color} />
            <span className="text-muted-foreground">{outcome.label}</span>
            <span className="ml-auto font-semibold tabular-nums text-foreground">
              {formatAnalyticsCost(day[outcome.key])}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function SpendByOutcomeChart({ stats }: { stats: AutomationStatsResponse }) {
  if (stats.daily.length === 0) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        No spend in the last {AUTOMATION_STATS_DAYS} days.
      </p>
    );
  }
  return (
    <div className="space-y-3">
      <ul aria-label="Spend by run outcome" className="flex flex-wrap gap-x-4 gap-y-1">
        {OUTCOMES.map((outcome) => (
          <li key={outcome.key} className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Swatch color={outcome.color} />
            {outcome.label}
          </li>
        ))}
      </ul>
      <div style={{ height: CHART_HEIGHT_PX }} className="w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={getAutomationStatsDays(stats)}
            margin={{ top: 4, right: 0, left: 0, bottom: 0 }}
          >
            <XAxis
              dataKey="date"
              tickFormatter={formatAnalyticsDate}
              axisLine={{ stroke: "var(--border-muted)" }}
              tickLine={false}
              minTickGap={48}
              interval="preserveStartEnd"
              tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
            />
            <Tooltip cursor={{ fill: "var(--muted)" }} content={OutcomeTooltip} />
            {OUTCOMES.map((outcome) => (
              <Bar
                key={outcome.key}
                dataKey={outcome.key}
                name={outcome.label}
                stackId="spend"
                fill={outcome.color}
                isAnimationActive={false}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function Kpi({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-xl font-semibold tracking-tight text-foreground tabular-nums">
        {value}
      </dd>
      {detail ? <dd className="truncate text-xs text-muted-foreground">{detail}</dd> : null}
    </div>
  );
}

function RecentStatsSkeleton() {
  return (
    <div
      role="status"
      aria-label={`Loading the last ${AUTOMATION_STATS_DAYS} days`}
      className="animate-pulse motion-reduce:animate-none space-y-4"
    >
      <div className="grid grid-cols-3 gap-4 sm:grid-cols-6">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="space-y-1.5">
            <div className="h-3 w-12 rounded bg-muted" />
            <div className="h-6 w-16 rounded bg-muted" />
          </div>
        ))}
      </div>
      <div className="rounded bg-muted" style={{ height: CHART_HEIGHT_PX }} />
    </div>
  );
}

/**
 * The automation's last {@link AUTOMATION_STATS_DAYS} days: run outcomes, spend and what it
 * cost per run and per merged pull request.
 */
export function AutomationRecentStats({
  stats,
  loading,
  showAnalyticsLink,
}: {
  stats: AutomationStatsResponse | null;
  loading: boolean;
  showAnalyticsLink: boolean;
}) {
  if (!stats && !loading) return null;
  const spend = stats ? getAutomationStatsSpend(stats) : 0;

  return (
    <section
      aria-labelledby="automation-recent-stats"
      className="border border-border-muted rounded-md bg-background p-4 mb-8"
    >
      <div className="mb-4 flex items-baseline justify-between gap-4">
        <h2 id="automation-recent-stats" className="text-lg font-medium text-foreground">
          Last {AUTOMATION_STATS_DAYS} days
        </h2>
        {showAnalyticsLink && (
          <Link href={AUTOMATION_ANALYTICS_HREF} className="text-sm text-accent hover:underline">
            Open in Analytics
          </Link>
        )}
      </div>
      {stats ? (
        <div className="space-y-5">
          <dl className="grid grid-cols-3 gap-4 sm:grid-cols-6">
            <Kpi label="Runs" value={formatAnalyticsCount(stats.runs)} />
            <Kpi
              label="Failed"
              value={formatAnalyticsErrorRate(getAutomationFailedRunRate(stats))}
              detail={`${formatAnalyticsCount(stats.failedRuns)} ${stats.failedRuns === 1 ? "run" : "runs"}`}
            />
            <Kpi label="Skipped" value={formatAnalyticsCount(stats.skippedRuns)} />
            <Kpi label="Spend" value={formatAnalyticsCost(spend)} />
            <Kpi
              label="Per run"
              value={formatAnalyticsCost(stats.runs > 0 ? spend / stats.runs : null)}
            />
            <Kpi
              label="Per merged PR"
              value={formatAnalyticsCost(
                getCostPerMergedPullRequest(spend, stats.mergedPullRequests)
              )}
              detail={`${formatAnalyticsCount(stats.mergedPullRequests)} merged`}
            />
          </dl>
          <SpendByOutcomeChart stats={stats} />
        </div>
      ) : (
        <RecentStatsSkeleton />
      )}
    </section>
  );
}
