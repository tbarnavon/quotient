import type { QuotientUsageDashboard } from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  formatQuotaRate,
  quotaCardAccounts,
  quotaCardKeys,
  quotaForecastText,
  quotaRateGroups,
  quotaWindowTitle,
  quotientForecasts,
  quotientProjectRows,
  subscriptionName,
} from "./quotientUsage.ts";

const base: QuotientUsageDashboard = { period: { from: 0, to: 1 }, modes: [], subscriptions: [] };
const hour = 3_600_000;
const now = Date.UTC(2026, 11, 25, 12);

describe("forecasts", () => {
  const forecast = (subscription: string, percent: number, reachesAt: number | null) => ({
    subscription,
    window: "five_hour",
    percent,
    reachesAt,
    resetsAt: now + 3 * hour,
  });

  it("states each limit as fine, tight or running out, most urgent first", () => {
    const rows = quotientForecasts({
      ...base,
      quotaForecasts: [
        forecast("claude", 79, null),
        forecast("codex/work", 80, null),
        forecast("qoder", 50, now + 2 * hour),
        forecast("kimi", 99, now + hour),
      ],
    });
    expect(rows.map((row) => [row.windowId, row.state])).toEqual([
      ["kimi/five_hour", "out"],
      ["qoder/five_hour", "out"],
      ["claude/five_hour", "fine"],
      ["codex/work/five_hour", "tight"],
    ]);
  });

  it("has no forecasts without data", () => {
    expect(quotientForecasts(null)).toEqual([]);
    expect(quotientForecasts(base)).toEqual([]);
  });

  it("words each state", () => {
    const text = (state: "fine" | "tight" | "out", reachesAt: number | null) =>
      quotaForecastText({ state, reachesAt }, now, "en-US", mSource);
    expect(text("fine", null)).toBe("At this pace, lasts until the reset.");
    expect(text("tight", null)).toBe("Tight: little is left, but it should last until the reset.");
    expect(text("out", now + hour)).toMatch(
      /^At this pace, runs out around \w{3},? .+, before the reset\.$/,
    );
    expect(text("out", now)).toBe("At this pace, runs out any moment, before the reset.");
  });
});

describe("model rates", () => {
  const rate = (subscription: string, model: string, window: string, value: number) => ({
    subscription,
    model,
    window,
    percentPerMillion: value,
    percentPerMillionWeighted: value,
    tokens: 1,
    cacheReadShare: 0,
    intervals: 3,
    percentObserved: 3,
    confidence: model === "small" ? ("low" as const) : ("high" as const),
  });

  it("groups by subscription and puts the costliest model first", () => {
    const groups = quotaRateGroups({
      ...base,
      quotaRates: [
        rate("codex", "only-five-hour", "five_hour", 9),
        rate("codex", "small", "weekly", 0.1),
        rate("codex", "big", "weekly", 2),
        rate("claude", "opus", "seven_day", 1),
      ],
    });
    expect(groups.map((group) => [group.subscription, group.rows.map((row) => row.model)])).toEqual([
      ["claude", ["opus"]],
      ["codex", ["big", "small", "only-five-hour"]],
    ]);
    expect(groups[1]!.rows[1]!.lowConfidence).toBe(true);
    expect(quotaRateGroups(base)).toEqual([]);
  });

  it("formats a rate, with a dash for a window without an estimate", () => {
    expect(formatQuotaRate(1.234, "en-US")).toBe("1.2%");
    expect(formatQuotaRate(undefined, "en-US")).toBe("–");
  });
});

describe("limit cards", () => {
  it("names accounts but not the default one", () => {
    expect(subscriptionName("unknown/work")).toBe("unknown / work");
    expect(subscriptionName("unknown/default")).toBe("unknown");
  });

  it("names accounts by email, and the first one only beside another", () => {
    const one = { unknown: "one@example.com" };
    const two = { ...one, "unknown/id-1": "two@example.com" };
    expect(subscriptionName("unknown", one)).toBe("unknown");
    expect(subscriptionName("unknown", two)).toBe("unknown / one@example.com");
    expect(subscriptionName("unknown/default", two)).toBe("unknown / one@example.com");
    expect(subscriptionName("unknown/id-1", two)).toBe("unknown / two@example.com");
    expect(subscriptionName("unknown/id-2", two)).toBe("unknown / id-2");
  });

  it("says whose forecast it is only on a card with several accounts", () => {
    const member = (id: string, displayName: string) => ({
      window: { id },
      account: { displayName, environments: [{ environmentId: "a" }] },
    });
    const [first, second] = [member("claude/w", "One"), member("claude/two/w", "Two")];
    expect([...quotaCardAccounts({ members: [first!, second!] })]).toEqual([
      ["a\nclaude/w", "One"],
      ["a\nclaude/two/w", "Two"],
    ]);
    expect([...quotaCardAccounts({ members: [first!] })]).toEqual([["a\nclaude/w", null]]);
  });

  it("names the subscription only on the pooled Quotient provider's cards", () => {
    expect(quotaWindowTitle("quotient", "other/five_hour", "5-hour limit")).toBe(
      "other · 5-hour limit",
    );
    expect(quotaWindowTitle("codex", "primary", "5-hour limit")).toBe("5-hour limit");
  });

  it("keys a card by each environment and window it holds", () => {
    const member = {
      window: { id: "claude/five_hour" },
      account: { environments: [{ environmentId: "a" }, { environmentId: "b" }] },
    };
    expect(quotaCardKeys({ members: [member] })).toEqual([
      "a\nclaude/five_hour",
      "b\nclaude/five_hour",
    ]);
  });
});

describe("usage by project", () => {
  const row = (
    path: string | null,
    provider: string,
    input: number,
    title: string | null = null,
  ) => ({
    path,
    title,
    provider,
    input,
    output: 1,
    cacheRead: 2,
    cacheWrite: 3,
  });
  const report = (environmentId: string, source: string, rows: ReturnType<typeof row>[]) => ({
    environmentId,
    environmentLabel: environmentId.toUpperCase(),
    usage: { source, rows },
  });

  it("adds providers and worktrees, sorts by total and tells equal folder names apart", () => {
    const rows = quotientProjectRows(
      [
        report("one", "a", [
          row("/x/app", "claude", 10),
          row("/x/app", "codex", 20),
          row("/x/app", "claude", 5),
          row("/y/app", "claude", 100),
          row(null, "claude", 1),
          row("/x/titled", "claude", 0, "Titled"),
        ]),
        report("two", "b", [row("/x/app", "claude", 2), row(null, "claude", 3)]),
      ],
      new Set(),
    );
    expect(rows.map((r) => [r.name, r.path, r.environmentLabel, r.total])).toEqual([
      ["app", "/y/app", "ONE", 106],
      ["app", "/x/app", "ONE", 53],
      [null, null, null, 16],
      ["app", "/x/app", "TWO", 8],
      ["Titled", "/x/titled", "ONE", 6],
    ]);
    expect(rows[1]).toMatchObject({ input: 35, output: 3, cacheRead: 6, cacheWrite: 9 });
  });

  it("counts a core reached twice once, and applies the provider filter", () => {
    const usage = [row("/x/app", "claude", 10), row("/x/app", "codex", 20)];
    const reports = [report("one", "a", usage), report("two", "a", usage)];
    expect(quotientProjectRows(reports, new Set()).map((r) => r.total)).toEqual([42]);
    expect(quotientProjectRows(reports, new Set(["codex"])).map((r) => r.total)).toEqual([16]);
    expect(quotientProjectRows(reports, new Set(["codex", "claude"]))).toEqual([]);
    expect(quotientProjectRows([report("one", "empty", [])], new Set())).toEqual([]);
  });
});
