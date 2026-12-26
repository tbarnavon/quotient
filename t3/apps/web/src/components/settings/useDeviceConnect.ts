import { linkInUse } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";

import { environmentCatalog } from "../../connection/catalog";
import { desktopLink } from "../../connection/desktopLink";
import {
  connectDevice,
  type DeviceConnectOutcome,
  type DeviceConnectRequest,
} from "../../connection/devicePairing";
import { connectPairing } from "../../connection/onboarding";
import { appAtomRegistry } from "../../rpc/atomRegistry";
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
  ): Promise<DeviceConnectOutcome> => {
    const native = desktopLink();
    return connectDevice(
      request,
      readPrimaryServer(),
      { join, open, register },
      confirmKnown,
      native === null
        ? null
        : {
            native,
            inUse: (address) =>
              linkInUse(
                address,
                appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.values(),
              ),
          },
    );
  };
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
      case "LinkFailed":
        switch (outcome.code) {
          case "ERR_LINK_INVALID":
            return gt`This link is incomplete or was changed. Copy it again on the other computer.`;
          case "ERR_LINK_REFUSED":
            return gt`The other computer turned this link down. The link may have expired or been used already, or that computer is offline. Create a new link there and try again.`;
          case "ERR_LINK_TIMEOUT":
            return gt`The other computer did not answer in time. Check that it is on and online, then create a new link there and try again.`;
          case "ERR_LINK_RELAY":
            return gt`The relay cannot be reached. Check this computer's internet connection and try again.`;
          case "ERR_LINK_STORAGE":
            return gt`The pairing could not be saved in this computer's secure storage. Unlock or set up the system keychain, then try again.`;
          case "ERR_LINK_UNKNOWN":
          case null:
            return gt`Could not connect. Try again.`;
        }
        return null;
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
