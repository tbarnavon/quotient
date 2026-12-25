import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";

import {
  connectDevice,
  type DeviceConnectOutcome,
  type DeviceConnectRequest,
} from "../../connection/devicePairing";
import { connectPairing } from "../../connection/onboarding";
import { deviceLinkEnvironment, readPrimaryServer } from "../../state/deviceLink";
import { useAtomCommand } from "../../state/use-atom-command";

/** Pairs with, or opens, a computer through the encrypted relay and saves it here. */
export function useDeviceConnect() {
  const join = useAtomCommand(deviceLinkEnvironment.join, { reportFailure: false });
  const open = useAtomCommand(deviceLinkEnvironment.open, { reportFailure: false });
  const register = useAtomCommand(connectPairing, { reportFailure: false });
  return (
    request: DeviceConnectRequest,
    confirmKnown?: (environment: { readonly label: string }) => Promise<boolean>,
  ): Promise<DeviceConnectOutcome> =>
    connectDevice(request, readPrimaryServer(), { join, open, register }, confirmKnown);
}

/** What to tell the user about an outcome that was not a success, or null for none. */
export function useDeviceConnectProblem() {
  const gt = useGT();
  const messages = useMessages();
  return (outcome: DeviceConnectOutcome): string | null => {
    switch (outcome._tag) {
      case "Connected":
        return null;
      case "Invalid":
        switch (outcome.problem) {
          case "empty":
            return gt`Paste the link from the other computer.`;
          case "damaged":
            return gt`This link is incomplete or was changed. Copy it again on the other computer.`;
          case "not-a-link":
            return gt`This is not a pairing link. On the other computer, open Settings → Sharing & access → Devices, choose Add a device, and copy the link.`;
        }
        return null;
      case "NoPrimary":
        return gt`This only works in the Quotient desktop app, or in Quotient opened from a computer of your own.`;
      case "BadAddress":
        return gt`The other computer could not be reached. Update Quotient on both computers and try again.`;
      case "PairingFailed":
        if (isAtomCommandInterrupted(outcome.result)) return null;
        return (
          errorDisplayMessage(squashAtomCommandFailure(outcome.result), messages) ??
          gt`Could not connect. Try again.`
        );
      case "SaveFailed": {
        if (isAtomCommandInterrupted(outcome.result)) return null;
        const reason =
          errorDisplayMessage(squashAtomCommandFailure(outcome.result), messages) ??
          gt`Something went wrong.`;
        return gt`${{ name: outcome.name }} is paired, but could not be added here. ${{ reason }}`;
      }
    }
  };
}
