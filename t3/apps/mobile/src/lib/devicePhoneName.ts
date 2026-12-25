import * as Device from "expo-device";

/** How the computer lists this phone after pairing. */
export function devicePhoneName(): string {
  const name = Device.deviceName?.trim() || Device.modelName?.trim();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- a name the computer shows, not UI copy
  return name || "Phone";
}
