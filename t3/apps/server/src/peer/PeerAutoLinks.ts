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
import {
  type PairedComputer,
  PairedComputers,
  type ReportedLinkState,
} from "../phoneLink/pairedComputers.ts";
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
  readonly connection: number;
  /** The link that stood when it ended: one made or forgotten since is looked at again. */
  readonly linkId: string | undefined;
  readonly failures: number;
  readonly next: number;
}

const isPeerLinkError = Schema.is(PeerLinkError);

/**
 * Why an attempt failed, in this server's own words: an error's text can come from the computer.
 * A failure that is `final` does not pass by itself, so it waits for the computer to come back.
 */
const explain = (
  error: unknown,
): { readonly state: ReportedLinkState; readonly reason: string; readonly final: boolean } => {
  if (error instanceof PeerRequestError) {
    if (error.linksDisabled) {
      return { state: "disabled", reason: "linked environments are off there", final: true };
    }
    switch (error.status) {
      case 403:
        return { state: "not-allowed", reason: "it does not let this computer link", final: false };
      case 404:
        return { state: "outdated", reason: "its version has no environment links", final: true };
      case undefined:
        return { state: "failed", reason: "no answer", final: false };
      default:
        return { state: "failed", reason: `HTTP ${error.status}`, final: false };
    }
  }
  if (isPeerLinkError(error)) {
    switch (error.reason) {
      case "incompatible":
        return { state: "outdated", reason: "its version cannot be linked to", final: true };
      case "disabled":
        return { state: "disabled", reason: "linked environments are off here", final: true };
      default:
        return { state: "failed", reason: error.reason, final: false };
    }
  }
  return {
    state: "failed",
    reason: Cause.isTimeoutError(error) ? "timeout" : "unknown",
    final: false,
  };
};

/**
 * Keeps this environment linked to the computers it is paired with, over their encrypted link and
 * at the level they give. A link the user made is left as it is while it works, and one they
 * removed stays removed until the computers are paired again. How each stands is reported to the
 * clients, and trouble is logged once until its reason changes.
 */
export const run = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const computers = yield* PairedComputers;
  if (computers === undefined || links.disabled !== undefined) return;
  const byAddress = yield* PeerLinks.AddressLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const own = yield* environment.getEnvironmentId;
  const wakes = yield* Queue.sliding<void>(1);
  const wake = () => Queue.offerUnsafe(wakes, undefined);
  yield* Effect.acquireRelease(
    Effect.sync(() => [computers.observe(wake), links.automatic.observe(wake)]),
    (stops) => Effect.sync(() => stops.forEach((stop) => stop())),
  );
  // Only of computers this links now, so coming back online tries again at once.
  const attempts = new Map<string, Attempt>();
  /** What was last logged about each, so that a retry says nothing new. */
  const logged = new Map<string, string>();

  const keepLinked = Effect.fn("PeerAutoLinks.keepLinked")(function* (
    computer: PairedComputer,
    environmentId: EnvironmentId,
    row: PeerLinks.StoredPeerLink | undefined,
    /** Whether the way the stored link goes is still there. */
    reachable: boolean,
  ): Effect.fn.Return<ReportedLinkState, unknown> {
    // One the user made is replaced only when the other computer no longer accepts it.
    const over =
      row !== undefined &&
      !row.automatic &&
      (row.expired || !reachable || (yield* links.automatic.refused(environmentId)));
    if (row !== undefined && !row.automatic && !over) return "linked";
    const answer = yield* Effect.tryPromise({
      try: () => computers.requestLink(computer.address, row?.automatic === true && !row.expired),
      catch: (error) => error,
    });
    switch (answer.state) {
      case "live":
        return "linked";
      case "ended":
        yield* links.automatic.drop(environmentId, computer.address);
        return "removed";
      case "code": {
        const linked = yield* links.automatic.link({
          environmentId,
          deviceAddress: computer.address,
          pairedAt: computer.pairedAt,
          pairingCode: answer.credential,
          access: answer.access,
          ...(over ? { replaces: row.linkId } : {}),
        });
        // Otherwise the user linked or unlinked it meanwhile, which has it looked at again.
        if (linked) yield* Effect.logInfo("Linked a paired computer.", { environmentId });
        return linked ? "linked" : "linking";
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
    for (const address of logged.keys()) {
      if (!paired.some((computer) => computer.address === address)) logged.delete(address);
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
      const reachable =
        row !== undefined &&
        (row.deviceAddress === null
          ? byAddress
          : paired.some((entry) => entry.address === row.deviceAddress));
      const mine =
        row === undefined || !reachable
          ? // Two that say they are the same environment: at most one is right.
            paired.filter((other) => other.environmentId === environmentId).length === 1
          : // Another computer that now says it is this environment neither takes the link over nor
            // holds it up. A link the user made by address is not looked after.
            row.deviceAddress === computer.address;
      if (!mine) {
        computers.report(computer.address, row?.deviceAddress === null ? "linked" : "failed");
      }
      return mine ? [{ computer, environmentId, row, reachable }] : [];
    });
    for (const address of attempts.keys()) {
      if (!linkable.some(({ computer }) => computer.address === address)) attempts.delete(address);
    }
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      linkable,
      ({ computer, environmentId, row, reachable }) =>
        Effect.gen(function* () {
          const before = attempts.get(computer.address);
          const attempt =
            before?.pairedAt === computer.pairedAt &&
            before.connection === computer.connection &&
            before.linkId === row?.linkId
              ? before
              : undefined;
          if (attempt !== undefined && now < attempt.next) return;
          const settle = Effect.fnUntraced(function* (failures: number, wait: number) {
            const stored = yield* links.automatic.stored;
            attempts.set(computer.address, {
              pairedAt: computer.pairedAt,
              connection: computer.connection,
              linkId: stored.find((entry) => entry.environmentId === environmentId)?.linkId,
              failures,
              next: (yield* Clock.currentTimeMillis) + wait,
            });
          });
          if (
            row === undefined &&
            (yield* links.automatic.removedSince(environmentId, computer.pairedAt))
          ) {
            computers.report(computer.address, "removed");
            return yield* settle(0, RECHECK_MS);
          }
          // A retry keeps showing why the last attempt failed.
          if (attempt === undefined && row === undefined) {
            computers.report(computer.address, "linking");
          }
          yield* keepLinked(computer, environmentId, row, reachable).pipe(
            Effect.timeout(ATTEMPT_TIMEOUT),
            Effect.matchEffect({
              onSuccess: (state) => {
                logged.delete(computer.address);
                computers.report(computer.address, state);
                return settle(0, state === "linking" ? RETRY_MIN_MS : RECHECK_MS);
              },
              onFailure: (error) => {
                const failures = attempt?.failures ?? 0;
                const { state, reason, final } = explain(error);
                computers.report(computer.address, state);
                const told = logged.get(computer.address) === reason;
                logged.set(computer.address, reason);
                return (
                  told
                    ? Effect.void
                    : Effect.logWarning("Could not link a paired computer.", {
                        environmentId,
                        state,
                        reason,
                      })
                ).pipe(
                  Effect.andThen(
                    final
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
