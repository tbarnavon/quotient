// `t3 link-phone`: Settings → Sharing & access → Devices for a terminal. The invitation lives in
// the running server's memory, so this asks that server for it. Its text is a password: it goes to
// this command's output and nowhere else, so no error here carries a request or response.
import {
  AuthStandardClientScopes,
  type DeviceLinkStatus,
  EnvironmentHttpConflictError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, GlobalFlag } from "effect/cli";

import { renderTerminalQrCode } from "../startupAccess.ts";
import { baseDirFlag } from "./config.ts";
import {
  discoverPairTarget,
  layerPairAuth,
  makePairServerConfig,
  requireSameProtocol,
} from "./pair.ts";
import { serverClient } from "./runningServer.ts";

/** An invitation lasts ten minutes; the session has to outlive it to watch and cancel it. */
const SESSION_TTL = Duration.minutes(12);
/** The server itself waits up to 30 seconds for its relay. */
const REQUEST_TIMEOUT = Duration.seconds(45);
const POLL_INTERVAL = Duration.seconds(1);
const POLL_ATTEMPTS = 5;

export class LinkPhoneError extends Schema.TaggedError<LinkPhoneError>()("LinkPhoneError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const isConflict = Schema.is(EnvironmentHttpConflictError);

/** Keeps only what the server says on purpose: other failures may quote what was sent. */
const request = <A, E, R>(effect: Effect.Effect<A, E, R>, failed: string) =>
  effect.pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.mapError(
      (error) =>
        new LinkPhoneError({
          detail: isConflict(error) ? `${failed} ${error.message}` : failed,
        }),
    ),
  );

const unavailableReason = {
  policy: "This organization's policy does not allow remote clients.",
  "no-auth": "The server runs without authentication.",
} satisfies Record<NonNullable<DeviceLinkStatus["unavailable"]>, string>;

export const linkPhoneCommand = Command.make("link-phone", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Link a phone to a running Quotient server with a QR code."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = Option.getOrElse(yield* GlobalFlag.LogLevel, () => "Warn" as const);
      const explicitBaseDir = Option.getOrUndefined(flags.baseDir);
      const target = yield* discoverPairTarget(explicitBaseDir);
      yield* requireSameProtocol(target, explicitBaseDir, "link-phone");
      const config = yield* makePairServerConfig({ target, logLevel });

      yield* Effect.gen(function* () {
        const client = yield* serverClient(
          target.state.origin,
          AuthStandardClientScopes,
          SESSION_TTL,
        );
        const readStatus = request(
          client.auth.deviceLinkStatus({ headers: {} }),
          "Could not ask the running server about linked devices.",
        );
        const { unavailable } = yield* readStatus;
        if (unavailable !== null) {
          return yield* new LinkPhoneError({
            detail: `Linking a phone is not available. ${unavailableReason[unavailable]}`,
          });
        }

        let linked = false;
        // Released before the session, so Ctrl+C can still cancel with it.
        const invitation = yield* Effect.acquireRelease(
          request(
            client.auth.createDeviceInvitation({ headers: {} }),
            "Could not create a link invitation.",
          ),
          ({ id }) =>
            linked
              ? Effect.void
              : request(
                  client.auth.cancelDeviceInvitation({ headers: {}, payload: { id } }),
                  "Could not cancel the invitation; it expires by itself.",
                ).pipe(Effect.catch((error) => Console.error(error.message))),
          // Creating can wait long for the relay; Ctrl+C must still work then.
          { interruptible: true },
        );

        yield* Console.log(
          [
            renderTerminalQrCode(invitation.text, 4, true),
            "",
            invitation.text,
            "",
            `Expires: ${DateTime.formatIso(DateTime.makeUnsafe(invitation.expiresAt))}`,
            "In the phone app, open Add Environment and scan the code.",
            "Terminal open on that same phone? Copy the text above and tap Paste link instead.",
            "Waiting for the phone. Press Ctrl+C to cancel.",
          ].join("\n"),
        );

        let failures = 0;
        while (true) {
          const read = yield* Effect.result(readStatus);
          if (read._tag === "Failure") {
            failures += 1;
            if (failures >= POLL_ATTEMPTS) return yield* read.failure;
          } else {
            failures = 0;
            const status = read.success;
            if (status.paired?.invitationId === invitation.id) {
              linked = true;
              return yield* Console.log(`Linked ${status.paired.name || "a device"}.`);
            }
            const expired = (yield* Clock.currentTimeMillis) >= invitation.expiresAt;
            if (expired || status.invitation?.id !== invitation.id) {
              return yield* new LinkPhoneError({
                detail: expired
                  ? "The invitation expired before a phone linked. Run the command again."
                  : "The invitation was cancelled or replaced. Run the command again.",
              });
            }
          }
          yield* Effect.sleep(POLL_INTERVAL);
        }
      }).pipe(Effect.scoped, Effect.provide(layerPairAuth(config)));
    }),
  ),
);
