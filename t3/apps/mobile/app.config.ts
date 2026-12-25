import type { ExpoConfig } from "expo/config";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);
process.env.EXPO_NO_TYPESCRIPT_SETUP = "1";
const variant = repoEnv.APP_VARIANT ?? "production";
if (!["development", "preview", "production"].includes(variant))
  throw new Error("Invalid APP_VARIANT");
const suffix = variant === "production" ? "" : `.${variant}`;
const googleServicesFile = process.env.QUOTIENT_ANDROID_GOOGLE_SERVICES_FILE?.trim();
const microphonePermission = "Allow Quotient to use your microphone for voice input.";
function pushRelayUrl(value: string | undefined): string | undefined {
  if (!value?.trim()) return;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || url.search || url.hash) return;
    if (
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) {
      return url.href.replace(/\/+$/, "");
    }
  } catch {
    return;
  }
}

const relayUrl = pushRelayUrl(process.env.QUOTIENT_PUSH_RELAY_URL);
if (process.env.QUOTIENT_PUSH_RELAY_URL?.trim() && !relayUrl)
  throw new Error("QUOTIENT_PUSH_RELAY_URL must be an HTTPS address");
// Set by .github/workflows/publish.yml. Other builds have no channel, so they never update themselves.
const updateChannel = process.env.QUOTIENT_UPDATE_CHANNEL?.trim() || null;
if (updateChannel !== null && !["release", "preview"].includes(updateChannel))
  throw new Error("QUOTIENT_UPDATE_CHANNEL must be release or preview");
const versionCode = Number(process.env.QUOTIENT_ANDROID_VERSION_CODE?.trim() || 1);
if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > 2_100_000_000)
  throw new Error("QUOTIENT_ANDROID_VERSION_CODE must be a valid Android version code");
const config: ExpoConfig = {
  name: variant === "production" ? "Quotient" : `Quotient ${variant}`,
  slug: "quotient",
  platforms: ["android"],
  scheme: `quotient${suffix.replace(".", "-")}`,
  version: process.env.QUOTIENT_APP_VERSION?.trim() || "0.0.1",
  runtimeVersion: { policy: "appVersion" },
  orientation: "portrait",
  icon: "../../assets/quotient.png",
  userInterfaceStyle: "automatic",
  updates: { enabled: false },
  android: {
    versionCode,
    package: `dev.quotient.app${suffix}`,
    ...(googleServicesFile ? { googleServicesFile } : {}),
    icon: "../../assets/quotient.png",
    adaptiveIcon: { foregroundImage: "../../assets/quotient.png", backgroundColor: "#171b24" },
    predictiveBackGestureEnabled: true,
    blockedPermissions: ["android.permission.ACTIVITY_RECOGNITION"],
  },
  plugins: [
    "expo-asset",
    "expo-secure-store",
    "expo-sqlite",
    "expo-web-browser",
    [
      "expo-font",
      {
        android: {
          fonts: [
            {
              fontFamily: "DMSans-Regular",
              fontDefinitions: [
                {
                  path: "@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf",
                  weight: 400,
                },
              ],
            },
            {
              fontFamily: "DMSans-Medium",
              fontDefinitions: [
                { path: "@expo-google-fonts/dm-sans/500Medium/DMSans_500Medium.ttf", weight: 500 },
              ],
            },
            {
              fontFamily: "DMSans-Bold",
              fontDefinitions: [
                { path: "@expo-google-fonts/dm-sans/700Bold/DMSans_700Bold.ttf", weight: 700 },
              ],
            },
            {
              fontFamily: "MesloLGS-NF-Regular",
              fontDefinitions: [
                { path: "./assets/fonts/MesloLGS-NF-Regular.ttf", weight: 400 },
                { path: "./assets/fonts/MesloLGS-NF-Bold.ttf", weight: 700 },
              ],
            },
          ],
        },
      },
    ],
    [
      "expo-sharing",
      {
        ios: { enabled: false },
        android: { enabled: true, singleShareMimeTypes: ["*/*"], multipleShareMimeTypes: ["*/*"] },
      },
    ],
    ["expo-notifications", { icon: "./assets/android-notification-icon.png", color: "#171b24" }],
    [
      "expo-quick-actions",
      {
        androidIcons: {
          shortcut_icon: {
            foregroundImage: "../../assets/quotient.png",
            backgroundColor: "#171b24",
          },
        },
      },
    ],
    [
      "expo-audio",
      {
        microphonePermission,
        recordAudioAndroid: true,
        enableBackgroundPlayback: true,
        enableBackgroundRecording: false,
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission: "Allow Quotient to scan pairing QR codes and capture attachments.",
        microphonePermission,
        barcodeScannerEnabled: true,
        recordAudioAndroid: true,
      },
    ],
    ["expo-image-picker", { photosPermission: false, microphonePermission }],
    [
      "expo-splash-screen",
      {
        backgroundColor: "#ffffff",
        dark: { backgroundColor: "#171b24" },
        image: "../../assets/quotient.png",
        imageWidth: 160,
      },
    ],
    [
      "expo-build-properties",
      {
        android: { minSdkVersion: 24, extraProguardRules: "-dontwarn kotlin.MustUseReturnValues" },
      },
    ],
    ["expo-sensors", { motionPermission: false }],
    "./plugins/withAndroidNetworkSecurityConfig.cjs",
    "./plugins/withAndroidGradleHeap.cjs",
    "./plugins/withAndroidInputBackground.cjs",
    "./plugins/withAndroidModernPopupMenu.cjs",
    "./plugins/withAndroidModernAlertDialog.cjs",
    "./plugins/withAndroidPredictiveBackCompat.cjs",
    "./plugins/withAndroidWindowDisplayMetrics.cjs",
    "./plugins/withAndroidTabletOrientation.cjs",
    "./plugins/withAndroidFreshLaunchIntent.cjs",
  ],
  extra: {
    appVariant: variant,
    updateChannel,
    privateAndroidPush: Boolean(googleServicesFile),
    pushRelayUrl: relayUrl,
    relay: { url: null },
    clerk: { publishableKey: null, jwtTemplate: null },
    observability: { tracesUrl: null, tracesDataset: null, tracesToken: null },
  },
  experiments: { reactCompiler: true },
};
export default config;
