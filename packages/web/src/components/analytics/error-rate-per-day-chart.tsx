"use client";

import type { TooltipContentProps } from "recharts";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  ANALYTICS_SPEND_SOURCES,
  type AnalyticsDashboardResponse,
  type AnalyticsSpendSource,
  type AnalyticsTurnOutcomes,
} from "@open-inspect/shared/types/analytics";
import {
  ANALYTICS_SPEND_SOURCE_COLORS,
  ANALYTICS_SPEND_SOURCE_LABELS,
  formatAnalyticsCount,
  formatAnalyticsDate,
  formatAnalyticsErrorRate,
  formatAnalyticsLongDate,
  getDailyErrorRateBySource,
  type DailyErrorRate,
} from "@/lib/analytics";
import { AnalyticsEmptyNote } from "./analytics-panel";
import { SourceSwatch } from "./spend-per-day-chart";

const CHART_HEIGHT_PX = 260;

type DayOutcomes = Partial<Record<AnalyticsSpendSource, AnalyticsTurnOutcomes>>;

function ErrorRateTooltip({
  active,
  payload,
  sources,
  outcomesByDate,
}: TooltipContentProps & {
  sources: AnalyticsSpendSource[];
  outcomesByDate: Map<string, DayOutcomes>;
}) {
  const day = payload?.[0]?.payload as DailyErrorRate | undefined;
  if (!active || !day) return null;
  const outcomes = outcomesByDate.get(day.date) ?? {};
  return (
    <div className="min-w-52 rounded-md border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
      <div className="mb-1.5 text-muted-foreground">{formatAnalyticsLongDate(day.date)}</div>
      <div className="space-y-1">
        {sources
          .filter((source) => outcomes[source])
          .map((source) => (
            <div key={source} className="flex items-center gap-2">
              <SourceSwatch source={source} />
              <span className="text-muted-foreground">{ANALYTICS_SPEND_SOURCE_LABELS[source]}</span>
              <span className="ml-auto tabular-nums text-muted-foreground">
                {formatAnalyticsCount(outcomes[source]?.failedTurns ?? 0)} of{" "}
                {formatAnalyticsCount(outcomes[source]?.turns ?? 0)}
              </span>
              <span className="w-11 text-right font-semibold tabular-nums text-foreground">
                {formatAnalyticsErrorRate(day[source] ?? null)}
              </span>
            </div>
          ))}
      </div>
    </div>
  );
}

export function AnalyticsErrorRatePerDayChart({
  dashboard,
}: {
  dashboard: AnalyticsDashboardResponse;
}) {
  const days = getDailyErrorRateBySource(dashboard);
  const sources = ANALYTICS_SPEND_SOURCES.filter((source) =>
    days.some((day) => day[source] !== undefined)
  );
  if (sources.length === 0) {
    return <AnalyticsEmptyNote>No finished turns in this range.</AnalyticsEmptyNote>;
  }
  const outcomesByDate = new Map(
    dashboard.reliability.daily.map((point) => [point.date, point.sources])
  );

  return (
    <div className="space-y-3">
      <ul aria-label="Sources" className="flex flex-wrap gap-x-4 gap-y-1">
        {sources.map((source) => (
          <li key={source} className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <SourceSwatch source={source} />
            {ANALYTICS_SPEND_SOURCE_LABELS[source]}
          </li>
        ))}
      </ul>
      <div style={{ height: CHART_HEIGHT_PX }} className="w-full">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={days} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid stroke="var(--border-muted)" vertical={false} />
            <XAxis
              dataKey="date"
              tickFormatter={formatAnalyticsDate}
              axisLine={false}
              tickLine={false}
              minTickGap={36}
              interval="preserveStartEnd"
              tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
            />
            <YAxis
              axisLine={false}
              tickLine={false}
              width={44}
              domain={[0, "auto"]}
              tickFormatter={(value: number) => formatAnalyticsErrorRate(value)}
              tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
            />
            <Tooltip
              cursor={{ stroke: "var(--border)" }}
              content={(props) => (
                <ErrorRateTooltip {...props} sources={sources} outcomesByDate={outcomesByDate} />
              )}
            />
            {sources.map((source) => (
              <Line
                key={source}
                dataKey={source}
                name={ANALYTICS_SPEND_SOURCE_LABELS[source]}
                type="linear"
                stroke={ANALYTICS_SPEND_SOURCE_COLORS[source]}
                strokeWidth={2}
                // Days without turns have no rate; bridge them, and dot each real day so a
                // source with a single day still shows.
                connectNulls
                dot={{ r: 2.5, strokeWidth: 0, fill: ANALYTICS_SPEND_SOURCE_COLORS[source] }}
                activeDot={{ r: 3 }}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
