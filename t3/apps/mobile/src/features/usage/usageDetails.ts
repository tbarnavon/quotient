import type { QuotientUsageDashboard } from "@t3tools/contracts";
import type { DailyTotals, MergedUsage } from "@t3tools/shared/usageMerge";

export interface UsageTimePeriod extends DailyTotals {
  readonly calendarDay: string;
}

export function usageBreakdownPeriods(
  usage: Pick<MergedUsage, "daily" | "hourly">,
  hourly: boolean,
): readonly UsageTimePeriod[] {
  return (hourly ? usage.hourly : usage.daily)
    .map((period) => ({
      calendarDay: period.day,
      day: "hourStart" in period ? String(period.hourStart) : period.day,
      costUsd: period.costUsd,
      totalTokens: period.totalTokens,
      byProvider: period.byProvider,
    }))
    .reverse();
}

export function reportedSubscriptionCredits(dashboard: QuotientUsageDashboard | null) {
  return (
    dashboard?.subscriptions.flatMap(({ provider, account, credits }) =>
      credits == null ? [] : [{ provider, account, credits }],
    ) ?? []
  );
}
