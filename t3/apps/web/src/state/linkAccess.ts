import { linkBatchFailureLabel, linkWithMintedCode } from "@t3tools/client-runtime/link-batch";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Result from "effect/Result";
import { useMessages } from "gt-react";

import type { LinkAccessIO } from "../components/settings/linkAccess.logic";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { mintPairingCodeOn } from "./peerPairingCode";
import { peerLinkEnvironment } from "./peerLinks";

/** The command's failure holds the request, and with it the code: keep it out of the console. */
const QUIET = { reportFailure: false, reportDefect: false };

/** Reading and setting the level of links, with this app's own sessions. */
export function useLinkAccessIO(): LinkAccessIO {
  const m = useMessages();
  return {
    read: async (from, to) => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        peerLinkEnvironment.list({ environmentId: from, input: {} }),
        { ...QUIET, refresh: true },
      );
      if (result._tag !== "Success") return { known: false };
      const link = result.value.links.find((entry) => entry.environmentId === to);
      return {
        known: true,
        access: link === undefined || link.status === "expired" ? null : link.access,
      };
    },
    set: async (from, to, access) => {
      const outcome = await linkWithMintedCode({
        machine: { environmentId: to.environmentId, label: to.label },
        access,
        mint: mintPairingCodeOn,
        link: async (input) => {
          const result = await runAtomCommand(
            appAtomRegistry,
            peerLinkEnvironment.link,
            { environmentId: from.environmentId, input },
            QUIET,
          );
          return result._tag === "Success"
            ? Result.succeed(result.value)
            : Result.fail(squashAtomCommandFailure(result));
        },
      });
      return outcome.kind === "linked"
        ? null
        : (outcome.detail ?? linkBatchFailureLabel(outcome.failure, m));
    },
  };
}
