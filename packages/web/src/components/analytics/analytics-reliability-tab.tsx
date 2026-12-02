"use client";

import Link from "next/link";
import type {
  AnalyticsDashboardResponse,
  AnalyticsRecentFailure,
  AnalyticsReliabilitySourceEntry,
} from "@open-inspect/shared/types/analytics";
import {
  ANALYTICS_SPEND_SOURCE_LABELS,
  formatAnalyticsCost,
  formatAnalyticsCount,
  formatAnalyticsErrorRate,
  getSourceRowKey,
  getSpendSourceLabel,
  getTurnErrorRate,
} from "@/lib/analytics";
import { formatRelativeTime } from "@/lib/time";
import { getReliabilityKpis } from "./analytics-kpi-items";
import { AnalyticsKpiStrip } from "./analytics-kpis";
import { AnalyticsPanel } from "./analytics-panel";
import { AnalyticsRankedBars } from "./analytics-ranked-bars";
import { AnalyticsTable, type AnalyticsTableColumn } from "./analytics-table";
import { AnalyticsErrorRatePerDayChart } from "./error-rate-per-day-chart";
import { SourceSwatch } from "./spend-per-day-chart";

function formatTimeAgo(timestamp: number): string {
  const relative = formatRelativeTime(timestamp);
  return relative === "now" ? "just now" : `${relative} ago`;
}

/** Percentage points the error rate moved since the previous window; null without turns in both. */
function getErrorRateChange(entry: AnalyticsReliabilitySourceEntry): number | null {
  const current = getTurnErrorRate(entry);
  const previous = getTurnErrorRate(entry.previous);
  return current === null || previous === null ? null : current - previous;
}

function formatErrorRateChange(change: number | null): string {
  if (change === null) return "—";
  const points = Math.round(change * 1000) / 10;
  if (points === 0) return "0 pts";
  return `${points > 0 ? "+" : ""}${points.toFixed(1)} pts`;
}

function ReliabilitySourceTable({ dashboard }: { dashboard: AnalyticsDashboardResponse }) {
  const columns: AnalyticsTableColumn<AnalyticsReliabilitySourceEntry>[] = [
    {
      id: "source",
      header: "Source",
      sortValue: getSpendSourceLabel,
      cell: (entry) => (
        <span className="flex items-center gap-2 font-medium">
          <SourceSwatch source={entry.source} />
          {getSpendSourceLabel(entry)}
        </span>
      ),
    },
    {
      id: "turns",
      header: "Turns",
      align: "right",
      sortValue: (entry) => entry.turns,
      cell: (entry) => formatAnalyticsCount(entry.turns),
    },
    {
      id: "failedTurns",
      header: "Failed",
      align: "right",
      sortValue: (entry) => entry.failedTurns,
      cell: (entry) => formatAnalyticsCount(entry.failedTurns),
    },
    {
      id: "errorRate",
      header: "Error rate",
      align: "right",
      sortValue: getTurnErrorRate,
      barValue: (entry) => getTurnErrorRate(entry) ?? 0,
      cell: (entry) => formatAnalyticsErrorRate(getTurnErrorRate(entry)),
    },
    {
      id: "failedCost",
      header: "Spend lost",
      align: "right",
      hideBelow: "md",
      sortValue: (entry) => entry.failedCost,
      cell: (entry) => formatAnalyticsCost(entry.failedCost),
    },
    {
      id: "change",
      header: "vs previous",
      align: "right",
      hideBelow: "lg",
      sortValue: getErrorRateChange,
      cell: (entry) => formatErrorRateChange(getErrorRateChange(entry)),
    },
  ];
  return (
    <AnalyticsTable
      label="Turn errors by source"
      rows={dashboard.reliability.sources}
      columns={columns}
      rowKey={getSourceRowKey}
      initialSort={{ columnId: "errorRate", direction: "desc" }}
      emptyMessage="No finished turns in this range."
    />
  );
}

function RecentFailuresTable({ dashboard }: { dashboard: AnalyticsDashboardResponse }) {
  const columns: AnalyticsTableColumn<AnalyticsRecentFailure>[] = [
    {
      id: "failedAt",
      header: "When",
      sortValue: (failure) => failure.failedAt,
      cell: (failure) => (
        <span className="whitespace-nowrap text-muted-foreground">
          {formatTimeAgo(failure.failedAt)}
        </span>
      ),
    },
    {
      id: "session",
      header: "Session",
      cell: (failure) => (
        <span className="block min-w-40 max-w-[20rem]">
          <Link
            href={`/session/${failure.sessionId}`}
            className="block truncate font-medium hover:text-accent hover:underline"
          >
            {failure.sessionTitle ?? "Untitled session"}
          </Link>
          <span className="block truncate text-xs text-muted-foreground">
            {ANALYTICS_SPEND_SOURCE_LABELS[failure.source]}
          </span>
        </span>
      ),
    },
    {
      id: "reason",
      header: "Reason",
      cell: (failure) => (
        <span className="block max-w-[28rem] truncate" title={failure.reason}>
          {failure.reason}
        </span>
      ),
    },
    {
      id: "cost",
      header: "Cost",
      align: "right",
      sortValue: (failure) => failure.cost,
      cell: (failure) => formatAnalyticsCost(failure.cost),
    },
  ];
  return (
    <AnalyticsTable
      label="Recent failed turns"
      rows={dashboard.reliability.recent}
      columns={columns}
      rowKey={(failure) => `${failure.sessionId}:${failure.messageId}`}
      initialSort={{ columnId: "failedAt", direction: "desc" }}
      emptyMessage="No failed turns in this range."
    />
  );
}

/** How often work fails, where, why, and what the failures cost. */
export function AnalyticsReliabilityTab({ dashboard }: { dashboard: AnalyticsDashboardResponse }) {
  const reasons = dashboard.reliability.reasons.map((entry) => ({
    key: entry.reason,
    label: entry.reason,
    value: entry.failures,
    display: formatAnalyticsCount(entry.failures),
    secondary: formatAnalyticsCost(entry.cost),
    caption: `Mostly ${ANALYTICS_SPEND_SOURCE_LABELS[entry.topSource]} · last seen ${formatTimeAgo(entry.lastFailedAt)}`,
  }));

  return (
    <div className="space-y-4">
      <AnalyticsKpiStrip items={getReliabilityKpis(dashboard)} />
      <AnalyticsPanel
        title="Error rate per day"
        description="Failed turns ÷ finished turns, by the source that started the work. A turn counts on the day it finished; stopped and cancelled turns count as failed."
      >
        <AnalyticsErrorRatePerDayChart dashboard={dashboard} />
      </AnalyticsPanel>
      <div className="grid gap-4 xl:grid-cols-2">
        <AnalyticsPanel
          title="Top failure reasons"
          description="Failed turns grouped by the first line of their error, with what they cost"
        >
          <AnalyticsRankedBars
            label="Failure reasons"
            rows={reasons}
            emptyMessage="No failed turns in this range."
          />
        </AnalyticsPanel>
        <AnalyticsPanel
          title="By source"
          description="Sub-sessions count toward the source of the session that spawned them; previous is the equally long period before."
          bodyClassName="pt-2"
        >
          <ReliabilitySourceTable dashboard={dashboard} />
        </AnalyticsPanel>
      </div>
      <AnalyticsPanel title="Recent failures" bodyClassName="pt-2">
        <RecentFailuresTable dashboard={dashboard} />
      </AnalyticsPanel>
    </div>
  );
}
