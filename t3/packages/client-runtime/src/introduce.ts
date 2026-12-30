/**
 * Linking two computers this app is connected to, with nothing to type: one makes an invitation
 * for the encrypted relay, the other joins with it, and the two then link each other. Doing it
 * again repairs a pair whose link was removed or whose permission was turned off.
 *
 * The invitation text is a password. It goes from the one call to the other and nowhere else:
 * never into an outcome, an error or a log.
 */
import {
  type DeviceEnvironmentLinkState,
  type DeviceJoinInput,
  type DeviceLinkInvitation,
  type DeviceLinkStatus,
  type DeviceLinkUnavailable,
  type EnvironmentId,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import { parseDevicePairing } from "@t3tools/shared/phoneLink";
import * as Result from "effect/Result";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "./errors/translatable.ts";

/** How long the link may take to appear once the two are paired. */
export const INTRODUCE_WAIT_MS = 30_000;
/** How long an environment may take to say how its device link stands. */
const STATUS_WAIT_MS = 10_000;
/** A server too old to report its links is asked for them again this often while waiting. */
const LINK_LIST_EVERY_MS = 3_000;

/** One of the two computers, as this app knows it. */
export interface IntroduceEnd {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  /** This app's session there may manage access: `access:write`. */
  readonly writable: boolean;
  /** Linked environments is supported and switched on there. */
  readonly offersLinks: boolean;
}

export interface IntroduceBlock {
  readonly kind: "not-connected" | "no-access" | "links-off";
  readonly label: string;
}

/** Why this app cannot introduce the two, naming the one in the way. */
export function introduceBlock(ends: ReadonlyArray<IntroduceEnd>): IntroduceBlock | null {
  const offline = ends.find((end) => !end.connected);
  if (offline !== undefined) return { kind: "not-connected", label: offline.label };
  const viewer = ends.find((end) => !end.writable);
  if (viewer !== undefined) return { kind: "no-access", label: viewer.label };
  const off = ends.find((end) => !end.offersLinks);
  return off === undefined ? null : { kind: "links-off", label: off.label };
}

export function introduceBlockText(block: IntroduceBlock, resolve: M = mSource): string {
  const name = block.label;
  switch (block.kind) {
    case "not-connected":
      return resolve(
        msg`This app is not connected to ${{ name }}. Add or reconnect it here, then link them.`,
      );
    case "no-access":
      return resolve(
        msg`This app may not manage access on ${{ name }}. Connect to ${{ name }} again with a link that allows it, then link them.`,
      );
    case "links-off":
      return resolve(
        msg`Linked environments are turned off on ${{ name }}. Turn them on there, or ask whoever manages it.`,
      );
  }
}

/** What one of the two says while they are being introduced. */
export interface IntroduceView {
  /** Undefined until read; null when it cannot be read. */
  readonly status:
    | Pick<DeviceLinkStatus, "unavailable" | "relayUrl" | "devices">
    | null
    | undefined;
  /** Its links: null until read. */
  readonly links: ReadonlyArray<Pick<PeerLinkSummary, "environmentId" | "status">> | null;
}

/** The calls an introduction makes. Results keep the failure, never the request. */
export interface IntroduceIO {
  readonly read: (environmentId: EnvironmentId) => IntroduceView;
  /** Keeps both views live, calling `changed` when one moves, until the returned stop. */
  readonly watch: (environmentIds: ReadonlyArray<EnvironmentId>, changed: () => void) => () => void;
  readonly refreshLinks: (environmentId: EnvironmentId) => void;
  /** Reached through another computer: that server refuses to join a third one for this app. */
  readonly throughComputer: (environmentId: EnvironmentId) => boolean;
  readonly createInvitation: (
    environmentId: EnvironmentId,
  ) => Promise<Result.Result<DeviceLinkInvitation, unknown>>;
  readonly cancelInvitation: (environmentId: EnvironmentId, id: string) => Promise<unknown>;
  readonly join: (
    environmentId: EnvironmentId,
    input: DeviceJoinInput,
  ) => Promise<Result.Result<unknown, unknown>>;
}

export type IntroduceStep = "pairing" | "linking";

export type IntroduceOutcome =
  | { readonly kind: "linked" }
  | { readonly kind: "blocked"; readonly block: IntroduceBlock }
  | { readonly kind: "unreadable"; readonly label: string }
  | {
      readonly kind: "unavailable";
      readonly label: string;
      readonly reason: DeviceLinkUnavailable;
    }
  | { readonly kind: "no-relay"; readonly labels: readonly [string, string] }
  | {
      readonly kind: "failed";
      readonly labels: readonly [string, string];
      /** The server's own reason, when it is one that is safe to show. */
      readonly detail: string | null;
    }
  /** Paired, but one direction did not link in time. */
  | {
      readonly kind: "not-linked";
      readonly from: string;
      readonly to: string;
      readonly state: DeviceEnvironmentLinkState | null;
    };

/** How `from`'s link to `to` stands, or null while the two are not paired there. */
function linkState(
  from: IntroduceView,
  to: EnvironmentId,
): DeviceEnvironmentLinkState | "listed" | null {
  const device = from.status?.devices.find(
    (entry) => entry.kind === "computer" && entry.environmentId === to,
  );
  if (device === undefined) return null;
  if (device.environmentLink != null) return device.environmentLink;
  // An older server says nothing here, so its list of links has to.
  return device.allowsThis !== false &&
    from.links?.some((link) => link.environmentId === to && link.status !== "expired") === true
    ? "listed"
    : null;
}

const isLinked = (from: IntroduceView, to: EnvironmentId) => {
  const state = linkState(from, to);
  return state === "linked" || state === "listed";
};

/** Failures whose message is the server's own words about pairing. */
const SHOWN_FAILURES = new Set(["DeviceLinkError", "EnvironmentAuthorizationError"]);

/**
 * The reason to show for a failed call. Anything else (a transport or encoding failure) can
 * quote the request, and so can a message that repeats part of the invitation: neither is shown.
 */
function failureDetail(failure: unknown, invitation: string | null, resolve: M): string | null {
  if (
    typeof failure !== "object" ||
    failure === null ||
    !("_tag" in failure) ||
    typeof failure._tag !== "string" ||
    !SHOWN_FAILURES.has(failure._tag) ||
    !("message" in failure) ||
    typeof failure.message !== "string"
  ) {
    return null;
  }
  const { message } = failure;
  const pairing = invitation === null ? null : parseDevicePairing(invitation);
  const secrets = [invitation, pairing?.link, pairing?.token];
  if (secrets.some((secret) => secret && message.includes(secret))) return null;
  return errorDisplayMessage(failure, resolve) ?? (message.trim() || null);
}

/** Resolves true once `done` holds, false after `ms`. */
function until(
  subscribe: (check: () => void) => () => void,
  done: () => boolean,
  ms: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let stop = () => {};
    const settle = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      resolve(value);
    };
    const timer = setTimeout(() => settle(done()), ms);
    stop = subscribe(() => {
      if (done()) settle(true);
    });
    // `subscribe` can call back before it returns, when there is nothing left to stop yet.
    if (settled) stop();
    else if (done()) settle(true);
  });
}

/**
 * Introduces two computers to each other and waits until each is linked to the other. Does
 * nothing when they are linked both ways already.
 */
export async function introduceEnvironments(input: {
  readonly ends: readonly [IntroduceEnd, IntroduceEnd];
  readonly io: IntroduceIO;
  readonly onStep?: (step: IntroduceStep) => void;
  readonly resolve?: M;
  readonly waitMs?: number;
}): Promise<IntroduceOutcome> {
  const { ends, io, onStep } = input;
  const resolve = input.resolve ?? mSource;
  const block = introduceBlock(ends);
  if (block !== null) return { kind: "blocked", block };
  const [first, second] = ends;
  const labels = [first.label, second.label] as const;
  const ids = [first.environmentId, second.environmentId];
  const listeners = new Set<() => void>();
  const stop = io.watch(ids, () => {
    for (const listener of listeners) listener();
  });
  const subscribe = (check: () => void) => {
    listeners.add(check);
    return () => void listeners.delete(check);
  };
  try {
    await until(
      subscribe,
      () => ids.every((id) => io.read(id).status !== undefined),
      STATUS_WAIT_MS,
    );
    for (const end of ends) {
      const status = io.read(end.environmentId).status;
      if (!status) return { kind: "unreadable", label: end.label };
      if (status.unavailable !== null) {
        return { kind: "unavailable", label: end.label, reason: status.unavailable };
      }
    }
    const bothLinked = () =>
      isLinked(io.read(first.environmentId), second.environmentId) &&
      isLinked(io.read(second.environmentId), first.environmentId);
    if (bothLinked()) return { kind: "linked" };

    // The second is the one dragged onto: it invites, unless that leaves the join refused.
    const attempts = [
      ...(
        [
          [second, first],
          [first, second],
        ] as const
      ).filter(([inviter]) => io.read(inviter.environmentId).status?.relayUrl != null),
    ].sort(
      ([, left], [, right]) =>
        Number(io.throughComputer(left.environmentId)) -
        Number(io.throughComputer(right.environmentId)),
    );
    if (attempts.length === 0) return { kind: "no-relay", labels };

    onStep?.("pairing");
    let failure: IntroduceOutcome | null = null;
    let joined = false;
    for (const [inviter, joiner] of attempts) {
      const invitation = await io.createInvitation(inviter.environmentId);
      if (Result.isFailure(invitation)) {
        failure ??= {
          kind: "failed",
          labels,
          detail: failureDetail(invitation.failure, null, resolve),
        };
        continue;
      }
      const { id, text } = invitation.success;
      const result = await io
        .join(joiner.environmentId, { text, allow: true })
        // A thrown defect can quote the request.
        .catch(() => Result.fail(null));
      if (Result.isSuccess(result)) {
        joined = true;
        break;
      }
      await io.cancelInvitation(inviter.environmentId, id).catch(() => undefined);
      failure ??= { kind: "failed", labels, detail: failureDetail(result.failure, text, resolve) };
    }
    if (!joined) return failure ?? { kind: "failed", labels, detail: null };

    onStep?.("linking");
    const refresh = () => {
      for (const id of ids) {
        const view = io.read(id);
        const reports = view.status?.devices.some((device) => device.environmentLink != null);
        if (!reports) io.refreshLinks(id);
      }
    };
    refresh();
    const timer = setInterval(refresh, LINK_LIST_EVERY_MS);
    // These only change when something is changed there, so waiting longer gets nothing.
    const stuck = () =>
      (
        [
          [first, second],
          [second, first],
        ] as const
      ).some(([from, to]) => {
        const state = linkState(io.read(from.environmentId), to.environmentId);
        return state === "outdated" || state === "disabled";
      });
    await until(
      subscribe,
      () => bothLinked() || stuck(),
      input.waitMs ?? INTRODUCE_WAIT_MS,
    ).finally(() => clearInterval(timer));
    for (const id of ids) io.refreshLinks(id);
    if (bothLinked()) return { kind: "linked" };
    const [from, to] = isLinked(io.read(first.environmentId), second.environmentId)
      ? [second, first]
      : [first, second];
    const state = linkState(io.read(from.environmentId), to.environmentId);
    return {
      kind: "not-linked",
      from: from.label,
      to: to.label,
      state: state === "listed" ? "linked" : state,
    };
  } finally {
    stop();
  }
}

/** How a paired computer's link stands, in a few words. */
export function environmentLinkText(
  state: DeviceEnvironmentLinkState,
  resolve: M = mSource,
): string {
  switch (state) {
    case "linked":
      return resolve(msg("Linked"));
    case "linking":
      return resolve(msg("Linking…"));
    case "offline":
      return resolve(msg("The other computer is offline"));
    case "not-allowed":
      return resolve(msg("Not allowed on the other computer"));
    case "outdated":
      return resolve(msg("Update the other computer first"));
    case "removed":
      return resolve(msg("Link removed. Link them again to restore it"));
    case "disabled":
      return resolve(msg("Linked environments are turned off"));
    case "failed":
      return resolve(msg("Could not link yet. Trying again"));
  }
}

/** A paired computer the environment is not linked to, and why. */
export interface UnlinkedComputer {
  readonly environmentId: EnvironmentId;
  /** The computer's own name for itself. */
  readonly name: string;
  readonly state: Exclude<DeviceEnvironmentLinkState, "linked">;
}

export const unlinkedComputers = (
  status: Pick<DeviceLinkStatus, "devices"> | null | undefined,
): ReadonlyArray<UnlinkedComputer> =>
  status?.devices.flatMap((device) =>
    device.kind === "computer" &&
    device.environmentId !== null &&
    device.environmentLink != null &&
    device.environmentLink !== "linked"
      ? [
          {
            environmentId: device.environmentId,
            name: device.name,
            state: device.environmentLink,
          },
        ]
      : [],
  ) ?? [];

/** The computers the status says are linked now: a list without one of them is out of date. */
export const linkedByStatus = (
  status: Pick<DeviceLinkStatus, "devices"> | null | undefined,
): ReadonlyArray<EnvironmentId> =>
  status?.devices.flatMap((device) =>
    device.environmentLink === "linked" && device.environmentId !== null
      ? [device.environmentId]
      : [],
  ) ?? [];

/** Why an introduction did not end in a link, or null when it did. */
export function introduceOutcomeText(
  outcome: IntroduceOutcome,
  resolve: M = mSource,
): string | null {
  switch (outcome.kind) {
    case "linked":
      return null;
    case "blocked":
      return introduceBlockText(outcome.block, resolve);
    case "unreadable": {
      const name = outcome.label;
      return resolve(msg`Could not check ${{ name }}. Update Quotient there, then try again.`);
    }
    case "unavailable": {
      const name = outcome.label;
      return outcome.reason === "policy"
        ? resolve(msg`Pairing computers is turned off by policy on ${{ name }}.`)
        : resolve(msg`Pairing computers needs sign-in, which is turned off on ${{ name }}.`);
    }
    case "no-relay": {
      const [first, second] = outcome.labels;
      return resolve(
        msg`Set a relay address first: on ${{ first }} or ${{ second }}, open Settings → Sharing & access → Devices.`,
      );
    }
    case "failed": {
      const [first, second] = outcome.labels;
      return (
        outcome.detail ??
        resolve(
          msg`Could not link ${{ first }} and ${{ second }}. Check that both are online, then try again.`,
        )
      );
    }
    case "not-linked": {
      const { from, to } = outcome;
      const reason =
        outcome.state === null || outcome.state === "linking" || outcome.state === "linked"
          ? resolve(msg("The link has not appeared yet. It is still being set up."))
          : environmentLinkText(outcome.state, resolve);
      return resolve(msg`Paired, but ${{ from }} is not linked to ${{ to }} yet. ${{ reason }}`);
    }
  }
}
