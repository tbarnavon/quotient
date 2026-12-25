// @vitest-environment jsdom
import { EnvironmentId, PhoneLinkError, type PhoneLinkStatus } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  data: null as unknown,
  create: vi.fn(),
  cancel: vi.fn(),
  remove: vi.fn(),
  setRelay: vi.fn(),
  confirm: vi.fn(),
  copy: vi.fn(),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: mocks.data, error: null }),
}));
vi.mock("../../state/phoneLink", () => ({
  phoneLinkEnvironment: {
    status: () => null,
    createInvitation: "create",
    cancelInvitation: "cancel",
    removePhone: "remove",
    setRelay: "setRelay",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: "create" | "cancel" | "remove" | "setRelay") => mocks[command],
}));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { confirm: mocks.confirm } }),
}));
vi.mock("../../hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: mocks.copy, isCopied: false }),
}));

import { PhoneLinkSection } from "./PhoneLinkSection";

const environmentId = EnvironmentId.make("desk");
const idle: PhoneLinkStatus = {
  unavailable: null,
  relayUrl: "https://relay.example.com",
  relaySource: "server",
  connection: "off",
  error: null,
  phones: [],
  invitation: null,
  paired: null,
};
const invitation = (id: string) => ({
  id,
  text: `quotient-device:secret-${id}`,
  expiresAt: Date.now() + 600_000,
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  mocks.data = idle;
  mocks.create.mockReset().mockResolvedValue(AsyncResult.success(invitation("one")));
  for (const command of [mocks.cancel, mocks.remove, mocks.setRelay]) {
    command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  }
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.copy.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = () =>
  act(async () => root.render(<PhoneLinkSection environmentId={environmentId} />));
const button = (name: string) =>
  [...document.body.querySelectorAll("button")].find(
    (element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === name,
  );
const click = (name: string) => act(async () => button(name)!.click());
const text = () => document.body.textContent ?? "";
const qr = () => document.body.querySelector('svg[aria-label="QR code to pair a phone"]');

describe("PhoneLinkSection", () => {
  it("shows a QR code with a countdown, copies the link and cancels on close", async () => {
    await show();
    expect(mocks.create).not.toHaveBeenCalled();
    await click("Pair a phone");
    expect(qr()).not.toBeNull();
    expect(text()).toMatch(/Expires in (10:00|9:59)\./);
    expect(text()).not.toContain("secret-one");
    await click("Copy link");
    expect(mocks.copy.mock.calls[0]![0]).toBe("quotient-device:secret-one");
    await click("Cancel");
    expect(qr()).toBeNull();
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { id: "one" },
    });
  });

  it("cancels a code that arrives after the dialog closed", async () => {
    let answer: (value: unknown) => void = () => {};
    mocks.create.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await show();
    await click("Pair a phone");
    expect(text()).toContain("Creating a code…");
    await click("Cancel");
    await act(async () => answer(AsyncResult.success(invitation("late"))));
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { id: "late" },
    });
  });

  it("offers a new code once expired", async () => {
    vi.useFakeTimers();
    await show();
    await click("Pair a phone");
    await act(async () => vi.advanceTimersByTime(601_000));
    expect(qr()).toBeNull();
    expect(text()).toContain("This code no longer works.");
    mocks.create.mockResolvedValue(AsyncResult.success(invitation("two")));
    await click("New code");
    expect(qr()).not.toBeNull();
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it("names the phone that used this invitation", async () => {
    await show();
    await click("Pair a phone");
    mocks.data = { ...idle, paired: { invitationId: "other", address: "a", name: "Old" } };
    await show();
    expect(qr()).not.toBeNull();
    mocks.data = { ...idle, paired: { invitationId: "one", address: "b", name: "Ann's Pixel" } };
    await show();
    expect(text()).toContain("Ann's Pixel is paired.");
    expect(qr()).toBeNull();
    expect(button("Done")).toBeDefined();
  });

  it("shows why a code could not be made", async () => {
    mocks.create.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new PhoneLinkError({ detail: "The relay cannot be reached" }))),
    );
    await show();
    await click("Pair a phone");
    expect(text()).toContain("The relay cannot be reached");
    expect(button("New code")).toBeDefined();
  });

  it("lists paired phones and removes one only after confirmation", async () => {
    mocks.data = {
      ...idle,
      connection: "ready",
      phones: [{ address: "abc", name: "Ann's Pixel", online: true, connected: true }],
    } satisfies PhoneLinkStatus;
    mocks.confirm.mockResolvedValueOnce(false);
    await show();
    expect(text()).toContain("Connected");
    await click("Remove Ann's Pixel");
    expect(mocks.remove).not.toHaveBeenCalled();
    await click("Remove Ann's Pixel");
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { address: "abc" },
    });
  });

  it("asks for a relay when there is none", async () => {
    mocks.data = { ...idle, relayUrl: null, relaySource: null };
    await show();
    expect(button("Pair a phone")!.disabled).toBe(true);
    expect(text()).toContain("No relay is set up.");
    expect(document.body.querySelector("details")).toBeNull();
    expect(document.body.querySelector('input[aria-label="Relay address"]')).not.toBeNull();
  });

  it("keeps the relay address under Advanced and reports relay problems", async () => {
    mocks.data = { ...idle, connection: "waiting", error: "The connection to the relay failed" };
    await show();
    expect(document.body.querySelector("details input")).not.toBeNull();
    expect(text()).toContain("Relay problem: The connection to the relay failed");
  });

  it.each([
    ["policy", "Your organization does not allow"],
    ["no-auth", "runs without sign-in"],
  ] as const)("explains why pairing is unavailable (%s)", async (unavailable, message) => {
    mocks.data = { ...idle, unavailable };
    await show();
    expect(text()).toContain(message);
    expect(button("Pair a phone")).toBeUndefined();
  });
});
