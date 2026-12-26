// The desktop app's own encrypted link, held by its main process. It needs no server here, so
// other computers can be added while the local environment is off.
import {
  connectionRouteId,
  connectionRoutes,
  type ConnectionCatalogEntry,
  type DeviceLinkNative,
  entryLinkAddresses,
  forgetLink,
  type LinkedEndpointTexts,
  linkInUse,
  routeEntry,
} from "@t3tools/client-runtime/connection";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import type {
  DesktopDeviceLinkBridge,
  DesktopDeviceLinkResult,
  EnvironmentId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

function unwrap<A>(result: DesktopDeviceLinkResult<A>): A {
  if (result.ok) return result.value;
  throw Object.assign(new Error("The encrypted link failed."), { code: result.code });
}

export function makeDesktopLink(bridge: DesktopDeviceLinkBridge): DeviceLinkNative {
  return {
    // The main process names this computer itself.
    pair: async (link) => unwrap(await bridge.pair(link)),
    open: async (address) => unwrap(await bridge.open(address)),
    forget: async (address) => void unwrap(await bridge.forget(address)),
    list: async () => [...unwrap(await bridge.list())],
    addListener: (_event, listener) => ({ remove: bridge.onChange(listener) }),
  };
}

/** Null in a browser. */
export function desktopLink(): DeviceLinkNative | null {
  const bridge = window.desktopBridge?.deviceLink;
  return bridge === undefined ? null : makeDesktopLink(bridge);
}

export const LINKED_ENDPOINT_TEXTS: LinkedEndpointTexts = {
  unavailable: translatableDetail(
    msg("This computer can only be reached from the Quotient desktop app that added it."),
  ),
  unknown: translatableDetail(
    msg(
      "This app is no longer paired with the other computer. Remove it here, then paste a new link.",
    ),
  ),
  offline: translatableDetail(
    msg("The other computer did not answer through the relay. It may be off, asleep or offline."),
  ),
  storage: translatableDetail(
    msg(
      "The saved pairings could not be read from this computer's secure storage. Unlock the system keychain, then try again.",
    ),
  ),
  relay: translatableDetail(
    msg("The relay cannot be reached. Check this computer's internet connection."),
  ),
};

/** What is saved once an environment, or one route of it, is gone. */
function* savedWithout(
  entries: Iterable<ConnectionCatalogEntry>,
  removed: { readonly environmentId: EnvironmentId; readonly routeId?: string },
): Iterable<ConnectionCatalogEntry> {
  for (const entry of entries) {
    if (entry.target.environmentId !== removed.environmentId) {
      yield entry;
    } else if (removed.routeId !== undefined) {
      for (const route of connectionRoutes(entry)) {
        if (connectionRouteId(route.target) !== removed.routeId) yield routeEntry(entry, route);
      }
    }
  }
}

/**
 * After an environment or one of its routes was removed: forgets the link peers only it used.
 * `removed` is what is gone, as it was saved. The other computer lists this app until it is
 * removed there too.
 */
export async function forgetRemovedLinks(
  native: DeviceLinkNative | null,
  removed: {
    readonly entry: Pick<ConnectionCatalogEntry, "target" | "profile" | "alternateRoutes">;
    /** The one route that was removed; without it, the whole environment was. */
    readonly routeId?: string;
  },
  saved: Iterable<ConnectionCatalogEntry>,
): Promise<void> {
  if (native === null) return;
  const { entry, routeId } = removed;
  const { environmentId } = entry.target;
  const remaining = [
    ...savedWithout(saved, { environmentId, ...(routeId === undefined ? {} : { routeId }) }),
  ];
  for (const address of entryLinkAddresses(entry)) {
    // Left over after a failure, it is an unused pairing and stops nothing.
    if (!linkInUse(address, remaining)) await forgetLink(native, address).catch(() => undefined);
  }
}
