import { spawnSourceSchema, type SpawnSource } from "./sessions";

export const ANALYTICS_DAYS = [7, 14, 30, 90] as const;
export type AnalyticsDays = (typeof ANALYTICS_DAYS)[number];
export const DEFAULT_ANALYTICS_DAYS: AnalyticsDays = 30;

export const ANALYTICS_BREAKDOWN_BY = [
  "user",
  "repo",
  "model",
  "harness",
  "spawnSource",
  "automation",
  "provider",
] as const;
export type AnalyticsBreakdownBy = (typeof ANALYTICS_BREAKDOWN_BY)[number];

export const ANALYTICS_SCOPES = ["human", "agent", "automation", "all"] as const;
export type AnalyticsScope = (typeof ANALYTICS_SCOPES)[number];
export const DEFAULT_ANALYTICS_SCOPE: AnalyticsScope = "human";
export const ANALYTICS_SPAWN_SOURCE_SCOPE: Record<SpawnSource, Exclude<AnalyticsScope, "all">> = {
  user: "human",
  "slack-bot": "human",
  "linear-bot": "human",
  "github-bot": "human",
  agent: "agent",
  automation: "automation",
};
const spawnSources = Object.keys(ANALYTICS_SPAWN_SOURCE_SCOPE).map((source) =>
  spawnSourceSchema.parse(source)
);
export const ANALYTICS_SCOPE_SPAWN_SOURCES: Record<
  Exclude<AnalyticsScope, "all">,
  readonly SpawnSource[]
> = {
  human: spawnSources.filter((source) => ANALYTICS_SPAWN_SOURCE_SCOPE[source] === "human"),
  agent: spawnSources.filter((source) => ANALYTICS_SPAWN_SOURCE_SCOPE[source] === "agent"),
  automation: spawnSources.filter(
    (source) => ANALYTICS_SPAWN_SOURCE_SCOPE[source] === "automation"
  ),
};

export const ANALYTICS_RUN_ORDER_BY = ["cost", "created"] as const;
export type AnalyticsRunOrderBy = (typeof ANALYTICS_RUN_ORDER_BY)[number];

export interface AnalyticsStatusBreakdown {
  created: number;
  active: number;
  completed: number;
  failed: number;
  archived: number;
  cancelled: number;
}

export interface AnalyticsTokenTotals {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function getCacheHitRatio(
  t: Pick<AnalyticsTokenTotals, "cacheReadTokens" | "inputTokens">
): number | null {
  const total = t.cacheReadTokens + t.inputTokens;
  return total === 0 ? null : t.cacheReadTokens / total;
}

export interface AnalyticsSummaryResponse extends AnalyticsTokenTotals {
  totalSessions: number;
  activeUsers: number;
  totalCost: number;
  /** Private-session cost in the same window and scope; only owner/administrator viewers receive it. */
  privateSessionsCostUsd: number | null;
  avgCost: number;
  totalPrs: number;
  cacheHitRatio: number | null;
  statusBreakdown: AnalyticsStatusBreakdown;
}

export interface AnalyticsTimeseriesPoint {
  date: string;
  /**
   * Sessions created that day per user, keyed like the user breakdown: user ID,
   * else SCM login, else __unknown__. Display names live on the breakdown entries.
   */
  groups: Record<string, number>;
}

export interface AnalyticsTimeseriesResponse {
  series: AnalyticsTimeseriesPoint[];
}

export interface AnalyticsBreakdownEntry extends AnalyticsTokenTotals {
  key: string;
  displayName?: string;
  /** Session count billed through a matching provider account; present only for provider breakdowns. */
  subscriptionSessions?: number;
  sessions: number;
  completed: number;
  failed: number;
  cancelled: number;
  cost: number;
  prs: number;
  messageCount: number;
  avgDuration: number;
  lastActive: number;
}

export interface AnalyticsBreakdownResponse {
  entries: AnalyticsBreakdownEntry[];
}

export interface AnalyticsSessionOriginEntry {
  source: SpawnSource;
  /** Canonical user ID, legacy SCM login, or __unknown__; not necessarily a human creator. */
  userKey: string;
  displayName: string;
  sessions: number;
}

/** Sessions in one root_session_id family, attributed to its visible root. */
export interface SessionRun {
  rootSessionId: string;
  title: string | null;
  sessionCount: number;
  /** Deepest descendant's distance from the root; 0 for a run with no children. */
  maxSpawnDepth: number;
  totalCost: number;
  totalPrs: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  createdAt: number;
  updatedAt: number;
  userId: string | null;
  scmLogin: string | null;
  spawnSource: SpawnSource;
  automationId: string | null;
  repoOwner: string | null;
  repoName: string | null;
}

export interface AnalyticsRunsResponse {
  runs: SessionRun[];
}

// ─── Spend by day and source ─────────────────────────────────────────────────

/**
 * What started the work a cost belongs to: the root session's spawn source,
 * with GitHub bot sessions split into pull-request reviews and @mentions.
 * `agent` remains only for sub-sessions whose root is gone.
 */
export const ANALYTICS_SPEND_SOURCES = [
  "user",
  "slack-bot",
  "linear-bot",
  "github-review",
  "github-mention",
  "automation",
  "agent",
] as const;
export type AnalyticsSpendSource = (typeof ANALYTICS_SPEND_SOURCES)[number];

export interface AnalyticsDailySpendPoint {
  date: string;
  /** Cost incurred that day by source; sources without cost are absent. */
  sources: Partial<Record<AnalyticsSpendSource, number>>;
}

interface AnalyticsSpendTotals {
  /** Root sessions that incurred cost in the window. */
  runs: number;
  /** Cost incurred in the window. */
  cost: number;
  /** Cost incurred in the equally long window just before it. */
  previousCost: number;
}

/** A source, or for automations, one automation. */
export type AnalyticsSourceRowKey =
  | { source: Exclude<AnalyticsSpendSource, "automation"> }
  | {
      source: "automation";
      /** Null when the automation no longer exists. */
      automationId: string | null;
      automationName: string | null;
    };

/** One row per source, except automations, which get one row per automation. */
export type AnalyticsSpendSourceEntry = AnalyticsSpendTotals & AnalyticsSourceRowKey;

export interface AnalyticsSpendResponse {
  daily: AnalyticsDailySpendPoint[];
  sources: AnalyticsSpendSourceEntry[];
}

// ─── Reliability ─────────────────────────────────────────────────────────────
//
// A turn is one prompt's run to completion; it fails when it ends with an
// error, including a stop or cancellation. Turns are booked on the UTC day
// they finished and attributed to a source as spend is.

export interface AnalyticsTurnOutcomes {
  turns: number;
  failedTurns: number;
}

export interface AnalyticsDailyTurnOutcomePoint {
  date: string;
  /** Finished turns that day by source; sources without turns are absent. */
  sources: Partial<Record<AnalyticsSpendSource, AnalyticsTurnOutcomes>>;
}

interface AnalyticsReliabilityTotals extends AnalyticsTurnOutcomes {
  /** What the failed turns cost. */
  failedCost: number;
  /** Turns in the equally long window just before this one. */
  previous: AnalyticsTurnOutcomes;
}

/** Keyed like spend sources: one row per source, except automations, one per automation. */
export type AnalyticsReliabilitySourceEntry = AnalyticsReliabilityTotals & AnalyticsSourceRowKey;

/** Failed turns sharing the first line of their error. */
export interface AnalyticsFailureReasonEntry {
  reason: string;
  failures: number;
  cost: number;
  /** The source with the most of these failures. */
  topSource: AnalyticsSpendSource;
  lastFailedAt: number;
}

export interface AnalyticsRecentFailure {
  messageId: string;
  failedAt: number;
  source: AnalyticsSpendSource;
  sessionId: string;
  sessionTitle: string | null;
  reason: string;
  cost: number;
}

/** Automation runs that finished in the window, counting only runs with a session. */
export interface AnalyticsAutomationRunOutcomes {
  runs: number;
  failed: number;
}

export interface AnalyticsReliabilityResponse {
  daily: AnalyticsDailyTurnOutcomePoint[];
  sources: AnalyticsReliabilitySourceEntry[];
  /** The most frequent reasons, most failures first. */
  reasons: AnalyticsFailureReasonEntry[];
  /** The latest failed turns, newest first. */
  recent: AnalyticsRecentFailure[];
  automationRuns: AnalyticsAutomationRunOutcomes;
}

// ─── Pull-request analytics ──────────────────────────────────────────────────
//
// PR-scoped by design (docs/pr-analytics-design.md §2): sessions serve many
// non-PR use-cases, so every metric here is conditioned on "given a PR exists"
// — numerators and denominators both come from session_pull_requests, and
// sessions/users/repos are join dimensions only. Unlike the session analytics,
// no spawn-source filter: automation-produced PRs are output too.

/** Outcome mix of the PRs created in the window (open PRs are still-open, not failures). */
export interface AnalyticsPullRequestFunnel {
  created: number;
  open: number;
  draft: number;
  merged: number;
  closed: number;
}

export interface AnalyticsPullRequestTimeseriesPoint {
  date: string;
  /** PRs created that day (bucketed by provider creation time). */
  created: number;
  /** PRs merged that day (bucketed by merged_at). */
  merged: number;
}

export interface AnalyticsPullRequestRepoEntry {
  /** owner/name of the repository the PR lives in. */
  key: string;
  created: number;
  merged: number;
  closed: number;
  /** Mean open→merge duration over this repo's cohort PRs; null when none merged. */
  avgTimeToMergeMs: number | null;
}

export interface AnalyticsPullRequestSourceEntry {
  /** The producing session's spawn_source. */
  source: SpawnSource;
  created: number;
  merged: number;
}

export interface AnalyticsPullRequestDimensionEntry {
  key: string;
  displayName?: string;
  created: number;
  merged: number;
  sessionCost: number;
}

export interface AnalyticsPullRequestsResponse {
  funnel: AnalyticsPullRequestFunnel;
  /**
   * Σ total_cost of sessions that produced ≥1 cohort PR — the cost basis for
   * cost-per-merged-PR. Never platform-wide cost: non-PR sessions are out of
   * scope by the PR-analytics scoping rule.
   */
  prSessionCost: number;
  /** PRs whose merged_at falls in the window (regardless of creation cohort). */
  mergedInWindow: number;
  /** Mean open→merge duration of those merges; null when none. */
  avgTimeToMergeMs: number | null;
  /** Open PRs as of now (not windowed) — work-in-progress inventory. */
  openInventory: {
    total: number;
    avgAgeMs: number | null;
  };
  timeseries: AnalyticsPullRequestTimeseriesPoint[];
  repos: AnalyticsPullRequestRepoEntry[];
  sources: AnalyticsPullRequestSourceEntry[];
  models: AnalyticsPullRequestDimensionEntry[];
  harnesses: AnalyticsPullRequestDimensionEntry[];
}

/** One coherently-windowed analytics dashboard snapshot. */
export interface AnalyticsDashboardResponse {
  /** Request time used to anchor the window and open-PR age calculations. */
  generatedAt: number;
  /**
   * Half-open interval [startAt, endAt). Session and pull-request metrics use it exactly;
   * per-day usage (`spend`, `reliability`) covers every whole UTC day it touches.
   */
  window: {
    days: AnalyticsDays;
    scope: AnalyticsScope;
    startAt: number;
    endAt: number;
  };
  summary: AnalyticsSummaryResponse;
  timeseries: AnalyticsTimeseriesResponse;
  sessionOrigins: AnalyticsSessionOriginEntry[];
  breakdowns: {
    repository: AnalyticsBreakdownResponse;
    user: AnalyticsBreakdownResponse;
    model: AnalyticsBreakdownResponse;
    harness: AnalyticsBreakdownResponse;
    provider: AnalyticsBreakdownResponse;
    automation: AnalyticsBreakdownResponse;
  };
  pullRequests: AnalyticsPullRequestsResponse;
  runs: SessionRun[];
  spend: AnalyticsSpendResponse;
  reliability: AnalyticsReliabilityResponse;
}

// ─── Derived figures ─────────────────────────────────────────────────────────
//
// What the Cost and Reliability tabs compute from a dashboard, shared so the web
// app and the MCP tools report the same numbers.

const DAY_MS = 86_400_000;

/**
 * Every UTC day the window touches, oldest first. The API omits days without
 * activity, so series built on these dates plot quiet days as zero.
 */
export function getAnalyticsWindowDates(
  window: Pick<AnalyticsDashboardResponse["window"], "startAt" | "endAt">
): string[] {
  const dates: string[] = [];
  const lastDay = Math.floor((window.endAt - 1) / DAY_MS);
  for (let day = Math.floor(window.startAt / DAY_MS); day <= lastDay; day++) {
    dates.push(new Date(day * DAY_MS).toISOString().slice(0, 10));
  }
  return dates;
}

/** Spend booked on one day, across every source. */
export function getDailySpendTotal(point: AnalyticsDailySpendPoint): number {
  return Object.values(point.sources).reduce((sum, cost) => sum + (cost ?? 0), 0);
}

export const RUN_RATE_DAYS = 7;
export const RUN_RATE_PERIOD_DAYS = 30;

/**
 * Monthly spend projected from the last RUN_RATE_DAYS complete UTC days of the window; the day
 * the window ends in is still accruing, so it is left out.
 */
export function getMonthlySpendRunRate(dashboard: {
  window: Pick<AnalyticsDashboardResponse["window"], "startAt" | "endAt">;
  spend: Pick<AnalyticsSpendResponse, "daily">;
}): number {
  const today = new Date(dashboard.window.endAt).toISOString().slice(0, 10);
  const byDate = new Map(
    dashboard.spend.daily.map((point) => [point.date, getDailySpendTotal(point)])
  );
  const completeDays = getAnalyticsWindowDates(dashboard.window)
    .filter((date) => date < today)
    .slice(-RUN_RATE_DAYS);
  const spend = completeDays.reduce((sum, date) => sum + (byDate.get(date) ?? 0), 0);
  return completeDays.length > 0 ? (spend / completeDays.length) * RUN_RATE_PERIOD_DAYS : 0;
}

/** Change in spend against the previous window, as a fraction; null without previous spend. */
export function getSpendChange(
  entry: Pick<AnalyticsSpendSourceEntry, "cost" | "previousCost">
): number | null {
  return entry.previousCost > 0 ? (entry.cost - entry.previousCost) / entry.previousCost : null;
}

/** Failed turns over turns; null when there were no turns to fail. */
export function getTurnErrorRate(outcomes: AnalyticsTurnOutcomes): number | null {
  return outcomes.turns > 0 ? outcomes.failedTurns / outcomes.turns : null;
}

/** Spend booked on the window's days, the same basis as the per-day turn rows. */
export function getWindowSpend(dashboard: {
  spend: Pick<AnalyticsSpendResponse, "daily">;
}): number {
  return dashboard.spend.daily.reduce((sum, point) => sum + getDailySpendTotal(point), 0);
}

/** Share of sessions billed through a subscription; null without sessions. */
export function getSubscriptionShare(
  providerEntries: readonly Pick<AnalyticsBreakdownEntry, "sessions" | "subscriptionSessions">[]
): number | null {
  const sessions = providerEntries.reduce((sum, entry) => sum + entry.sessions, 0);
  const subscribed = providerEntries.reduce(
    (sum, entry) => sum + (entry.subscriptionSessions ?? 0),
    0
  );
  return sessions > 0 ? subscribed / sessions : null;
}

export function getSourceRowKey(entry: { source: string; automationId?: string | null }): string {
  return entry.source === "automation"
    ? `automation:${entry.automationId ?? "deleted"}`
    : entry.source;
}

export type AnalyticsFailedTurnTotals = AnalyticsTurnOutcomes & { failedCost: number };

export function getReliabilityTotals(dashboard: {
  reliability: { sources: readonly AnalyticsFailedTurnTotals[] };
}): AnalyticsFailedTurnTotals {
  return dashboard.reliability.sources.reduce(
    (totals, entry) => ({
      turns: totals.turns + entry.turns,
      failedTurns: totals.failedTurns + entry.failedTurns,
      failedCost: totals.failedCost + entry.failedCost,
    }),
    { turns: 0, failedTurns: 0, failedCost: 0 }
  );
}

/** Percentage points the error rate moved since the previous window; null without turns in both. */
export function getErrorRateChange(
  entry: AnalyticsTurnOutcomes & { previous: AnalyticsTurnOutcomes }
): number | null {
  const current = getTurnErrorRate(entry);
  const previous = getTurnErrorRate(entry.previous);
  return current === null || previous === null ? null : current - previous;
}

export function getAutomationRunFailureRate(
  outcomes: AnalyticsAutomationRunOutcomes
): number | null {
  return outcomes.runs > 0 ? outcomes.failed / outcomes.runs : null;
}
