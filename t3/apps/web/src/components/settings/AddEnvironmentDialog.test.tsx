// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  primary: null as unknown,
  primaryAtom: null as unknown,
  keybindingsAtom: null as unknown,
  register: vi.fn(),
  join: vi.fn(),
  toast: vi.fn(),
}));

vi.mock(import("../../state/primaryEnvironment"), async (original) => {
  const actual = await original();
  mocks.primaryAtom = actual.primaryEnvironmentIdAtom;
  return actual;
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  mocks.keybindingsAtom = actual.primaryServerKeybindingsAtom;
  return actual;
});
vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === mocks.primaryAtom
        ? mocks.primary
        : atom === mocks.keybindingsAtom
          ? []
          : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(
              atom,
              ...rest,
            )) as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useRelayEnvironmentDiscovery: (() => ({ environments: new Map() })) as never,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: [], isPending: false, error: null, refresh: () => {} }),
}));
vi.mock("../../state/deviceLink", () => ({
  deviceLinkEnvironment: { join: "join", open: "open" },
  readPrimaryServer: () =>
    mocks.primary === null
      ? null
      : { environmentId: mocks.primary, httpBaseUrl: "http://127.0.0.1:3773/" },
}));
vi.mock(import("../../connection/onboarding"), async (original) => ({
  ...(await original()),
  connectPairing: "register" as never,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === "register" ? mocks.register : command === "join" ? mocks.join : vi.fn(),
}));
vi.mock(import("../ui/toast"), async (original) => ({
  ...(await original()),
  toastManager: { add: mocks.toast } as never,
}));

import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

const address = "A".repeat(43);
const pasted = formatDevicePairing({ link: "quotient-link:abc", token: "TOKEN" });
const deviceLink = {
  pair: vi.fn(),
  forget: vi.fn(),
};

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let error: string | null;
const onOpenChange = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  mocks.primary = null;
  error = null;
  mocks.register.mockReset().mockResolvedValue(AsyncResult.success(EnvironmentId.make("desk")));
  mocks.join.mockReset().mockResolvedValue(
    AsyncResult.success({
      address,
      name: "Desk",
      environmentId: EnvironmentId.make("desk"),
      path: "/device-link/s3cret/",
      credential: "code",
    }),
  );
  mocks.toast.mockReset();
  onOpenChange.mockReset();
  deviceLink.pair.mockReset().mockResolvedValue({
    ok: true,
    value: { address, name: "Desk", port: 41234, path: "/device-link/s3cret/" },
  });
  deviceLink.forget.mockReset().mockResolvedValue({ ok: true, value: null });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const show = (bridge?: object) => {
  vi.stubGlobal("desktopBridge", bridge);
  return act(async () =>
    root.render(
      <AddEnvironmentDialog
        open
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={onOpenChange}
        onErrorChange={(next) => {
          error = next;
        }}
      />,
    ),
  );
};
const button = (label: string) =>
  [...document.body.querySelectorAll("button")].find((element) =>
    element.textContent?.trim().startsWith(label),
  )!;
const selected = (label: string) => button(label).getAttribute("aria-pressed") === "true";
const otherWaysOpen = () => button("Other ways").getAttribute("aria-expanded") === "true";
const field = () => document.body.querySelector<HTMLTextAreaElement>("textarea")!;
const paste = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field(),
      text,
    );
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const connect = () =>
  act(async () =>
    [...document.body.querySelectorAll("button")]
      .find((element) => element.textContent?.trim() === "Connect")!
      .click(),
  );
const text = () => document.body.textContent ?? "";
const NOTICE = "Pasting a link works in the Quotient desktop app";
const SWITCH = "Let that computer use this one too";

describe("AddEnvironmentDialog", () => {
  it("pastes through the server when there is one, with the switch", async () => {
    mocks.primary = EnvironmentId.make("here");
    await show({ deviceLink });
    // The relay comes first; the other ways are folded away until asked for.
    expect(otherWaysOpen()).toBe(false);
    expect(text()).not.toContain("Address and code");
    await act(async () => button("Other ways").click());
    expect(selected("Address and code")).toBe(true);
    expect(text()).toContain(SWITCH);
    expect(text()).not.toContain(NOTICE);
    await paste(pasted);
    await connect();
    expect(mocks.join).toHaveBeenCalledOnce();
    expect(deviceLink.pair).not.toHaveBeenCalled();
  });

  it("pastes in a desktop app without a server, without the switch", async () => {
    await show({ deviceLink });
    expect(otherWaysOpen()).toBe(false);
    expect(field().disabled).toBe(false);
    expect(text()).not.toContain(SWITCH);
    expect(text()).not.toContain(NOTICE);
    await paste(pasted);
    await connect();
    expect(deviceLink.pair).toHaveBeenCalledExactlyOnceWith("quotient-link:abc");
    expect(mocks.join).not.toHaveBeenCalled();
    expect(mocks.register.mock.calls[0]![0]).toMatchObject({
      host: "http://127.0.0.1:41234/device-link/s3cret/",
      savedHttpBaseUrl: "http://127.0.0.1:41234/device-link/",
      link: address,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(mocks.toast.mock.calls[0]![0]).toMatchObject({ type: "success", title: "Desk added" });
  });

  it("explains each way the desktop app's link can fail, without the pasted text", async () => {
    await show({ deviceLink });
    await paste(pasted);
    const reasons: Record<string, string> = {
      ERR_LINK_INVALID: "This link is incomplete",
      ERR_LINK_REFUSED: "turned this link down",
      ERR_LINK_TIMEOUT: "did not answer in time",
      ERR_LINK_RELAY: "The relay cannot be reached",
      ERR_LINK_STORAGE: "secure storage",
    };
    for (const [code, reason] of Object.entries(reasons)) {
      deviceLink.pair.mockResolvedValue({ ok: false, code });
      await connect();
      expect(error).toContain(reason);
      expect(error).not.toContain("quotient-link:");
    }
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it("unfolds the other ways in a browser without a server, and says why", async () => {
    await show();
    expect(otherWaysOpen()).toBe(true);
    expect(selected("Address and code")).toBe(true);
    expect(text()).toContain(NOTICE);
    expect(field().disabled).toBe(true);
    expect(text()).not.toContain(SWITCH);
  });
});
