// "Pair a phone": the server side of the QR code, over the encrypted link in `host.ts`.
// The pairing text is a password. It is never logged or stored, only returned to its caller.
import {
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
  PHONE_LINK_PAIRING_LABEL,
  PhoneLinkError,
  type PhoneLinkInvitation,
  type PhoneLinkStatus,
  type PhoneLinkUnavailable,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpServer from "effect/http/HttpServer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a path join for the plain link module.
import * as NodePath from "node:path";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { forkParked } from "../serverActivation.ts";
import { PhoneLinkHost } from "./host.ts";

declare const __QUOTIENT_BUILD_LINK_RELAY_URL__: string | undefined;

/** The relay from the environment, else the one this build was made with. */
export function defaultRelayUrl(environment: NodeJS.ProcessEnv): string | undefined {
  const built =
    typeof __QUOTIENT_BUILD_LINK_RELAY_URL__ === "string" ? __QUOTIENT_BUILD_LINK_RELAY_URL__ : "";
  return (
    environment.QUOTIENT_LINK_RELAY_URL?.trim() ||
    environment.QUOTIENT_PUSH_RELAY_URL?.trim() ||
    built ||
    undefined
  );
}

export class PhoneLinks extends Context.Service<
  PhoneLinks,
  {
    readonly changes: Stream.Stream<PhoneLinkStatus>;
    /** The pairing code gets the standard scopes the caller itself holds. */
    readonly createInvitation: (
      callerScopes: ReadonlyArray<AuthEnvironmentScope>,
    ) => Effect.Effect<PhoneLinkInvitation, PhoneLinkError>;
    readonly cancelInvitation: (id: string) => Effect.Effect<void, PhoneLinkError>;
    readonly removePhone: (address: string) => Effect.Effect<void, PhoneLinkError>;
    readonly setRelayUrl: (relayUrl: string | null) => Effect.Effect<void, PhoneLinkError>;
  }
>()("quotient-t3/phoneLink/PhoneLinks") {}

const failure = (cause: unknown) =>
  new PhoneLinkError({ detail: cause instanceof Error ? cause.message : String(cause) });

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const environment = yield* HostProcess.Environment;
  const server = yield* HttpServer.HttpServer;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const address = server.address;
  const listening = typeof address !== "string" && "port" in address ? address : undefined;
  const descriptor = yield* auth.getDescriptor();
  const unavailable: PhoneLinkUnavailable | null = !ManagedLimits.allowsRemoteClients(policy)
    ? "policy"
    : descriptor.policy === "unsafe-no-auth"
      ? "no-auth"
      : null;
  const host = new PhoneLinkHost({
    directory: NodePath.join(config.stateDir, "phone-link"),
    name: (yield* serverEnvironment.getDescriptor).label,
    target: {
      // A server bound to one address is reached there; any other also answers on loopback.
      host:
        listening === undefined || NetAddress.isUnspecified(listening.address)
          ? "127.0.0.1"
          : NetAddress.formatIp(listening.address),
      port: listening?.port ?? config.port,
    },
    defaultRelayUrl: defaultRelayUrl(environment),
    unavailable,
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => host.close()));
  // A standby server must not take the relay connection from the one that still serves.
  yield* forkParked(Effect.sync(() => host.start()));

  const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: failure });

  return PhoneLinks.of({
    changes: Stream.callback<PhoneLinkStatus>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const unsubscribe = host.subscribe(() => Queue.offerUnsafe(queue, host.status()));
          Queue.offerUnsafe(queue, host.status());
          return unsubscribe;
        }),
        (unsubscribe) => Effect.sync(() => void unsubscribe()),
      ),
    ).pipe(Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right))),
    createInvitation: Effect.fn("PhoneLinks.createInvitation")(function* (callerScopes) {
      const scopes = AuthStandardClientScopes.filter((scope) => callerScopes.includes(scope));
      if (scopes.length === 0) {
        return yield* new PhoneLinkError({ detail: "This session cannot grant any access." });
      }
      const code = yield* auth
        .createPairingLink({
          scopes,
          ttl: Duration.minutes(10),
          label: PHONE_LINK_PAIRING_LABEL,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ManagedPolicyRefusedError"
              ? failure(error)
              : new PhoneLinkError({ detail: "Could not create a pairing code." }),
          ),
        );
      const discard = () => {
        runFork(auth.revokePairingLink(code.id).pipe(Effect.ignore));
      };
      const invitation = yield* Effect.tryPromise({
        try: () => host.createInvitation(discard),
        catch: failure,
      });
      return {
        id: invitation.id,
        text: formatDevicePairing({ link: invitation.link, token: code.credential }),
        expiresAt: invitation.expiresAt,
      };
    }),
    cancelInvitation: (id) => attempt(() => host.cancelInvitation(id)),
    removePhone: (address) => attempt(() => host.removePhone(address)),
    setRelayUrl: (relayUrl) => attempt(() => host.setRelayUrl(relayUrl)),
  });
});

export const layer = Layer.effect(PhoneLinks, make);
