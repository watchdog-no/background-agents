// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, render, screen, within } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationStatsResponse } from "@open-inspect/shared/types/automations";
import { AutomationRecentStats } from "./automation-recent-stats";

expect.extend(matchers);
afterEach(cleanup);

vi.mock("next/link", () => ({
  default: ({ children, ...props }: ComponentProps<"a">) => <a {...props}>{children}</a>,
}));

const END_AT = Date.UTC(2026, 10, 25, 12);

function stats(overrides: Partial<AutomationStatsResponse> = {}): AutomationStatsResponse {
  return {
    window: { startAt: END_AT - 30 * 86_400_000, endAt: END_AT },
    runs: 40,
    failedRuns: 3,
    skippedRuns: 2,
    mergedPullRequests: 5,
    daily: [
      { date: "2026-11-20", completedCost: 30, failedCost: 10 },
      { date: "2026-11-24", completedCost: 20, failedCost: 0 },
    ],
    ...overrides,
  };
}

function kpi(label: string): string | null {
  const term = screen.getByText(label, { selector: "dt" });
  return term.nextElementSibling?.textContent ?? null;
}

describe("AutomationRecentStats", () => {
  it("shows run outcomes, spend and cost per run and per merged pull request", () => {
    render(<AutomationRecentStats stats={stats()} loading={false} showAnalyticsLink={false} />);

    expect(screen.getByRole("heading", { name: "Last 30 days" })).toBeInTheDocument();
    expect(kpi("Runs")).toBe("40");
    expect(kpi("Failed")).toBe("7.5%");
    expect(screen.getByText("3 runs")).toBeInTheDocument();
    expect(kpi("Skipped")).toBe("2");
    expect(kpi("Spend")).toBe("$60.00");
    expect(kpi("Per run")).toBe("$1.50");
    expect(kpi("Per merged PR")).toBe("$12.00");
    expect(
      within(screen.getByRole("list", { name: "Spend by run outcome" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent)
    ).toEqual(["Spend on completed runs", "Spend on failed runs"]);
  });

  it("shows dashes for ratios without runs or merges, and says when nothing was spent", () => {
    render(
      <AutomationRecentStats
        stats={stats({ runs: 0, failedRuns: 0, mergedPullRequests: 0, daily: [] })}
        loading={false}
        showAnalyticsLink={false}
      />
    );

    expect(kpi("Failed")).toBe("—");
    expect(kpi("Per run")).toBe("—");
    expect(kpi("Per merged PR")).toBe("—");
    expect(screen.getByText("No spend in the last 30 days.")).toBeInTheDocument();
  });

  it("links to automation spend in Analytics only for readers who can open it", () => {
    const { rerender } = render(
      <AutomationRecentStats stats={stats()} loading={false} showAnalyticsLink={true} />
    );
    expect(screen.getByRole("link", { name: "Open in Analytics" })).toHaveAttribute(
      "href",
      "/analytics?tab=cost&scope=automation"
    );

    rerender(<AutomationRecentStats stats={stats()} loading={false} showAnalyticsLink={false} />);
    expect(screen.queryByRole("link", { name: "Open in Analytics" })).not.toBeInTheDocument();
  });

  it("shows a placeholder while loading and nothing when the stats are unavailable", () => {
    const { rerender, container } = render(
      <AutomationRecentStats stats={null} loading={true} showAnalyticsLink={false} />
    );
    expect(screen.getByRole("status", { name: "Loading the last 30 days" })).toBeInTheDocument();

    rerender(<AutomationRecentStats stats={null} loading={false} showAnalyticsLink={false} />);
    expect(container).toBeEmptyDOMElement();
  });
});
