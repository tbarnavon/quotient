import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";

interface AndroidAgentNotifications {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  configurePrivatePush?(environment: string, scheme: string | null): void;
  relayPushRegistrations?(): Record<string, { senderId: string; deviceId: string }>;
  setRelayPushRegistration?(environment: string, sender: string | null, device: string | null, key: string | null): void;
  setPushAnswers?(environment: string, url: string | null, key: string | null): void;
  openLiveUpdateSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("T3AgentNotifications")
    : null;

export function supportsAndroidAgentNotifications(): boolean {
  return typeof native?.configure === "function" && typeof native?.clear === "function";
}

function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "quotient";
}

export function supportsPrivateAndroidPush(): boolean {
  return (
    Constants.expoConfig?.extra?.privateAndroidPush === true &&
    typeof native?.configurePrivatePush === "function"
  );
}

export const privatePushRelayUrl =
  native?.relayPushRegistrations && native.setRelayPushRegistration &&
  typeof Constants.expoConfig?.extra?.pushRelayUrl === "string"
    ? Constants.expoConfig.extra.pushRelayUrl as string
    : undefined;

export function relayPushRegistrations() {
  return native?.relayPushRegistrations?.() ?? {};
}

export function setRelayPushRegistration(
  environment: string,
  registration: { senderId: string; deviceId: string } | null,
  key: string | null,
) {
  native?.setRelayPushRegistration?.(
    environment, registration?.senderId ?? null, registration?.deviceId ?? null, key,
  );
}

export const supportsPushAnswers = typeof native?.setPushAnswers === "function";

/** Lets notifications answer this server without the app; null takes that away. */
export function setPushAnswers(
  environmentId: string,
  server: { readonly url: string; readonly key: string } | null,
): void {
  native?.setPushAnswers?.(environmentId, server?.url ?? null, server?.key ?? null);
}

export function configurePrivateAndroidPush(environmentId: string, enabled: boolean): void {
  native?.configurePrivatePush?.(environmentId, enabled ? appScheme() : null);
}

export function configureAndroidAgentNotifications(
  deviceId: string,
  userId: string,
  ongoingEnabled: boolean,
): void {
  native?.configure?.(deviceId, userId, appScheme(), ongoingEnabled);
}

export function showAndroidShowcaseAgentActivity(data: Record<string, string>): boolean {
  if (!native?.showShowcaseActivity) return false;
  native.showShowcaseActivity(appScheme(), data);
  return true;
}

export function clearAndroidAgentNotifications(): void {
  native?.clear?.();
}

export function setAndroidThreadOnScreen(path: string | null): void {
  native?.setThreadOnScreen?.(path);
}

export function supportsAndroidLiveUpdateSettings(): boolean {
  return Platform.OS === "android" && Number(Platform.Version) >= 36;
}

export async function openAndroidLiveUpdateSettings(): Promise<void> {
  if (!native?.openLiveUpdateSettings?.()) {
    await Linking.openSettings();
  }
}
