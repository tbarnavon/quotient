// @vitest-environment jsdom
import { EnvironmentId, ProviderInstanceId, QuotientSettingsError } from "@t3tools/contracts";
import type { QuotientEnvironmentsView } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  data: null as unknown,
  error: null as string | null,
  canWrite: null as unknown,
  refresh: vi.fn(),
  run: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: mocks.data,
    error: mocks.error,
    isPending: false,
    refresh: mocks.refresh,
  }),
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      quotientEnvironments: (() => null) as never,
      updateQuotientEnvironments: { permissionAtom: () => mocks.canWrite } as never,
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.run }));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { confirm: mocks.confirm } }),
}));

import { QuotientEnvironmentsSection } from "./QuotientEnvironmentsSection";

const off: QuotientEnvironmentsView = {
  enabled: false,
  name: "Desk",
  relay: null,
  address: null,
  relays: [],
  invitation: null,
  environments: [],
  tasks: [],
};
const paired: QuotientEnvironmentsView = {
  ...off,
  enabled: true,
  environments: [
    {
      address: "abc",
      name: "Laptop",
      relay: "wss://relay.example",
      online: true,
      open: true,
      allowWork: false,
    },
  ],
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  mocks.data = off;
  mocks.error = null;
  mocks.canWrite = Atom.make(true);
  mocks.refresh.mockReset();
  mocks.run.mockReset().mockImplementation(async () => AsyncResult.success(mocks.data));
  mocks.confirm.mockReset().mockResolvedValue(true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = () =>
  act(async () =>
    root.render(
      <QuotientEnvironmentsSection
        environmentId={EnvironmentId.make("local")}
        instanceId={ProviderInstanceId.make("quotient")}
        readOnly={false}
      />,
    ),
  );
const byLabel = <E extends HTMLElement = HTMLElement>(label: string) =>
  host.querySelector<E>(`[aria-label="${label}"]`);
const button = (text: string) =>
  [...host.querySelectorAll("button")].find((entry) => entry.textContent === text);
const click = (element: HTMLElement | null | undefined) => act(async () => element!.click());
const type = (label: string, value: string) =>
  act(async () => {
    const input = byLabel<HTMLInputElement>(label)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const changes = () => mocks.run.mock.calls.map((call) => call[0].input.change);
const failure = (detail: string) =>
  AsyncResult.failure(Cause.fail(new QuotientSettingsError({ detail })));

describe("QuotientEnvironmentsSection", () => {
  it("pairs with a pasted link while linking is off, and refuses other text", async () => {
    await show();
    await type("Invitation link", "https://example.com");
    await click(button("Pair"));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("quotient-link:");
    expect(mocks.run).not.toHaveBeenCalled();

    await type("Invitation link", "  quotient-link:abc ");
    await click(button("Pair"));
    expect(changes()).toEqual([{ action: "accept", link: "quotient-link:abc" }]);
    expect(byLabel<HTMLInputElement>("Invitation link")?.value).toBe("");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Can send work here");
  });

  it("shows the core's refusal and keeps the link for another try", async () => {
    mocks.run.mockImplementation(async () => failure("This link has expired."));
    await show();
    await type("Invitation link", "quotient-link:abc");
    await click(button("Pair"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This link has expired.");
    expect(byLabel<HTMLInputElement>("Invitation link")?.value).toBe("quotient-link:abc");
  });

  it("shows a new invitation link with its countdown until it is cancelled", async () => {
    vi.useFakeTimers({ now: 0 });
    mocks.data = { ...off, enabled: true, relay: "wss://relay.example" };
    mocks.run.mockImplementation(async () => {
      // The reloaded view has the invitation, but never its link.
      mocks.data = { ...(mocks.data as object), invitation: { expiresAt: 600_000 } };
      return AsyncResult.success({
        ...off,
        invitation: { expiresAt: 600_000, link: "quotient-link:secret" },
      });
    });
    await show();
    await click(button("Invite"));
    expect(host.textContent).toContain("quotient-link:secret");
    expect(host.textContent).toContain("expires in 10:00");
    expect(host.textContent).toContain("like a password");

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(host.textContent).toContain("expires in 9:57");
    expect(mocks.refresh).toHaveBeenCalled();

    mocks.run.mockImplementation(async () => {
      mocks.data = { ...(mocks.data as object), invitation: null };
      return AsyncResult.success(mocks.data);
    });
    await click(button("Cancel invitation"));
    expect(changes().at(-1)).toEqual({ action: "cancel_invitation" });
    expect(host.textContent).not.toContain("quotient-link:secret");
  });

  it("lets a paired environment send work, and removes it only once confirmed", async () => {
    mocks.data = paired;
    await show();
    await click(byLabel("Can send work here: Laptop"));
    expect(changes()).toEqual([{ action: "allow_work", address: "abc", allowed: true }]);

    mocks.confirm.mockResolvedValueOnce(false);
    await click(byLabel("Remove Laptop"));
    expect(changes()).toHaveLength(1);
    await click(byLabel("Remove Laptop"));
    expect(mocks.confirm.mock.calls[0]?.[0]).toContain("Laptop");
    expect(changes().at(-1)).toEqual({ action: "forget", address: "abc" });
  });

  it("shows why a change failed next to what was changed", async () => {
    mocks.data = paired;
    mocks.run.mockImplementation(async () => failure("Unknown environment"));
    await show();
    await click(byLabel("Can send work here: Laptop"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Unknown environment");
  });

  it("stops running work received from another environment", async () => {
    const task = {
      id: "1",
      address: "abc",
      environment: "Laptop",
      title: "Fix it",
      project: "/home/someone/app",
      model: "some-model",
      status: "running",
      startedAt: 0,
      finishedAt: null,
    };
    mocks.data = { ...paired, tasks: [task, { ...task, id: "2", title: "Done", status: "ok" }] };
    await show();
    expect(host.textContent).toContain("app · some-model · Running");
    expect(byLabel("Stop Done")).toBeNull();
    await click(byLabel("Stop Fix it"));
    expect(changes()).toEqual([{ action: "stop_task", id: "1" }]);
  });

  it("offers no controls to someone who can only read", async () => {
    mocks.canWrite = Atom.make(false);
    mocks.data = { ...paired, relays: [{ relay: "wss://relay.example", state: "waiting" }] };
    await show();
    expect(host.textContent).toContain("Laptop");
    expect(host.querySelectorAll("button, input, [role=switch]")).toHaveLength(0);
  });

  it("says why linking is unavailable on an older server", async () => {
    mocks.data = null;
    mocks.error = "Update the Quotient server to link environments.";
    await show();
    expect(host.textContent).toContain("Update the Quotient server to link environments.");
    expect(host.querySelectorAll("button, input")).toHaveLength(0);
  });
});
