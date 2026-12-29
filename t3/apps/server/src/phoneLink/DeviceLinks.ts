// Devices: the server side of pairing phones and computers, over the encrypted link in `host.ts`.
// A pairing text is a password. It is never logged or stored, only returned to its caller.
import {
  type AuthEnvironmentScope,
  AuthSessionId,
  AuthStandardClientScopes,
  DEVICE_LINK_PAIRING_LABEL,
  type DeviceAccess,
  type DeviceEndpoint,
  DeviceLinkError,
  type DeviceLinkInvitation,
  type DeviceLinkStatus,
  type DeviceLinkUnavailable,
  managedCapabilityDenial,
  type ManagedPolicySummary,
  mcpClientScopes,
  type QuotientEnvironmentsChange,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpServer from "effect/http/HttpServer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a path join for the plain link module.
import * as NodePath from "node:path";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { peerLinkPairingSubject } from "../persistence/AuthPairingLinks.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import type { CoreEnvironments } from "./corePairing.ts";
import { type DeviceCaller, DeviceLinkHost, type DeviceLinkHostOptions } from "./host.ts";
import { setDeviceLinkInterceptor } from "./intercept.ts";
import { PairedComputers, type PairedComputersShape } from "./pairedComputers.ts";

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

export class DeviceLinks extends Context.Service<
  DeviceLinks,
  {
    /** As this client may see it: one that came through another computer sees no computers. */
    readonly changes: (caller: DeviceCaller) => Stream.Stream<DeviceLinkStatus>;
    /** What `changes` would say now. */
    readonly status: (caller: DeviceCaller) => Effect.Effect<DeviceLinkStatus>;
    /** The pairing code gets the standard scopes the caller itself holds. */
    readonly createInvitation: (
      callerScopes: ReadonlyArray<AuthEnvironmentScope>,
    ) => Effect.Effect<DeviceLinkInvitation, DeviceLinkError>;
    readonly cancelInvitation: (id: string) => Effect.Effect<void, DeviceLinkError>;
    /** With `allow`, the other computer may use this one with the standard scopes the caller holds. */
    readonly joinDevice: (
      input: { readonly text: string; readonly allow: boolean },
      caller: DeviceCaller,
    ) => Effect.Effect<DeviceAccess, DeviceLinkError>;
    /** Any client may open the paired computers, with no more than its own scopes. */
    readonly openDevice: (
      address: string,
      caller: DeviceCaller,
    ) => Effect.Effect<DeviceAccess, DeviceLinkError>;
    /** The path is the caller's own, and ends with its session. */
    readonly resolveDeviceEndpoint: (
      address: string,
      caller: DeviceCaller,
    ) => Effect.Effect<DeviceEndpoint, DeviceLinkError>;
    readonly setDeviceAllowed: (
      address: string,
      allowed: boolean,
    ) => Effect.Effect<void, DeviceLinkError>;
    readonly removeDevice: (address: string) => Effect.Effect<void, DeviceLinkError>;
    readonly stopDeviceTask: (id: string) => Effect.Effect<void, DeviceLinkError>;
    readonly setRelayUrl: (relayUrl: string | null) => Effect.Effect<void, DeviceLinkError>;
    /** For this server's own environment links. No client is given this. */
    readonly computers: PairedComputersShape;
  }
>()("quotient-t3/phoneLink/DeviceLinks") {}

const failure = (cause: unknown) =>
  new DeviceLinkError({ detail: cause instanceof Error ? cause.message : String(cause) });

const standard = (scopes: ReadonlyArray<string>) =>
  AuthStandardClientScopes.filter((scope) => scopes.includes(scope));

/** What the host needs of this server to let paired computers link to it, and to end that. */
export const linkIssuing = (
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  authSessions: AuthSessions.AuthSessionRepository["Service"],
  policy: ManagedPolicySummary | undefined,
  runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
) =>
  ({
    ...(managedCapabilityDenial(policy, "linkedEnvironments") !== undefined
      ? {}
      : {
          // Only this device can use it, over the link and under the permission it has now.
          issueLinkCode: (access, holder) =>
            runPromise(
              auth
                .createPairingLink({
                  scopes: mcpClientScopes(access),
                  subject: peerLinkPairingSubject(access, holder),
                  label: DEVICE_LINK_PAIRING_LABEL,
                })
                .pipe(Effect.map((code) => code.credential)),
            ),
        }),
    sessionState: (id) =>
      runPromise(
        Effect.gen(function* () {
          const found = yield* authSessions.getById({ sessionId: AuthSessionId.make(id) });
          if (Option.isNone(found)) return "gone";
          if (found.value.revokedAt !== null) return "ended";
          return DateTime.isGreaterThan(found.value.expiresAt, yield* DateTime.now)
            ? "active"
            : "gone";
        }),
      ),
    // Tries each one before it fails for any.
    revokeSessions: (ids) =>
      runPromise(
        Effect.forEach(ids, (id) => Effect.exit(auth.revokeClient(AuthSessionId.make(id)))).pipe(
          Effect.flatMap((exits) => Effect.forEach(exits, (exit) => exit, { discard: true })),
        ),
      ),
  }) satisfies Partial<DeviceLinkHostOptions>;

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const environment = yield* HostProcess.Environment;
  const server = yield* HttpServer.HttpServer;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sessions = yield* SessionStore.SessionStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);

  const address = server.address;
  const listening = typeof address !== "string" && "port" in address ? address : undefined;
  const descriptor = yield* auth.getDescriptor();
  const unavailable: DeviceLinkUnavailable | null = !ManagedLimits.allowsRemoteClients(policy)
    ? "policy"
    : descriptor.policy === "unsafe-no-auth"
      ? "no-auth"
      : null;
  const environmentDescriptor = yield* serverEnvironment.getDescriptor;

  // The core is reached through the Quotient provider instance, while one is enabled.
  const core = async (): Promise<CoreEnvironments | undefined> => {
    const instances = await runPromise(providerInstances.listInstances);
    const instance = instances.find(
      (entry) =>
        entry.enabled &&
        entry.readQuotientEnvironments !== undefined &&
        entry.updateQuotientEnvironments !== undefined,
    );
    if (instance === undefined) return undefined;
    const read = instance.readQuotientEnvironments!;
    const update = instance.updateQuotientEnvironments!;
    const run = <A>(effect: Effect.Effect<A, { readonly detail: string }>) =>
      runPromise(
        effect.pipe(Effect.mapError((error) => new Error(error.detail))),
      );
    return {
      read: () => run(read()),
      update: (change: QuotientEnvironmentsChange) => run(update(change)),
    };
  };

  const host = new DeviceLinkHost({
    directory: NodePath.join(config.stateDir, "phone-link"),
    name: environmentDescriptor.label,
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
    environmentId: environmentDescriptor.environmentId,
    issueCode: (scopes) =>
      runPromise(
        auth
          .createPairingLink({
            scopes: AuthStandardClientScopes.filter((scope) => scopes.includes(scope)),
            ttl: Duration.minutes(5),
            label: DEVICE_LINK_PAIRING_LABEL,
          })
          .pipe(Effect.map((code) => code.credential)),
      ),
    ...linkIssuing(auth, authSessions, policy.summary, runPromise),
    core,
    watchSession: (sessionId, proofKeyThumbprint, invalid) => {
      // Ends when the session is revoked or expires; one that is already gone ends at once.
      const fiber = runFork(
        sessions.awaitInvalidation(AuthSessionId.make(sessionId), proofKeyThumbprint).pipe(
          Effect.ignore,
          Effect.andThen(Effect.sync(invalid)),
        ),
      );
      return () => {
        runFork(Fiber.interrupt(fiber));
      };
    },
  });
  setDeviceLinkInterceptor(host);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      setDeviceLinkInterceptor(undefined);
      host.close();
    }),
  );
  // A standby server must not take the relay connection from the one that still serves.
  yield* forkParked(Effect.sync(() => host.start()));

  const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: failure });
  const promise = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: failure });

  return DeviceLinks.of({
    status: (caller) => Effect.sync(() => host.statusFor(caller)),
    changes: (caller) =>
      Stream.callback<DeviceLinkStatus>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const unsubscribe = host.subscribe(() =>
            Queue.offerUnsafe(queue, host.statusFor(caller)),
          );
          Queue.offerUnsafe(queue, host.statusFor(caller));
          return unsubscribe;
        }),
        (unsubscribe) => Effect.sync(() => void unsubscribe()),
      ),
    ).pipe(Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right))),
    createInvitation: Effect.fn("DeviceLinks.createInvitation")(function* (callerScopes) {
      const scopes = standard(callerScopes);
      if (scopes.length === 0) {
        return yield* new DeviceLinkError({ detail: "This session cannot grant any access." });
      }
      const code = yield* auth
        .createPairingLink({
          scopes,
          ttl: Duration.minutes(10),
          label: DEVICE_LINK_PAIRING_LABEL,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ManagedPolicyRefusedError"
              ? failure(error)
              : new DeviceLinkError({ detail: "Could not create a pairing code." }),
          ),
        );
      const discard = () => {
        runFork(auth.revokePairingLink(code.id).pipe(Effect.ignore));
      };
      const invitation = yield* promise(() => host.createInvitation(discard, scopes));
      return {
        id: invitation.id,
        text: formatDevicePairing({ link: invitation.link, token: code.credential }),
        expiresAt: invitation.expiresAt,
      };
    }),
    cancelInvitation: (id) => attempt(() => host.cancelInvitation(id)),
    joinDevice: ({ text, allow }, caller) =>
      promise(() => host.joinDevice(text, allow, { ...caller, scopes: standard(caller.scopes) })),
    openDevice: (address, caller) => promise(() => host.openDevice(address, caller)),
    resolveDeviceEndpoint: (address, caller) =>
      promise(() => host.resolveEndpoint(address, caller)),
    setDeviceAllowed: (address, allowed) => promise(() => host.setAllowed(address, allowed)),
    removeDevice: (address) => promise(() => host.removeDevice(address)),
    stopDeviceTask: (id) => promise(() => host.stopTask(id)),
    setRelayUrl: (relayUrl) => attempt(() => host.setRelayUrl(relayUrl)),
    computers: host.computers,
  });
});

export const layer = Layer.effect(DeviceLinks, make);

/** For the environment links, which also run where there are no device links. */
export const layerPairedComputers = Layer.effect(
  PairedComputers,
  Effect.serviceOption(DeviceLinks).pipe(
    Effect.map((links) => (Option.isSome(links) ? links.value.computers : undefined)),
  ),
);
