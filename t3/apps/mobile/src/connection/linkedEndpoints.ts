import {
  LINK_CHANNEL_WAIT_MS,
  makeLinkedEndpoints as makeSharedLinkedEndpoints,
  type LinkedEndpointTexts,
} from "@t3tools/client-runtime/connection";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

import type { QuotientLinkNative } from "./quotientLink";

const TEXTS: LinkedEndpointTexts = {
  unavailable: translatableDetail(
    msg("Update this app to reach this computer through its encrypted link."),
  ),
  unknown: translatableDetail(
    msg(
      "This phone is no longer paired with this computer. Remove it here, then scan its QR code again.",
    ),
  ),
  offline: translatableDetail(
    msg("The computer did not answer through the relay. It may be off, asleep or offline."),
  ),
  storage: translatableDetail(
    msg("This phone could not read its saved pairings. Restart the app and try again."),
  ),
  relay: translatableDetail(
    msg("The relay cannot be reached. Check this phone's internet connection."),
  ),
};

/** Asks the link for its port before every connect: it can change between launches. */
export const makeLinkedEndpoints = (
  native: QuotientLinkNative | null,
  waitMs: number = LINK_CHANNEL_WAIT_MS,
) => makeSharedLinkedEndpoints(native, TEXTS, waitMs);
