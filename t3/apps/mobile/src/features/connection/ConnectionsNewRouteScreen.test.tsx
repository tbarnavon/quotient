import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    pairDevice: vi.fn(),
    changePairingUrl: vi.fn(),
    clipboard: "",
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: vi.fn(),
    haptics: vi.fn(async () => {}),
  },
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  View: Children,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <div role="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </div>
  ),
  Linking: { openSettings: vi.fn() },
  StyleSheet: { absoluteFill: {} },
}));
vi.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => harness.isFocused,
  useNavigation: () => harness.navigation,
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));
vi.mock("expo-camera", () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, vi.fn()],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress, disabled }: { label: string; onPress: () => void; disabled?: boolean }) => (
    <button aria-label={label} disabled={disabled} onClick={onPress} />
  ),
}));
vi.mock("expo-clipboard", () => ({ getStringAsync: async () => harness.clipboard }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ disabled?: boolean; onPress?: () => void }>;
  }) => (
    <>
      <button
        aria-label="submit"
        disabled={actions?.[0]?.disabled}
        onClick={actions?.[0]?.onPress}
      />
      {children}
    </>
  ),
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leaveSettingsPage,
  openSettings: vi.fn(),
}));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("../layout/account-presentation", () => ({ openAccount: vi.fn() }));
vi.mock("./CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));
vi.mock("./environmentSections", () => ({
  splitEnvironmentSections: () => ({ connectedCloudEnvironments: [] }),
}));
vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: harness.changePairingUrl,
    onConnectPress: harness.connectPress,
    onPairDevice: harness.pairDevice,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { formatDevicePairing } from "@t3tools/shared/phoneLink";

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

function button(container: HTMLElement, name: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>('button, [role="button"]')].find(
    (element) => element.getAttribute("aria-label") === name || element.textContent === name,
  );
  if (found === undefined) throw new Error(`No button ${name}`);
  return found;
}

function render() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.pendingConnectionError = null;
  harness.pairDevice.mockReset();
  harness.connectPress.mockReset();
  harness.changePairingUrl.mockReset();
  harness.leaveSettingsPage.mockReset();
  const container = document.createElement("div");
  const root = createRoot(container);
  return { container, root };
}

const DEVICE_TEXT = formatDevicePairing({ link: "quotient-link:eyJ2IjoxfQ", token: "secret-code" });

it("connects a pasted computer link at once and returns to the opener", async () => {
  vi.stubGlobal("__DEV__", false);
  const { container, root } = render();
  harness.clipboard = `  ${DEVICE_TEXT}\n`;
  let settle: (value: unknown) => void = () => undefined;
  harness.pairDevice.mockImplementation(() => new Promise((resolve) => (settle = resolve)));
  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    await act(async () => button(container, "Paste link").click());
    expect(harness.pairDevice).toHaveBeenCalledWith({
      link: "quotient-link:eyJ2IjoxfQ",
      token: "secret-code",
    });
    expect(container.textContent).toContain("Connecting to the computer through the encrypted relay");
    // The password never goes into the stored pairing URL.
    expect(harness.changePairingUrl).not.toHaveBeenCalled();
    await act(async () => settle({ ok: true }));
    expect(harness.leaveSettingsPage).toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it("explains a native pairing failure in plain words", async () => {
  vi.stubGlobal("__DEV__", false);
  const { container, root } = render();
  harness.clipboard = DEVICE_TEXT;
  harness.pairDevice.mockResolvedValue({ ok: false, failure: { kind: "link", code: "ERR_LINK_RELAY" } });
  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    await act(async () => button(container, "Paste link").click());
    expect(container.textContent).toContain("The relay cannot be reached");
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it("fills the address form from an older pairing link", async () => {
  vi.stubGlobal("__DEV__", false);
  const { container, root } = render();
  harness.clipboard = "http://192.168.1.4:3773/pair#token=old-code";
  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    await act(async () => button(container, "Paste link").click());
    expect(harness.pairDevice).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.value).toBe(
      "http://192.168.1.4:3773",
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!.value).toBe(
      "old-code",
    );
  } finally {
    act(() => root.unmount());
  }
});

it("opens the address form when the screen comes with an address", () => {
  vi.stubGlobal("__DEV__", true);
  const { container, root } = render();
  try {
    act(() =>
      root.render(
        <ConnectionsNewRouteScreen
          route={{ params: { pairingUrl: "http://10.0.0.2:3773/pair#token=abc" } }}
        />,
      ),
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.value).toBe(
      "http://10.0.0.2:3773",
    );
  } finally {
    act(() => root.unmount());
  }
});

it("splits a pasted pairing link and preserves the code during address edits", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    // Without a prefilled address, the address form waits behind its disclosure.
    expect(container.querySelector('input[aria-label="Address"]')).toBeNull();
    act(() => button(container, "Connect with an address").click());
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    const enter = (input: HTMLInputElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    enter(code, "manual-code");
    enter(address, "  http://100.82.53.91:3773/pair#token=test-pairing-code\n");
    expect(address.value).toBe("http://100.82.53.91:3773");
    expect(code.value).toBe("test-pairing-code");

    enter(code, "replacement-code");
    for (const value of ["", "100.82.53.92:3773", "http://100.82.53.92:3773/"]) {
      enter(address, value);
      expect(address.value).toBe(value);
      expect(code.value).toBe("replacement-code");
    }
  } finally {
    act(() => root.unmount());
  }
});
