import { EnvironmentId, PeerLinkError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PeerRequestError } from "../phoneLink/deviceApi.ts";
import { type PairedComputer, PairedComputers } from "../phoneLink/pairedComputers.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerLinks from "./PeerLinks.ts";

const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/** For a link that is fine, and a computer that will not link before something changes there. */
const RECHECK_MS = 60 * 60_000;
const ATTEMPT_TIMEOUT = Duration.minutes(1);
const CONCURRENCY = 4;

interface Attempt {
  readonly pairedAt: number;
  readonly failures: number;
  readonly next: number;
}

/** A refusal rather than a failure: an older version has no such route, or it gives no link. */
const isRefusal = (error: unknown) =>
  error instanceof PeerRequestError && (error.status === 404 || error.status === 403);

const isPeerLinkError = Schema.is(PeerLinkError);

/** Why an attempt failed, in this server's own words: an error's text can come from the computer. */
const failureName = (error: unknown) =>
  error instanceof PeerRequestError
    ? error.status === undefined
      ? "no answer"
      : `HTTP ${error.status}`
    : isPeerLinkError(error)
      ? error.reason
      : Cause.isTimeoutError(error)
        ? "timeout"
        : "unknown";

/**
 * Keeps this environment linked to the computers it is paired with, over their encrypted link and
 * at the level they give. A link the user made or removed is left as it is. Trouble is only a
 * debug log: the computer may be off, or on an older version.
 */
export const run = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const computers = yield* PairedComputers;
  if (computers === undefined || links.disabled !== undefined) return;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const own = yield* environment.getEnvironmentId;
  const wakes = yield* Queue.sliding<void>(1);
  yield* Effect.acquireRelease(
    Effect.sync(() => computers.observe(() => Queue.offerUnsafe(wakes, undefined))),
    (stop) => Effect.sync(stop),
  );
  // Only of computers this links now, so coming back online tries again at once.
  const attempts = new Map<string, Attempt>();

  const keepLinked = Effect.fn("PeerAutoLinks.keepLinked")(function* (
    computer: PairedComputer,
    environmentId: EnvironmentId,
    row: PeerLinks.StoredPeerLink | undefined,
  ) {
    if (
      row === undefined &&
      (yield* links.automatic.removedSince(environmentId, computer.pairedAt))
    ) {
      return;
    }
    const answer = yield* Effect.tryPromise({
      try: () => computers.requestLink(computer.address, row !== undefined && !row.expired),
      catch: (error) => error,
    });
    switch (answer.state) {
      case "live":
        return;
      case "ended":
        return yield* links.automatic.drop(environmentId, computer.address);
      case "code": {
        const linked = yield* links.automatic.link({
          environmentId,
          deviceAddress: computer.address,
          pairedAt: computer.pairedAt,
          pairingCode: answer.credential,
          access: answer.access,
        });
        if (linked) yield* Effect.logInfo("Linked a paired computer.", { environmentId });
      }
    }
  });

  /** Returns when to look again, unless something changes before. */
  const pass = Effect.gen(function* () {
    const paired = yield* Effect.try({ try: () => computers.list(), catch: (error) => error });
    let rows = yield* links.automatic.stored;
    // Pairing is off here for now, which says nothing about the computers.
    if (paired === undefined) return RECHECK_MS;
    for (const row of rows) {
      if (!row.automatic || row.deviceAddress === null) continue;
      const computer = paired.find((entry) => entry.address === row.deviceAddress);
      if (
        computer === undefined ||
        computer.allowsThis === false ||
        (computer.environmentId !== null && computer.environmentId !== row.environmentId)
      ) {
        yield* links.automatic.drop(row.environmentId, row.deviceAddress);
        rows = rows.filter((entry) => entry !== row);
      }
    }
    const linkable = paired.flatMap((computer) => {
      if (
        computer.allowsThis !== true ||
        !computer.connected ||
        computer.environmentId === null ||
        computer.environmentId === own
      ) {
        return [];
      }
      const environmentId = EnvironmentId.make(computer.environmentId);
      const row = rows.find((entry) => entry.environmentId === environmentId);
      const mine =
        row === undefined
          ? // Two that say they are the same environment: at most one is right.
            paired.filter((other) => other.environmentId === environmentId).length === 1
          : // The user's own link is left alone, and another computer that now says it is this
            // environment neither takes the link over nor holds it up.
            row.automatic && row.deviceAddress === computer.address;
      return mine ? [{ computer, environmentId, row }] : [];
    });
    for (const address of attempts.keys()) {
      if (!linkable.some(({ computer }) => computer.address === address)) attempts.delete(address);
    }
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      linkable,
      ({ computer, environmentId, row }) =>
        Effect.gen(function* () {
          const before = attempts.get(computer.address);
          const attempt = before?.pairedAt === computer.pairedAt ? before : undefined;
          if (attempt !== undefined && now < attempt.next) return;
          const settle = (failures: number, wait: number) =>
            Effect.map(Clock.currentTimeMillis, (at) => {
              attempts.set(computer.address, {
                pairedAt: computer.pairedAt,
                failures,
                next: at + wait,
              });
            });
          yield* keepLinked(computer, environmentId, row).pipe(
            Effect.timeout(ATTEMPT_TIMEOUT),
            Effect.matchEffect({
              onSuccess: () => settle(0, RECHECK_MS),
              onFailure: (error) => {
                const failures = attempt?.failures ?? 0;
                return Effect.logDebug("Could not link a paired computer.", {
                  environmentId,
                  reason: failureName(error),
                }).pipe(
                  Effect.andThen(
                    isRefusal(error)
                      ? settle(0, RECHECK_MS)
                      : settle(failures + 1, Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures)),
                  ),
                );
              },
            }),
          );
        }),
      { concurrency: CONCURRENCY, discard: true },
    );
    const after = yield* Clock.currentTimeMillis;
    return Math.max(
      0,
      Math.min(RECHECK_MS, ...[...attempts.values()].map((attempt) => attempt.next - after)),
    );
  });

  while (true) {
    const wait = yield* pass.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logDebug("Could not look after the links to paired computers.").pipe(
              Effect.as(RETRY_MAX_MS),
            ),
      ),
    );
    yield* Queue.take(wakes).pipe(Effect.timeoutOption(Duration.millis(wait)));
  }
}).pipe(Effect.scoped);

export const layer = Layer.effectDiscard(forkParked(run));
