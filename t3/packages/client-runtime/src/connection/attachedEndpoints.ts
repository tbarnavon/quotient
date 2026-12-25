import { DEVICE_LINK_PATH_PREFIX, type EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { normalizeHttpBaseUrl } from "../environment/endpoint.ts";
import type { ConnectionAttemptError } from "./model.ts";

/**
 * How to reach a computer through another environment (`BearerConnectionProfile.via`). The
 * resolver asks this before every connect. It is a slot, filled once the registry runs, because
 * the answer comes from a live connection and the registry itself needs the resolver.
 */
export class AttachedEndpoints extends Context.Service<
  AttachedEndpoints,
  {
    resolve:
      | ((input: {
          readonly via: EnvironmentId;
          readonly link: string;
        }) => Effect.Effect<
          { readonly httpBaseUrl: string; readonly wsBaseUrl: string },
          ConnectionAttemptError
        >)
      | undefined;
  }
>()("@t3tools/client-runtime/connection/attachedEndpoints/AttachedEndpoints") {}

export const layer = Layer.sync(AttachedEndpoints, () =>
  AttachedEndpoints.of({ resolve: undefined }),
);

/** The paired computer's base URL on the server it is reached through, or null for a bad path. */
export function deviceEndpointBaseUrl(viaHttpBaseUrl: string, path: string): string | null {
  if (
    !path.startsWith(DEVICE_LINK_PATH_PREFIX) ||
    !path.endsWith("/") ||
    path.length <= DEVICE_LINK_PATH_PREFIX.length + 1 ||
    /[?#\\]|\/\.{1,2}\/|\/\//.test(path)
  ) {
    return null;
  }
  try {
    const url = new URL(path, normalizeHttpBaseUrl(viaHttpBaseUrl));
    return url.pathname === path ? url.toString() : null;
  } catch {
    return null;
  }
}

/** What a paired computer's profile saves: the same place without the secret. */
export function deviceSavedBaseUrl(viaHttpBaseUrl: string): string {
  return new URL(DEVICE_LINK_PATH_PREFIX, viaHttpBaseUrl).toString();
}
