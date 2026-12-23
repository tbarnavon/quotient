import type { QuotientUsageDashboard } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { reportedSubscriptionCredits, usageBreakdownPeriods } from "./usageDetails";

describe("usage breakdown", () => {
  const first = {
    day: "2026-12-22",
    costUsd: 1.5,
    totalTokens: 2000,
    byProvider: new Map([["qoder" as const, { costUsd: 1.5, totalTokens: 2000 }]]),
  };
  const second = { ...first, day: "2026-12-23" };
  const usage = {
    daily: [first, second],
    hourly: [
      { ...first, hourStart: "2026-12-22T23:00:00.000Z" },
      { ...second, hourStart: "2026-12-23T00:00:00.000Z" },
    ],
  };

  it("uses daily totals in reverse chronological order for longer windows", () => {
    expect(usageBreakdownPeriods(usage, false)).toEqual([
      { ...second, calendarDay: second.day },
      { ...first, calendarDay: first.day },
    ]);
    expect(usage.daily).toEqual([first, second]);
  });

  it("uses the hour as the key and keeps its local calendar day for short windows", () => {
    expect(usageBreakdownPeriods(usage, true)).toEqual([
      { ...second, day: usage.hourly[1]!.hourStart, calendarDay: second.day },
      { ...first, day: usage.hourly[0]!.hourStart, calendarDay: first.day },
    ]);
    expect(usageBreakdownPeriods({ daily: usage.daily, hourly: [] }, true)).toEqual([]);
  });
});

describe("subscription credits", () => {
  it("keeps measured zero and fractional credits and skips absent values", () => {
    const subscription = { measuredTokens: 0, estimatedTokens: 0, windows: [] };
    const dashboard: QuotientUsageDashboard = {
      period: { from: 100, to: 200 },
      modes: [],
      subscriptions: [
        { ...subscription, provider: "qoder", account: "default", credits: 1.25 },
        { ...subscription, provider: "qoder", account: "other", credits: 0 },
        { ...subscription, provider: "claude", account: "default", credits: null },
        { ...subscription, provider: "codex", account: "default" },
      ],
    };
    expect(reportedSubscriptionCredits(dashboard)).toEqual([
      { provider: "qoder", account: "default", credits: 1.25 },
      { provider: "qoder", account: "other", credits: 0 },
    ]);
    expect(reportedSubscriptionCredits(null)).toEqual([]);
  });
});
