import { createDeviceLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/deviceLink";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";

/** Devices: phones and computers paired through the encrypted relay. */
export const deviceLinkEnvironment = createDeviceLinkEnvironmentAtoms(connectionAtomRuntime);

/** This client's own server, which reaches paired computers for it, or null without one. */
export function readPrimaryServer(): {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
} | null {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  return entry?.target._tag === "PrimaryConnectionTarget"
    ? { environmentId, httpBaseUrl: entry.target.httpBaseUrl }
    : null;
}
