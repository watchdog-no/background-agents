import { describe, expect, it } from "vitest";
import type { AutomationStatsResponse } from "@open-inspect/shared/types/automations";
import {
  getAutomationFailedRunRate,
  getAutomationStatsDays,
  getAutomationStatsSpend,
} from "./automation-stats";

const DAY_MS = 86_400_000;
const START_AT = Date.UTC(2026, 10, 1, 12);

function stats(overrides: Partial<AutomationStatsResponse> = {}): AutomationStatsResponse {
  return {
    // The dates come from startAt and endAt: two days from noon touch three UTC days.
    window: { startAt: START_AT, endAt: START_AT + 2 * DAY_MS },
    runs: 4,
    failedRuns: 1,
    skippedRuns: 0,
    mergedPullRequests: 0,
    daily: [{ date: "2026-11-02", completedCost: 1.5, failedCost: 0.5 }],
    ...overrides,
  };
}

describe("automation stats", () => {
  it("plots every day the window touches, with quiet days as zero", () => {
    expect(getAutomationStatsDays(stats())).toEqual([
      { date: "2026-11-01", completedCost: 0, failedCost: 0 },
      { date: "2026-11-02", completedCost: 1.5, failedCost: 0.5 },
      { date: "2026-11-03", completedCost: 0, failedCost: 0 },
    ]);
  });

  it("sums spend on completed and failed runs", () => {
    expect(getAutomationStatsSpend(stats())).toBe(2);
  });

  it("has no failure rate before any run", () => {
    expect(getAutomationFailedRunRate(stats())).toBe(0.25);
    expect(getAutomationFailedRunRate(stats({ runs: 0, failedRuns: 0 }))).toBeNull();
  });
});
