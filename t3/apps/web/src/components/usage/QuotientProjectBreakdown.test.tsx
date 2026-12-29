// @vitest-environment jsdom

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProviderInstanceId, type UsageProviderKind } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  results: {} as Record<string, unknown>,
}));
vi.mock("../../state/query", () => ({ formatEnvironmentQueryError: () => "Unreachable" }));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: {
      quotientProjectUsage: ({ environmentId }: { environmentId: string }) =>
        Atom.make(() => state.results[environmentId]),
    },
  };
});
vi.mock("../../rpc/atomRegistry", () => ({ appAtomRegistry: { refresh: () => {} } }));

import { QuotientProjectBreakdown } from "./QuotientProjectBreakdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const source = (id: string, label: string) => ({
  environmentId: EnvironmentId.make(id),
  environmentLabel: label,
  instanceId: ProviderInstanceId.make("quotient"),
});
const row = (path: string | null, provider: string, input: number) => ({
  path,
  title: null,
  provider,
  input,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
});

function render(props: Partial<ComponentProps<typeof QuotientProjectBreakdown>> = {}) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() =>
    root.render(
      <RegistryContext.Provider value={AtomRegistry.make()}>
        <QuotientProjectBreakdown
          sources={[source("local", "Laptop")]}
          window={{ sinceDay: "2026-12-01", untilDay: "2026-12-25", timeZone: "UTC" } as never}
          hiddenProviders={new Set<UsageProviderKind>()}
          showingCost={false}
          missingEnvironments={[]}
          {...props}
        />
      </RegistryContext.Provider>,
    ),
  );
  const text = container.textContent ?? "";
  const rows = [...container.querySelectorAll("tbody tr")].map((line) => line.textContent ?? "");
  act(() => root.unmount());
  container.remove();
  return { text, rows };
}

describe("usage by project", () => {
  it("lists projects by use, with the chats without a project in one row", () => {
    state.results = {
      local: AsyncResult.success({
        source: "a",
        rows: [row("/x/small", "claude", 10), row("/x/big", "claude", 80), row(null, "codex", 10)],
      }),
    };
    const view = render();
    expect(view.text).toContain("Quotient chats only.");
    expect(view.text).not.toContain("Costs are not available");
    expect(view.rows).toHaveLength(3);
    expect(view.rows[0]).toContain("big/x/big");
    expect(view.rows[0]).toContain("80.0%");
    expect(view.text).toContain("No project");

    const filtered = render({ hiddenProviders: new Set(["codex"]), showingCost: true });
    expect(filtered.rows).toHaveLength(2);
    expect(filtered.text).toContain("Costs are not available by project. Tokens are shown.");
    expect(filtered.text).not.toContain("$");
  });

  it("says why an environment is missing: old core, failure, loading or not reporting", () => {
    state.results = {
      old: AsyncResult.success(null),
      down: AsyncResult.failure(Cause.die(new Error("down"))),
      slow: AsyncResult.initial(true),
    };
    const view = render({
      sources: [source("old", "Old box"), source("down", "Server"), source("slow", "Far")],
      missingEnvironments: ["Phone"],
    });
    expect(view.text).toContain("Update the Quotient server on Old box to see usage by project.");
    expect(view.text).toContain("Server: Unreachable");
    expect(view.text).toContain("Loading…");
    expect(view.text).toContain("Not included: Phone");
    // Nothing answered, so it does not claim there was no activity.
    expect(view.rows).toEqual([]);
  });

  it("says when the period has no activity", () => {
    state.results = { local: AsyncResult.success({ source: "empty", rows: [] }) };
    expect(render().rows).toEqual(["No activity in this window."]);
  });
});
