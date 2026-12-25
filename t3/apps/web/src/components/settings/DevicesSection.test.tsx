// @vitest-environment jsdom
import {
  DeviceLinkError,
  EnvironmentId,
  type DeviceLinkStatus,
  type LinkedDevice,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  data: null as unknown,
  error: null as string | null,
  primary: null as unknown,
  entries: new Map<unknown, unknown>(),
  catalogAtom: null as unknown,
  primaryAtom: null as unknown,
  create: vi.fn(),
  cancel: vi.fn(),
  remove: vi.fn(),
  setRelay: vi.fn(),
  setAllowed: vi.fn(),
  stopTask: vi.fn(),
  setEnabled: vi.fn(),
  removeRoute: vi.fn(),
  connect: vi.fn(),
  confirm: vi.fn(),
  copy: vi.fn(),
  navigate: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: mocks.data, error: mocks.error }),
}));
vi.mock("../../state/deviceLink", () => ({
  deviceLinkEnvironment: {
    status: () => null,
    createInvitation: "create",
    cancelInvitation: "cancel",
    remove: "remove",
    setRelay: "setRelay",
    setAllowed: "setAllowed",
    stopTask: "stopTask",
  },
}));
vi.mock("../../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.catalogAtom = Atom.make({ entries: new Map() });
  return {
    environmentCatalog: {
      catalogValueAtom: mocks.catalogAtom,
      setEnabled: "setEnabled",
      removeRoute: "removeRoute",
    },
  };
});
vi.mock(import("../../state/primaryEnvironment"), async (original) => {
  const actual = await original();
  mocks.primaryAtom = actual.primaryEnvironmentIdAtom;
  return actual;
});
vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === mocks.catalogAtom
        ? { entries: mocks.entries }
        : atom === mocks.primaryAtom
          ? mocks.primary
          : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(
              atom,
              ...rest,
            )) as never,
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (
    command:
      | "create"
      | "cancel"
      | "remove"
      | "setRelay"
      | "setAllowed"
      | "stopTask"
      | "setEnabled"
      | "removeRoute",
  ) => mocks[command],
}));
vi.mock("./useDeviceConnect", () => ({
  useDeviceConnect: () => mocks.connect,
  useDeviceConnectProblem: () => () => "It did not work.",
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("../ui/toast", () => ({ toastManager: { add: mocks.toast } }));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { confirm: mocks.confirm } }),
}));
vi.mock("../../hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: mocks.copy, isCopied: false }),
}));

import { DevicesSection } from "./DevicesSection";

const environmentId = EnvironmentId.make("here");
const desk = EnvironmentId.make("desk");
const idle: DeviceLinkStatus = {
  unavailable: null,
  relayUrl: "https://relay.example.com",
  relaySource: "server",
  connection: "ready",
  error: null,
  devices: [],
  invitation: null,
  paired: null,
  tasks: [],
};
const phone: LinkedDevice = {
  address: "peer-phone",
  name: "Ann's Pixel",
  kind: "phone",
  online: true,
  connected: true,
  allowed: true,
  allowsThis: null,
  environmentId: null,
  orchestrator: null,
};
const computer: LinkedDevice = {
  address: "peer-desk",
  name: "Desk",
  kind: "computer",
  online: true,
  connected: false,
  allowed: false,
  allowsThis: true,
  environmentId: desk,
  orchestrator: "not-allowed",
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
  mocks.error = null;
  mocks.primary = environmentId;
  mocks.entries = new Map();
  mocks.create.mockReset().mockResolvedValue(AsyncResult.success(invitation("one")));
  for (const command of [
    mocks.cancel,
    mocks.remove,
    mocks.setRelay,
    mocks.setAllowed,
    mocks.stopTask,
    mocks.setEnabled,
    mocks.removeRoute,
  ]) {
    command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  }
  mocks.connect
    .mockReset()
    .mockResolvedValue({ _tag: "Connected", environmentId: desk, name: "Desk" });
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.copy.mockReset();
  mocks.navigate.mockReset();
  mocks.toast.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = () => act(async () => root.render(<DevicesSection environmentId={environmentId} />));
const button = (name: string) =>
  [...document.body.querySelectorAll("button")].find(
    (element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === name,
  );
const click = (name: string) => act(async () => button(name)!.click());
const text = () => document.body.textContent ?? "";
const qr = () => document.body.querySelector('svg[aria-label="QR code to add a device"]');
const toggle = (name: string) =>
  document.body.querySelector<HTMLElement>(`[role="switch"][aria-label="${name}"]`);

describe("DevicesSection", () => {
  it("shows loading, then why devices are unavailable", async () => {
    mocks.data = null;
    await show();
    expect(text()).toContain("Loading…");
    mocks.error = "Not allowed";
    await show();
    expect(text()).toContain("Devices are unavailable. Not allowed");
  });

  it("says plainly that there are no devices yet", async () => {
    await show();
    expect(text()).toContain("No devices yet.");
    expect(button("Add a device")!.disabled).toBe(false);
  });

  it("adds a device with a QR code and link, and cancels the code on close", async () => {
    await show();
    await click("Add a device");
    expect(qr()).not.toBeNull();
    expect(text()).toContain("A phone scans this code");
    expect(text()).toContain("Paste link");
    expect(text()).not.toContain("secret-one");
    await click("Copy link");
    expect(mocks.copy.mock.calls[0]![0]).toBe("quotient-device:secret-one");
    await click("Cancel");
    expect(qr()).toBeNull();
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith({ environmentId, input: { id: "one" } });
  });

  it("shows why a code could not be made", async () => {
    mocks.create.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new DeviceLinkError({ detail: "The relay cannot be reached" }))),
    );
    await show();
    await click("Add a device");
    expect(text()).toContain("The relay cannot be reached");
    expect(button("New code")).toBeDefined();
  });

  it("lists phones and computers in one list, each with one permission", async () => {
    mocks.data = { ...idle, devices: [phone, computer] };
    await show();
    expect(text()).toContain("Phone · Connected");
    expect(text()).toContain("Computer · Online");
    expect(text()).toContain("It doesn't let this computer use it");
    // A phone has nothing to open.
    expect(button("Open Ann's Pixel")).toBeUndefined();
    expect(button("Open Desk")).toBeDefined();
    expect(toggle("Ann's Pixel can use this computer")!.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle("Desk can use this computer")!.click());
    expect(mocks.setAllowed).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { address: "peer-desk", allowed: true },
    });
  });

  it.each([
    ["ready", "The orchestrator here can send it work."],
    ["pending", "Getting ready"],
    ["unavailable", "needs the Quotient orchestrator on both computers"],
  ] as const)("says whether the orchestrator can send work (%s)", async (orchestrator, line) => {
    mocks.data = { ...idle, devices: [{ ...computer, orchestrator }] };
    await show();
    expect(text()).toContain(line);
  });

  it("opens a computer that is not saved here by pairing it, then goes to it", async () => {
    mocks.data = { ...idle, devices: [computer] };
    await show();
    await click("Open Desk");
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(mocks.connect.mock.calls[0]![0]).toEqual({ _tag: "Open", address: "peer-desk" });
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/" });
  });

  it("opens a computer saved here already without pairing again", async () => {
    mocks.entries = new Map([
      [desk, { target: { environmentId: desk }, profile: { _tag: "None" }, enabled: false }],
    ]);
    mocks.data = { ...idle, devices: [computer] };
    await show();
    await click("Open Desk");
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.setEnabled).toHaveBeenCalledExactlyOnceWith({ environmentId: desk, enabled: true });
  });

  it("shows why a computer could not be opened", async () => {
    mocks.connect.mockResolvedValue({ _tag: "NoPrimary" });
    mocks.data = { ...idle, devices: [computer] };
    await show();
    await click("Open Desk");
    expect(text()).toContain("It did not work.");
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("removes a device only after a confirmation that it ends the pairing on both", async () => {
    mocks.data = { ...idle, devices: [phone] };
    mocks.confirm.mockResolvedValueOnce(false);
    await show();
    await click("Remove Ann's Pixel");
    expect(mocks.confirm.mock.calls[0]![0]).toContain("signed out");
    expect(mocks.confirm.mock.calls[0]![0]).toContain("both devices");
    expect(mocks.remove).not.toHaveBeenCalled();
    await click("Remove Ann's Pixel");
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { address: "peer-phone" },
    });
  });

  it("lists received work only when there is some, with Stop for running work", async () => {
    await show();
    expect(text()).not.toContain("Work received");
    mocks.data = {
      ...idle,
      tasks: [
        {
          id: "t1",
          address: "peer-desk",
          environment: "Desk",
          title: "Fix the build",
          project: null,
          model: "claude",
          status: "running",
          startedAt: Date.now() - 1000,
          finishedAt: null,
        },
      ],
    };
    await show();
    expect(text()).toContain("Work received from other computers");
    await click("Stop Fix the build");
    expect(mocks.stopTask).toHaveBeenCalledExactlyOnceWith({ environmentId, input: { id: "t1" } });
  });

  it("asks for a relay when there is none, and keeps it under Advanced otherwise", async () => {
    mocks.data = { ...idle, relayUrl: null, relaySource: null };
    await show();
    expect(button("Add a device")!.disabled).toBe(true);
    expect(text()).toContain("No relay is set up.");
    expect(document.body.querySelector("details")).toBeNull();
    mocks.data = idle;
    await show();
    expect(document.body.querySelector("details input")).not.toBeNull();
  });

  it.each([
    ["policy", "Your organization does not allow"],
    ["no-auth", "runs without sign-in"],
  ] as const)("explains why pairing is unavailable (%s)", async (unavailable, message) => {
    mocks.data = { ...idle, unavailable };
    await show();
    expect(text()).toContain(message);
    expect(button("Add a device")).toBeUndefined();
  });
});
