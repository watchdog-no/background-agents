import { expect, it } from "vitest";
import {
  ANALYTICS_SCOPE_SPAWN_SOURCES,
  ANALYTICS_SPAWN_SOURCE_SCOPE,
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
} from "./analytics";

it("derives the existing human population from the exhaustive spawn-source mapping", () => {
  expect(ANALYTICS_SPAWN_SOURCE_SCOPE).toEqual({
    user: "human",
    "slack-bot": "human",
    "linear-bot": "human",
    "github-bot": "human",
    agent: "agent",
    automation: "automation",
  });
  expect(ANALYTICS_SCOPE_SPAWN_SOURCES.human).toEqual([
    "user",
    "slack-bot",
    "linear-bot",
    "github-bot",
  ]);
  expect(ANALYTICS_SCOPE_SPAWN_SOURCES.agent).toEqual(["agent"]);
  expect(ANALYTICS_SCOPE_SPAWN_SOURCES.automation).toEqual(["automation"]);
});

it("computes cache hits against cache reads plus uncached inputs, or null for no input", () => {
  expect(getCacheHitRatio({ cacheReadTokens: 3, inputTokens: 1 })).toBe(0.75);
  expect(getCacheHitRatio({ cacheReadTokens: 0, inputTokens: 5 })).toBe(0);
  expect(getCacheHitRatio({ cacheReadTokens: 0, inputTokens: 0 })).toBeNull();
});

const DAY_MS = 86_400_000;
const DEC_1 = Date.UTC(2026, 11, 1);

it("lists every UTC day a window touches, including partial first and last days", () => {
  expect(
    getAnalyticsWindowDates({ startAt: DEC_1 + DAY_MS / 2, endAt: DEC_1 + 2 * DAY_MS + 1 })
  ).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
  expect(getAnalyticsWindowDates({ startAt: DEC_1, endAt: DEC_1 + DAY_MS })).toEqual([
    "2026-12-01",
  ]);
});

it("totals a day's and a window's spend across sources", () => {
  const daily = [
    { date: "2026-12-01", sources: { user: 1.5, automation: 2 } },
    { date: "2026-12-02", sources: {} },
  ];
  expect(getDailySpendTotal(daily[0])).toBe(3.5);
  expect(getDailySpendTotal(daily[1])).toBe(0);
  expect(getWindowSpend({ spend: { daily } })).toBe(3.5);
});

it("projects monthly spend from the complete days before the window's last day", () => {
  const startAt = DEC_1;
  const endAt = DEC_1 + 9 * DAY_MS + DAY_MS / 2;
  const daily = getAnalyticsWindowDates({ startAt, endAt }).map((date, index) => ({
    date,
    sources: { user: index + 1 },
  }));
  // Days 1-9 are complete; the run rate averages the last RUN_RATE_DAYS of them (3..9).
  const lastComplete = daily.slice(-1 - RUN_RATE_DAYS, -1);
  const average = lastComplete.reduce((sum, p) => sum + p.sources.user, 0) / RUN_RATE_DAYS;
  expect(getMonthlySpendRunRate({ window: { startAt, endAt }, spend: { daily } })).toBeCloseTo(
    average * RUN_RATE_PERIOD_DAYS
  );
  expect(
    getMonthlySpendRunRate({ window: { startAt, endAt: startAt + 1 }, spend: { daily } })
  ).toBe(0);
});

it("measures spend change against previous spend, or null without it", () => {
  expect(getSpendChange({ cost: 15, previousCost: 10 })).toBe(0.5);
  expect(getSpendChange({ cost: 15, previousCost: 0 })).toBeNull();
});

it("computes error and failure rates, or null with nothing to fail", () => {
  expect(getTurnErrorRate({ turns: 4, failedTurns: 1 })).toBe(0.25);
  expect(getTurnErrorRate({ turns: 0, failedTurns: 0 })).toBeNull();
  expect(getAutomationRunFailureRate({ runs: 5, failed: 2 })).toBe(0.4);
  expect(getAutomationRunFailureRate({ runs: 0, failed: 0 })).toBeNull();
});

it("moves the error rate by percentage points, or null without turns in both windows", () => {
  expect(
    getErrorRateChange({ turns: 4, failedTurns: 2, previous: { turns: 4, failedTurns: 1 } })
  ).toBe(0.25);
  expect(
    getErrorRateChange({ turns: 4, failedTurns: 2, previous: { turns: 0, failedTurns: 0 } })
  ).toBeNull();
});

it("computes the subscription-billed share of sessions", () => {
  expect(
    getSubscriptionShare([
      { sessions: 4, subscriptionSessions: 1 },
      { sessions: 4, subscriptionSessions: undefined },
    ])
  ).toBe(1 / 8);
  expect(getSubscriptionShare([])).toBeNull();
});

it("keys automation rows by automation, including deleted ones", () => {
  expect(getSourceRowKey({ source: "user" })).toBe("user");
  expect(getSourceRowKey({ source: "automation", automationId: "a1" })).toBe("automation:a1");
  expect(getSourceRowKey({ source: "automation", automationId: null })).toBe("automation:deleted");
});

it("totals failed turns and their cost across sources", () => {
  expect(
    getReliabilityTotals({
      reliability: {
        sources: [
          { turns: 3, failedTurns: 1, failedCost: 0.5 },
          { turns: 2, failedTurns: 2, failedCost: 1 },
        ],
      },
    })
  ).toEqual({ turns: 5, failedTurns: 3, failedCost: 1.5 });
});
