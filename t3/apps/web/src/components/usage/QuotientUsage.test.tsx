// @vitest-environment jsdom

import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  dashboard: {} as Record<string, unknown>,
  data: {} as Record<string, unknown>,
  canWrite: true,
  run: vi.fn(async () => ({ _tag: "Success" })),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.canWrite }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (kind: "dashboard" | "data") => ({
    data: null,
    error: null,
    isPending: false,
    refresh: () => {},
    ...state[kind],
  }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    quotientUsageDashboard: () => "dashboard",
    quotientUsageData: () => "data",
    updateQuotientUsageData: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.run }));

import { QuotientEstimates } from "./QuotientEstimates";
import {
  QuotientForecastContext,
  QuotientForecastLines,
  QuotientOtherLimits,
} from "./QuotientForecast";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const environmentId = EnvironmentId.make("local");
const sources = [
  { environmentId, environmentLabel: "Laptop", instanceId: ProviderInstanceId.make("quotient") },
];
const window = { sinceDay: "2026-12-01", untilDay: "2026-12-25", timeZone: "UTC" } as never;
const now = Date.UTC(2026, 11, 25, 12);
const forecast = (subscription: string, percent: number, reachesAt: number | null) => ({
  subscription,
  window: "five_hour",
  percent,
  reachesAt,
  resetsAt: now + 7_200_000,
});
const pool = (windowId: string) => ({
  members: [{ window: { id: windowId }, account: { environments: [{ environmentId }] } }],
});

function mount(node: ReactNode) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() =>
    root.render(
      <QuotientForecastContext value={{ sources, window }}>{node}</QuotientForecastContext>,
    ),
  );
  const click = async (name: string) => {
    const button = [...document.querySelectorAll("button")].find(
      (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name,
    );
    expect(button, name).toBeDefined();
    await act(async () => button!.click());
  };
  return {
    text: () => document.body.textContent ?? "",
    click,
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("Quotient forecasts", () => {
  beforeEach(() => {
    state.data = {};
    state.dashboard = {
      data: {
        quotaForecasts: [
          forecast("claude", 40, null),
          forecast("codex", 90, null),
          forecast("kimi", 50, now + 3_600_000),
        ],
      },
    };
  });

  it("puts each limit's own forecast on its card, in words", () => {
    using view = mount(<QuotientForecastLines pool={pool("claude/five_hour")} now={now} />);
    expect(view.text()).toBe("At this pace, lasts until the reset.");
    using tight = mount(<QuotientForecastLines pool={pool("codex/five_hour")} now={now} />);
    expect(tight.text()).toContain("Tight: little is left");
    using out = mount(<QuotientForecastLines pool={pool("kimi/five_hour")} now={now} />);
    expect(out.text()).toContain("runs out around");
  });

  it("lists only the limits that no card shows", () => {
    using view = mount(
      <QuotientOtherLimits
        shownKeys={new Set(["local\nclaude/five_hour", "local\ncodex/five_hour"])}
        now={now}
      />,
    );
    expect(view.text()).toContain("Other limits · Laptop");
    expect(view.text()).toContain("5-hour limit");
    expect(view.text()).not.toContain("lasts until the reset.");
    expect(view.text()).toContain("runs out around");
    expect(view.text()).toContain("50% left · resets in 2h");
  });

  it("names the environment on a card only when there are several", () => {
    const instanceId = ProviderInstanceId.make("quotient-2");
    const desktop = { ...sources[0]!, environmentLabel: "Desktop", instanceId };
    using view = mount(
      <QuotientForecastContext value={{ sources: [...sources, desktop], window }}>
        <QuotientForecastLines pool={pool("claude/five_hour")} now={now} />
      </QuotientForecastContext>,
    );
    expect(view.text()).toContain("Laptop: At this pace");
    expect(view.text()).toContain("Desktop: At this pace");
  });

  it("shows loading and failure, and nothing at all without forecasts", () => {
    const others = <QuotientOtherLimits shownKeys={new Set()} now={now} />;
    state.dashboard = { isPending: true };
    using loading = mount(others);
    expect(loading.text()).toContain("Estimating");
    loading[Symbol.dispose]();
    state.dashboard = { error: "offline" };
    using failed = mount(others);
    expect(failed.text()).toContain("Laptop: could not load forecasts.Retry");
    failed[Symbol.dispose]();
    state.dashboard = { data: {} };
    using empty = mount(others);
    expect(empty.text()).toBe("");
  });
});

describe("Quotient estimate details", () => {
  const rate = (model: string, value: number) => ({
    subscription: "claude",
    model,
    window: "weekly",
    percentPerMillion: value,
    confidence: "high",
  });
  const estimates = <QuotientEstimates sources={sources} window={window} />;

  beforeEach(() => {
    state.canWrite = true;
    state.run.mockClear();
    state.dashboard = { data: { quotaRates: [rate("cheap", 0.5), rate("costly", 4)] } };
    state.data = {
      data: {
        subscriptions: [
          {
            subscription: "claude",
            resetAt: null,
            readings: 12,
            firstReadingAt: now,
            models: [{ model: "costly", calls: 3, tokens: 2000 }],
          },
        ],
      },
    };
  });

  it("starts closed and lists the costliest model first once opened", async () => {
    using view = mount(estimates);
    expect(view.text()).not.toContain("costly");
    await view.click("How fast each model uses your limits");
    expect(view.text().indexOf("costly")).toBeGreaterThan(-1);
    expect(view.text().indexOf("costly")).toBeLessThan(view.text().indexOf("cheap"));
  });

  it("explains an empty estimate instead of drawing an empty table", async () => {
    state.dashboard = { data: {} };
    using view = mount(estimates);
    await view.click("How fast each model uses your limits");
    expect(view.text()).toContain("Not enough recorded use yet");
    expect(document.querySelector("table")).toBeNull();
  });

  it("starts estimates over only after confirmation", async () => {
    using view = mount(estimates);
    await view.click("Manage estimate data");
    expect(view.text()).toContain("12 quota readings");
    await view.click("Start the estimates of Claude over");
    expect(state.run).not.toHaveBeenCalled();
    await view.click("Start over");
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: {
        instanceId: "quotient",
        change: { subscription: "claude", reset: true },
      },
    });
  });

  it("undoes starting over", async () => {
    const { data } = state.data as { data: { subscriptions: object[] } };
    state.data = { data: { subscriptions: [{ ...data.subscriptions[0], resetAt: now }] } };
    using view = mount(estimates);
    await view.click("Manage estimate data");
    expect(view.text()).toContain("Started over on");
    await view.click("Undo starting over for Claude");
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId: "quotient", change: { subscription: "claude", reset: false } },
    });
  });

  it("says why a change failed", async () => {
    state.run.mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail("nope") } as never);
    using view = mount(estimates);
    await view.click("Manage estimate data");
    await view.click("Start the estimates of Claude over");
    await view.click("Start over");
    expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  });

  it("shows a load failure with a retry", async () => {
    state.data = { error: "offline" };
    using view = mount(estimates);
    await view.click("Manage estimate data");
    expect(view.text()).toContain("offlineRetry");
  });

  it("offers no changes without write permission", async () => {
    state.canWrite = false;
    using view = mount(estimates);
    await view.click("Manage estimate data");
    expect(view.text()).toContain("12 quota readings");
    expect(view.text()).not.toContain("Start over…");
  });
});
