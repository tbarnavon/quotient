import { msg, mSource } from "gt-react-native";

import type { DevicePairingFailure } from "../../connection/quotientLink";
import type { MessageResolver } from "../../i18n/messages";

/** What to tell the user after a device QR code did not connect; null when a dialog already did. */
export function devicePairingFailureText(
  failure: DevicePairingFailure,
  resolve: MessageResolver = mSource,
): string | null {
  switch (failure.kind) {
    case "unavailable":
      return resolve(
        msg(
          "This version of the app cannot pair through the relay. Update the app, or connect with an address instead.",
        ),
      );
    case "redeem":
      return failure.message;
    case "link":
      switch (failure.code) {
        case "ERR_LINK_INVALID":
          return resolve(
            msg(
              "This QR code is damaged or not meant for this app. Show a new one on the computer and scan it again.",
            ),
          );
        case "ERR_LINK_REFUSED":
          return resolve(
            msg(
              "The computer turned the pairing down: the QR code expired or was already used, or the computer is offline. Show a new QR code and try again.",
            ),
          );
        case "ERR_LINK_TIMEOUT":
          return resolve(
            msg(
              "The computer did not answer in time. Check that it is on and online, then show a new QR code and try again.",
            ),
          );
        case "ERR_LINK_RELAY":
          return resolve(
            msg("The relay cannot be reached. Check this phone's internet connection and try again."),
          );
        case "ERR_LINK_UNKNOWN":
          return resolve(
            msg("This phone is not paired with that computer anymore. Scan a new QR code."),
          );
        case "ERR_LINK_STORAGE":
          return resolve(
            msg("This phone could not save the pairing. Restart the app and try again."),
          );
        case null:
          return resolve(
            msg("Pairing failed. Show a new QR code on the computer and try again."),
          );
      }
  }
}
