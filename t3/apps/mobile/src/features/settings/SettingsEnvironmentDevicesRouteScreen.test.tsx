import { EnvironmentId, type DeviceLinkStatus, type LinkedDevice } from "@t3tools/contracts";
import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import { act, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    version: 0,
    listeners: new Set<() => void>(),
    status: null as unknown,
    failure: null as unknown,
    focused: true,
    link: null as string | null,
    canManage: true,
    confirm: vi.fn(),
    share: vi.fn(async () => undefined),
    commands: {
      createInvitation: vi.fn(),
      cancelInvitation: vi.fn(),
      join: vi.fn(),
      setAllowed: vi.fn(),
      remove: vi.fn(),
      stopTask: vi.fn(),
      setRelay: vi.fn(),
    },
  },
}));

/** Makes a mocked hook render again when the test changes what it returns. */
function useMockChanges() {
  useSyncExternalStore(
    (listener) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
    () => mocks.version,
  );
}

vi.mock("react-native", () => ({
  Share: { share: mocks.share },
  View: Children,
  TextInput: (props: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (text: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      onChange={() => undefined}
      onInput={(event) => props.onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => {
    useMockChanges();
    return mocks.focused;
  },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({ entries: new Map([["environment", {}]]) }),
}));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../connection/quotientLink", () => ({ entryLinkAddress: () => mocks.link }));
vi.mock("../../lib/devicePhoneName", () => ({ devicePhoneName: () => "Pixel" }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: async () => true }));
vi.mock("../../lib/time", () => ({ relativeTime: () => "now" }));
vi.mock("../../components/ui/Dialog", () => ({ confirm: mocks.confirm }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-icon={name} />,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: {
    label: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel ?? props.label}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: (props: {
    accessibilityLabel: string;
    value: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={props.accessibilityLabel}
      checked={props.value}
      onChange={() => props.onValueChange(!props.value)}
    />
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: (props: { title?: string; footer?: string; children: ReactNode }) => (
    <section>
      {props.title}
      {props.children}
      {props.footer}
    </section>
  ),
}));
vi.mock("../../state/deviceLink", () => ({
  deviceLinkEnvironment: {
    status: () => ({}),
    ...Object.fromEntries(Object.keys(mocks.commands).map((name) => [name, name])),
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => {
    useMockChanges();
    return {
      data: mocks.status,
      failure: mocks.failure,
      error: mocks.failure === null ? null : "The environment request failed.",
    };
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => mocks.canManage,
  useEnvironmentScopeDenied: () => !mocks.canManage,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (name: keyof typeof mocks.commands) => mocks.commands[name],
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({
    connectedEnvironments: [
      {
        environmentId: "environment",
        environmentLabel: "Desk",
        isEnabled: true,
        connectionState: "connected",
      },
    ],
  }),
}));

import { SettingsEnvironmentDevicesRouteScreen } from "./SettingsEnvironmentDevicesRouteScreen";

const phone: LinkedDevice = {
  address: "phone-address",
  name: "Pixel",
  kind: "phone",
  online: false,
  connected: false,
  allowed: true,
  allowsThis: null,
  environmentId: null,
  orchestrator: null,
};
const computer: LinkedDevice = {
  address: "laptop-address",
  name: "Laptop",
  kind: "computer",
  online: true,
  connected: true,
  allowed: false,
  allowsThis: false,
  environmentId: EnvironmentId.make("laptop"),
  orchestrator: "not-allowed",
};
const status: DeviceLinkStatus = {
  unavailable: null,
  relayUrl: "wss://relay.example.com",
  relaySource: "settings",
  connection: "ready",
  error: null,
  devices: [phone, computer],
  invitation: null,
  paired: null,
  tasks: [],
};

let root: Root;
let container: HTMLDivElement;

const render = () =>
  act(async () => {
    root.render(
      <SettingsEnvironmentDevicesRouteScreen
        route={{ params: { environmentId: EnvironmentId.make("environment") } } as never}
      />,
    );
    mocks.version += 1;
    for (const listener of mocks.listeners) listener();
  });
const text = () => container.textContent ?? "";
const element = <E extends Element = HTMLButtonElement>(label: string) =>
  container.querySelector<E & HTMLElement>(`[aria-label="${label}"]`)!;
const press = (label: string) => act(async () => element(label).click());
const type = (label: string, value: string) =>
  act(async () => {
    const input = element<HTMLInputElement>(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  for (const command of Object.values(mocks.commands)) {
    command.mockResolvedValue({ _tag: "Success", value: undefined });
  }
  mocks.status = status;
  mocks.failure = null;
  mocks.focused = true;
  mocks.link = null;
  mocks.canManage = true;
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
});

describe("devices", () => {
  it("lists phones and computers in plain words", async () => {
    await render();
    expect(
      Array.from(container.querySelectorAll("i"), (icon) => icon.getAttribute("data-icon")),
    ).toEqual(["iphone", "desktopcomputer"]);
    expect(text()).toContain("Offline");
    expect(text()).toContain("Connected");
    expect(text()).toContain("It doesn't allow Desk to send it work.");
    expect(text()).not.toContain("Work received");
  });

  it.each([
    [{ devices: [] }, "No devices yet."],
    [{ unavailable: "no-auth" }, "runs without sign-in"],
    [{ unavailable: "policy" }, "turned off on Desk"],
    [{ relayUrl: null }, "first enter a relay address"],
    [{ connection: "waiting" }, "cannot reach the relay"],
  ] as const)("explains %o", async (change, message) => {
    mocks.status = { ...status, ...change };
    await render();
    expect(text()).toContain(message);
  });

  it("explains loading, an old server and a failure", async () => {
    mocks.status = null;
    await render();
    expect(text()).toBe("Loading devices…");
    mocks.failure = "Unknown request tag: server.subscribeDeviceLink";
    await render();
    expect(text()).toBe("Update Desk to pair devices with it.");
    mocks.failure = new Error("boom");
    await render();
    expect(text()).toContain("Could not load the devices.");
  });

  it("says when this connection may not manage devices", async () => {
    mocks.canManage = false;
    await render();
    expect(text()).toContain("You don't have permission");
  });

  it("switches whether a device can use the computer", async () => {
    await render();
    await press("Laptop can use Desk");
    expect(mocks.commands.setAllowed).toHaveBeenCalledWith({
      environmentId: "environment",
      input: { address: "laptop-address", allowed: true },
    });
  });

  it("removes a device only after confirming, and warns about this phone", async () => {
    mocks.link = "desk-address";
    await render();
    await press("Remove Pixel");
    expect(mocks.commands.remove).not.toHaveBeenCalled();
    const request = mocks.confirm.mock.calls[0]![0];
    expect(request.message).toContain("signs the device out and ends the pairing on both sides");
    expect(request.message).toContain("This looks like the phone you are holding");
    await act(async () => request.onConfirm());
    expect(mocks.commands.remove).toHaveBeenCalledWith({
      environmentId: "environment",
      input: { address: "phone-address" },
    });
    await press("Remove Laptop");
    expect(mocks.confirm.mock.calls[1]![0].message).not.toContain("you are holding");
  });

  const invitation = () => ({
    id: "invitation",
    text: "quotient-device:secret",
    expiresAt: Date.now() + 120_000,
  });

  it("shares an invitation and cancels it on leaving", async () => {
    mocks.commands.createInvitation.mockResolvedValue({ _tag: "Success", value: invitation() });
    await render();
    await press("Add a device");
    expect(text()).toContain("quotient-device:secret");
    expect(text()).toMatch(/expires in (2:00|1:59)/);
    await press("Share");
    expect(mocks.share).toHaveBeenCalledWith({ message: "quotient-device:secret" });
    mocks.focused = false;
    await render();
    expect(mocks.commands.cancelInvitation).toHaveBeenCalledWith({
      environmentId: "environment",
      input: { id: "invitation" },
    });
    expect(text()).not.toContain("quotient-device:secret");
  });

  it("hides the link once a device used it", async () => {
    mocks.commands.createInvitation.mockResolvedValue({ _tag: "Success", value: invitation() });
    await render();
    await press("Add a device");
    mocks.status = {
      ...status,
      paired: { invitationId: "invitation", address: "tablet", name: "Tablet" },
    };
    await render();
    expect(text()).toContain("Added Tablet.");
    expect(text()).not.toContain("quotient-device:secret");
  });

  it("joins another computer from its pasted link, allowing it back by default", async () => {
    mocks.commands.join.mockResolvedValue({ _tag: "Success", value: { name: "Tower" } });
    const link = formatDevicePairing({ link: "quotient-link:abc", token: "TOKEN" });
    await render();
    await type("Device link", "nonsense");
    await press("Connect");
    expect(text()).toContain("This is not a device link.");
    expect(mocks.commands.join).not.toHaveBeenCalled();
    await type("Device link", `  ${link}  `);
    await press("Connect");
    expect(mocks.commands.join).toHaveBeenCalledWith({
      environmentId: "environment",
      input: { text: link, allow: true },
    });
    expect(text()).toContain("Desk is now connected to Tower.");
    expect(element<HTMLInputElement>("Device link").value).toBe("");
    await press("Let it use Desk too");
    await type("Device link", link);
    await press("Connect");
    expect(mocks.commands.join.mock.calls[1]![0].input.allow).toBe(false);
  });

  it("shows received work and stops it", async () => {
    mocks.status = {
      ...status,
      tasks: [
        {
          id: "task",
          address: "laptop-address",
          environment: "Laptop",
          title: "Fix it",
          project: null,
          model: "model",
          status: "running",
          startedAt: 0,
          finishedAt: null,
        },
      ],
    } satisfies DeviceLinkStatus;
    await render();
    await press("Stop Fix it");
    expect(mocks.commands.stopTask).toHaveBeenCalledWith({
      environmentId: "environment",
      input: { id: "task" },
    });
  });
});
