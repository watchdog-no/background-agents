// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, render, screen, within } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { afterEach, describe, expect, it } from "vitest";
import { analyticsDashboard } from "@/lib/analytics.test-fixture";
import { AnalyticsReliabilityTab } from "./analytics-reliability-tab";

expect.extend(matchers);
afterEach(cleanup);

describe("AnalyticsReliabilityTab", () => {
  it("ranks sources by error rate, with spend lost and the change in points", () => {
    render(<AnalyticsReliabilityTab dashboard={analyticsDashboard()} />);

    const table = screen.getByRole("table", { name: "Turn errors by source" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(
      rows.map((row) =>
        within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent)
      )
    ).toEqual([
      ["Nightly bump", "4", "2", "50%", "$0.75", "—"],
      ["User / app", "30", "1", "3.3%", "$0.50", "-16.7 pts"],
    ]);
  });

  it("lists failure reasons with their main source, and links recent failures to their session", () => {
    render(<AnalyticsReliabilityTab dashboard={analyticsDashboard()} />);

    const reasons = screen.getByRole("list", { name: "Failure reasons" });
    expect(within(reasons).getAllByRole("listitem")[0]).toHaveTextContent(
      /The sandbox stopped responding\.2\$0\.75Mostly Automations · last seen/
    );
    const recent = screen.getByRole("table", { name: "Recent failed turns" });
    expect(within(recent).getByRole("link", { name: "Nightly dependency bump" })).toHaveAttribute(
      "href",
      "/session/session-nightly"
    );
  });

  it("explains an empty range instead of drawing empty panels", () => {
    const dashboard = analyticsDashboard();
    render(
      <AnalyticsReliabilityTab
        dashboard={{
          ...dashboard,
          reliability: {
            daily: [],
            sources: [],
            reasons: [],
            recent: [],
            automationRuns: { runs: 0, failed: 0 },
          },
        }}
      />
    );
    expect(screen.getAllByText("No finished turns in this range.")).toHaveLength(2);
    expect(screen.getAllByText("No failed turns in this range.")).toHaveLength(2);
  });
});
