// Connecting to an environment also connects to the computers it is paired with: what its
// orchestrator can use, its user can open. Each is saved like any other environment, reached
// through the one that lists it, and leaves again when that pairing or environment does.
import { type DeviceLinkStatus, type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { deriveWsBaseUrl } from "../environment/endpoint.ts";
import { translatableDetail } from "../errors/translatable.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  type EnvironmentRpcInput,
  type EnvironmentUnaryRpcTag,
  requestInSession,
  RpcPermissionGuard,
  subscribe,
} from "../rpc/client.ts";
import {
  AttachedEndpoints,
  deviceEndpointBaseUrl,
  deviceSavedBaseUrl,
} from "./attachedEndpoints.ts";
import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import { ConnectionBlockedError, ConnectionTransientError } from "./model.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRouteId, connectionRoutes, isAttachedTarget } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";

/** How long a connect waits for the environment in between to be connected itself. */
const VIA_WAIT = "10 seconds";
const REQUEST_TIMEOUT = "20 seconds";
const ATTACH_TIMEOUT = "60 seconds";
const CHECK_EVERY = "30 seconds";
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 300_000;
/** A sign-in that is refused again right after a new one is not repeated in a loop. */
const AFTER_SUCCESS_MS = 60_000;

interface Computer {
  readonly address: string;
  readonly environmentId: EnvironmentId;
}

/** The computers of an environment that it can open right now. */
export function openableComputers(
  status: Pick<DeviceLinkStatus, "devices">,
): ReadonlyArray<Computer> {
  return status.devices.flatMap((device) =>
    device.kind === "computer" &&
    device.allowsThis === true &&
    device.connected &&
    device.environmentId !== null
      ? [{ address: device.address, environmentId: device.environmentId }]
      : [],
  );
}

const viaOf = (route: ConnectionRoute) => {
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.via !== undefined
    ? { via: profile.via, link: profile.link }
    : null;
};

/** The saved routes that lead through an environment. */
export function routesThrough(
  entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
  via: EnvironmentId,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly routeId: string;
  readonly link: string | undefined;
}> {
  return [...entries].flatMap(([environmentId, entry]) =>
    connectionRoutes(entry).flatMap((route) => {
      const through = viaOf(route);
      return through?.via === via
        ? [{ environmentId, routeId: connectionRouteId(route.target), link: through.link }]
        : [];
    }),
  );
}

/**
 * The routes through an environment that its device list no longer backs. A list that may be
 * incomplete ends nothing.
 */
export function endedRoutes(
  entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
  via: EnvironmentId,
  status: Pick<DeviceLinkStatus, "devices" | "error" | "unavailable">,
) {
  if (status.error !== null || status.unavailable !== null) return [];
  const listed = new Set(status.devices.map((device) => device.address));
  return routesThrough(entries, via).filter(
    (route) => route.link === undefined || !listed.has(route.link),
  );
}

/** A request the client makes by itself. The server still checks what its session may do. */
const ask = <TTag extends EnvironmentUnaryRpcTag>(tag: TTag, input: EnvironmentRpcInput<TTag>) =>
  Effect.gen(function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* SubscriptionRef.changes(supervisor.session).pipe(
      Stream.filter(Option.isSome),
      Stream.runHead,
      Effect.map(Option.flatten),
      Effect.timeoutOption(VIA_WAIT),
      Effect.map(Option.flatten),
    );
    const prepared = yield* SubscriptionRef.get(supervisor.prepared);
    if (Option.isNone(session) || Option.isNone(prepared)) {
      return yield* new ConnectionTransientError({
        reason: "endpoint-unavailable",
        ...translatableDetail(
          msg`Waiting for ${{ host: supervisor.target.label }}, which reaches this computer.`,
        ),
      });
    }
    const value = yield* requestInSession(session.value, tag, input).pipe(
      Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
      Effect.timeout(REQUEST_TIMEOUT),
    );
    return { value, httpBaseUrl: prepared.value.httpBaseUrl };
  });

const unanswered = (error: unknown) => {
  const tag =
    typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined;
  // The server's own words when it refused.
  const refused = tag === "DeviceLinkError" || tag === "EnvironmentAuthorizationError";
  const detail = refused && error instanceof Error ? error.message.trim() : "";
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    via: "relay",
    ...(detail.length > 0
      ? { detail }
      : translatableDetail(
          msg("The computer did not answer through the relay. It may be off, asleep or offline."),
        )),
  });
};

const badAddress = () =>
  new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg("This computer gave an address that cannot be used. Update Quotient on both computers."),
    ),
  });

/** Lets the resolver reach computers through other environments. */
export const provideEndpoints = Effect.fn("connection.attachedComputers.provideEndpoints")(
  function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const endpoints = yield* AttachedEndpoints;
    endpoints.resolve = ({ via, link }) =>
      registry.run(via, ask(WS_METHODS.serverResolveDeviceEndpoint, { address: link })).pipe(
        Effect.catchTags({
          EnvironmentNotRegisteredError: () =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "configuration",
                ...translatableDetail(
                  msg("The environment that reached this computer is no longer saved here."),
                ),
              }),
            ),
        }),
        Effect.mapError((error) =>
          error._tag === "ConnectionTransientError" || error._tag === "ConnectionBlockedError"
            ? error
            : unanswered(error),
        ),
        Effect.flatMap(({ value, httpBaseUrl }) => {
          const base = deviceEndpointBaseUrl(httpBaseUrl, value.path);
          return base === null
            ? Effect.fail(badAddress())
            : Effect.succeed({ httpBaseUrl: base, wsBaseUrl: deriveWsBaseUrl(base) });
        }),
      );
  },
);

/** The live device list of a directly connected environment; nothing for any other. */
const deviceStatus = Stream.unwrap(
  Effect.map(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) =>
    SubscriptionRef.changes(supervisor.session).pipe(
      Stream.switchMap(
        Option.match({
          onNone: () => Stream.empty,
          onSome: (session) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const config = yield* session.initialConfig;
                const prepared = yield* SubscriptionRef.get(supervisor.prepared);
                // One hop only: a computer reached through another lists none of its own.
                if (
                  config.environment.capabilities.deviceLink !== true ||
                  (Option.isSome(prepared) && isAttachedTarget(prepared.value.target))
                ) {
                  return Stream.empty;
                }
                return subscribe(WS_METHODS.subscribeDeviceLink, {});
              }).pipe(Effect.orElseSucceed(() => Stream.empty)),
            ).pipe(
              // Such as a session that may not see it. The next session asks again.
              Stream.catchCause(() => Stream.empty),
            ),
        }),
      ),
    ),
  ),
);

export const watch = Effect.fn("connection.attachedComputers.watch")(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
  const storage = yield* Persistence.ConnectionTargetStore;

  /** Not a removal by the user, so the computer comes back with its pairing. */
  const end = (route: { readonly environmentId: EnvironmentId; readonly routeId: string }) =>
    registry
      .removeRoute(route.environmentId, route.routeId, { forget: true })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove a computer that is no longer paired.", { error }),
        ),
      );

  const attach = (via: EnvironmentId, computer: Computer) =>
    registry.run(via, ask(WS_METHODS.serverOpenDevice, { address: computer.address })).pipe(
      Effect.flatMap(({ value, httpBaseUrl }) => {
        const host = deviceEndpointBaseUrl(httpBaseUrl, value.path);
        return host === null
          ? Effect.fail(badAddress())
          : onboarding.registerPairing({
              host,
              pairingCode: value.credential,
              link: computer.address,
              via,
              savedHttpBaseUrl: deviceSavedBaseUrl(httpBaseUrl),
              // It names itself: it must be who it said, and not one that is saved already.
              expectedEnvironmentId: computer.environmentId,
            });
      }),
      Effect.timeout(ATTACH_TIMEOUT),
    );

  const watchEnvironment = (via: EnvironmentId) =>
    Effect.suspend(() => {
      let computers: ReadonlyArray<Computer> = [];
      const attempts = new Map<string, { readonly failures: number; readonly next: number }>();

      const connect = Effect.fnUntraced(function* (fresh: boolean) {
        for (const computer of computers) {
          const entry = (yield* SubscriptionRef.get(registry.entries)).get(computer.environmentId);
          if (entry !== undefined) {
            const ours = connectionRoutes(entry).some((route) => {
              const through = viaOf(route);
              return through?.via === via && through.link === computer.address;
            });
            if (!ours) continue;
            const state = yield* registry
              .state(computer.environmentId)
              .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.undefined }));
            if (fresh && state?.phase === "backoff") {
              yield* registry.retryNow(computer.environmentId);
            }
            // Its sign-in ended there, as after its access was taken away and given back.
            if (state?.phase !== "blocked" || state.lastFailure?.reason !== "authentication") {
              continue;
            }
          } else if ((yield* storage.listRemoved).includes(computer.environmentId)) {
            continue;
          }
          const now = yield* Clock.currentTimeMillis;
          const attempt = attempts.get(computer.address);
          if (attempt !== undefined && now < attempt.next) continue;
          const failures = attempt?.failures ?? 0;
          yield* attach(via, computer).pipe(
            Effect.matchEffect({
              onSuccess: () =>
                Effect.sync(() => {
                  attempts.set(computer.address, { failures: 0, next: now + AFTER_SUCCESS_MS });
                }),
              onFailure: (error) => {
                attempts.set(computer.address, {
                  failures: failures + 1,
                  next: now + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures),
                });
                return Effect.logWarning("Could not connect to a paired computer.", {
                  via,
                  environmentId: computer.environmentId,
                  error,
                });
              },
            }),
          );
        }
      });

      const statuses = registry.followStream(via, deviceStatus).pipe(
        Stream.map((status) => ({
          status,
          key: JSON.stringify([
            status.error,
            status.unavailable,
            status.devices.map((device) => [
              device.address,
              device.environmentId,
              device.allowsThis,
              device.connected,
            ]),
          ]),
        })),
        // The list also changes with every task.
        Stream.changesWith((left, right) => left.key === right.key),
      );
      return Stream.merge(
        statuses.pipe(Stream.map(({ status }) => status as DeviceLinkStatus | null)),
        Stream.tick(CHECK_EVERY).pipe(Stream.map(() => null)),
      ).pipe(
        Stream.runForEach((status) =>
          Effect.gen(function* () {
            if (status !== null) {
              const entries = yield* SubscriptionRef.get(registry.entries);
              yield* Effect.forEach(endedRoutes(entries, via, status), end, { discard: true });
              const before = new Set(computers.map((computer) => computer.address));
              computers = openableComputers(status);
              // One that just became reachable is tried at once.
              for (const { address } of computers) {
                if (!before.has(address)) attempts.delete(address);
              }
            }
            if (computers.length > 0) yield* connect(status !== null);
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not follow the computers of an environment.", {
                via,
                error,
              }),
            ),
          ),
        ),
      );
    });

  const watchers = yield* FiberMap.make<EnvironmentId>();
  let previous: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry> = new Map();
  yield* SubscriptionRef.changes(registry.entries).pipe(
    Stream.runForEach((entries) =>
      Effect.gen(function* () {
        const gone = [...previous.values()].filter(
          (entry) => !entries.has(entry.target.environmentId),
        );
        previous = entries;
        for (const { target } of gone) {
          yield* FiberMap.remove(watchers, target.environmentId);
          // This machine's own environment comes back by itself.
          if (target._tag === "PrimaryConnectionTarget") continue;
          yield* Effect.forEach(routesThrough(entries, target.environmentId), end, {
            discard: true,
          });
        }
        for (const environmentId of entries.keys()) {
          yield* FiberMap.run(watchers, environmentId, watchEnvironment(environmentId), {
            onlyIfMissing: true,
          });
        }
      }),
    ),
  );
}, Effect.scoped);
