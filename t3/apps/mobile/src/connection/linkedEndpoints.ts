import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
} from "@t3tools/client-runtime/connection";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import type { ClientCapabilities } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";

import { openLink, withLinkPort, type QuotientLinkNative } from "./quotientLink";

/** How long a connect waits for the encrypted channel before it reports the computer away. */
export const LINK_CHANNEL_WAIT_MS = 10_000;

type LinkedEndpointsService = (typeof ClientCapabilities.LinkedEndpoints)["Service"];

/** Asks the link for its port before every connect: it can change between launches. */
export function makeLinkedEndpoints(
  native: QuotientLinkNative | null,
  waitMs: number = LINK_CHANNEL_WAIT_MS,
): LinkedEndpointsService {
  return {
    resolve: ({ link, httpBaseUrl, wsBaseUrl }) =>
      Effect.promise(() => openLink(native, link, waitMs)).pipe(
        Effect.flatMap(
          (result): Effect.Effect<{ httpBaseUrl: string; wsBaseUrl: string }, ConnectionAttemptError> => {
            if (result.ok) {
              return Effect.succeed({
                httpBaseUrl: withLinkPort(httpBaseUrl, result.port),
                wsBaseUrl: withLinkPort(wsBaseUrl, result.port),
              });
            }
            switch (result.reason) {
              case "unavailable":
                return Effect.fail(
                  new ConnectionBlockedError({
                    reason: "unsupported",
                    hop: "device",
                    ...translatableDetail(
                      msg("Update this app to reach this computer through its encrypted link."),
                    ),
                  }),
                );
              case "unknown":
                return Effect.fail(
                  new ConnectionBlockedError({
                    reason: "configuration",
                    hop: "device",
                    ...translatableDetail(
                      msg(
                        "This phone is no longer paired with this computer. Remove it here, then scan its QR code again.",
                      ),
                    ),
                  }),
                );
              case "offline":
                return Effect.fail(
                  new ConnectionTransientError({
                    reason: "remote-unavailable",
                    via: "relay",
                    ...translatableDetail(
                      msg(
                        "The computer did not answer through the relay. It may be off, asleep or offline.",
                      ),
                    ),
                  }),
                );
              case "failed":
                return Effect.fail(
                  result.code === "ERR_LINK_STORAGE"
                    ? new ConnectionBlockedError({
                        reason: "configuration",
                        hop: "device",
                        ...translatableDetail(
                          msg("This phone could not read its saved pairings. Restart the app and try again."),
                        ),
                      })
                    : new ConnectionTransientError({
                        reason: "relay-unavailable",
                        via: "relay",
                        ...translatableDetail(
                          msg("The relay cannot be reached. Check this phone's internet connection."),
                        ),
                      }),
                );
            }
          },
        ),
      ),
  };
}
