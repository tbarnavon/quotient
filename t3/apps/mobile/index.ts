// Must stay first: the render counter and behavior probe wrap the DevTools hook before any React commit.
import "./src/features/development/render-counter-entry";
import "./src/features/development/behavior-probe-entry";
// Crash reporting loads preferences, which can load GT and capture Hermes's Intl constructors.
import "./src/i18n/intl-polyfills";
import "./src/features/files/text-decoder-polyfill";
import "./src/i18n/initializeI18n";
import { hideLaunchSplash } from "./src/lib/launch-splash";
import { registerRootComponent } from "expo";
import * as SplashScreen from "expo-splash-screen";
import { useGT } from "gt-react-native";
import { createElement, useEffect, useState, type ComponentType } from "react";
import { LogBox, Platform, Text, View } from "react-native";

void SplashScreen.preventAutoHideAsync().catch(() => {});
if (Platform.OS === "ios") SplashScreen.setOptions({ fade: true, duration: 250 });

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  LogBox.ignoreAllLogs();
}

let loadedApp: ComponentType | null = null;
let loadAppPromise: Promise<ComponentType> | null = null;

// Start outside the app providers, which can wait for storage before the splash coordinator mounts.
const ANDROID_SPLASH_LIMIT_MS = 3_500;

function loadApp(): ComponentType {
  if (loadedApp !== null) return loadedApp;
  require("react-native-gesture-handler");
  const { featureFlags } = require("react-native-screens") as typeof import("react-native-screens");
  // Enables iOS FormSheet sizing for nested native stacks in non-fitToContents sheets.
  featureFlags.experiment.synchronousScreenUpdatesEnabled = true;
  loadedApp = (require("./src/App") as typeof import("./src/App")).default;
  return loadedApp;
}

function startAppLoad(): Promise<ComponentType> {
  loadAppPromise ??= Promise.resolve().then(() => {
    require("./src/features/observability/observe");
    const { waitForEarlyStartup } = require("./src/startup") as typeof import("./src/startup");
    return waitForEarlyStartup().then(loadApp);
  });
  return loadAppPromise;
}

// LaunchRoot handles the rejection after it mounts.
void startAppLoad().catch(() => {});

function LaunchFailure() {
  const gt = useGT();
  return createElement(
    View,
    {
      onLayout: hideLaunchSplash,
      style: { flex: 1, justifyContent: "center", padding: 24, backgroundColor: "#171b24" },
    },
    createElement(
      Text,
      { accessibilityRole: "alert", style: { color: "white", fontSize: 16 } },
      gt`This screen couldn't be displayed`,
    ),
  );
}

function LaunchRoot() {
  const [App, setApp] = useState<ComponentType | null>(() => loadedApp);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (Platform.OS !== "android") return;
    const timer = setTimeout(() => {
      if (hideLaunchSplash()) console.warn("Quotient Android launch splash timed out");
    }, ANDROID_SPLASH_LIMIT_MS);
    return () => clearTimeout(timer);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reflects the shared bootstrap promise in the registered root
  useEffect(() => {
    if (App !== null) return;
    let active = true;
    void startAppLoad().then(
      (resolved) => {
        if (active) setApp(() => resolved);
      },
      (error: unknown) => {
        if (!active) return;
        console.error("Quotient startup failed", error);
        setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [App]);
  if (failed) return createElement(LaunchFailure);
  return App === null ? null : createElement(App);
}

registerRootComponent(LaunchRoot);
