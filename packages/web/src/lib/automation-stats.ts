import type {
  AutomationStatsDay,
  AutomationStatsResponse,
} from "@open-inspect/shared/types/automations";
import { getAnalyticsWindowDates } from "@/lib/analytics";

/** Every UTC day of the window, oldest first, with days without spend as zero. */
export function getAutomationStatsDays(stats: AutomationStatsResponse): AutomationStatsDay[] {
  const byDate = new Map(stats.daily.map((day) => [day.date, day]));
  return getAnalyticsWindowDates(stats.window).map(
    (date) => byDate.get(date) ?? { date, completedCost: 0, failedCost: 0 }
  );
}

export function getAutomationStatsSpend(stats: AutomationStatsResponse): number {
  return stats.daily.reduce((sum, day) => sum + day.completedCost + day.failedCost, 0);
}

/** Failed runs over runs; null before any run. */
export function getAutomationFailedRunRate(stats: AutomationStatsResponse): number | null {
  return stats.runs > 0 ? stats.failedRuns / stats.runs : null;
}
