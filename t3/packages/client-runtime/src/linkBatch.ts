import {
  type AuthMcpClientAccess,
  type EnvironmentId,
  type PeerLinkCreateInput,
  type PeerLinkFailureKind,
  peerLinkFailureKind,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { IntroduceOutcome } from "./introduce.ts";
import type { LinkableMachine } from "./linkRequest.ts";

/** Why a batch cannot link a machine: the app introduces the two with its own sessions. */
export type LinkBatchBlock = "links_unknown" | "linked" | "not_connected" | "no_access";

/** Whether the linking environment's own links are known yet. */
export type LinkListState = "loading" | "failed" | "loaded";

export const linkListState = (query: {
  readonly data: unknown;
  readonly error: unknown;
}): LinkListState => (query.data !== null ? "loaded" : query.error !== null ? "failed" : "loading");

export interface LinkBatchCandidate {
  readonly machine: LinkableMachine;
  readonly blocked: LinkBatchBlock | null;
}

/**
 * `writable` holds the machines where this client's session may manage access.
 * Until `links` has loaded, no machine's `linked` is known, so none is offered.
 */
export const linkBatchCandidates = (
  machines: ReadonlyArray<LinkableMachine>,
  writable: ReadonlySet<EnvironmentId>,
  links: LinkListState,
): ReadonlyArray<LinkBatchCandidate> =>
  machines.map((machine) => ({
    machine,
    blocked:
      links !== "loaded"
        ? "links_unknown"
        : machine.linked
          ? "linked"
          : !machine.connected
            ? "not_connected"
            : !writable.has(machine.environmentId)
              ? "no_access"
              : null,
  }));

export const linkBatchBlockLabel = (blocked: LinkBatchBlock, resolve: M = mSource): string => {
  switch (blocked) {
    case "links_unknown":
      return resolve(msg("Not known yet whether it is linked"));
    case "linked":
      return resolve(msg("Already linked"));
    case "not_connected":
      return resolve(msg("This app is not connected to it"));
    case "no_access":
      return resolve(msg("This app may not manage access there"));
  }
};

/**
 * Introduces the linking environment to each of `machines`, one after another: an environment
 * holds one open invitation at a time.
 */
export async function runLinkBatch(input: {
  readonly machines: ReadonlyArray<EnvironmentId>;
  readonly introduce: (environmentId: EnvironmentId) => Promise<IntroduceOutcome>;
  readonly onOutcome?: (environmentId: EnvironmentId, outcome: IntroduceOutcome) => void;
}): Promise<ReadonlyMap<EnvironmentId, IntroduceOutcome>> {
  const outcomes = new Map<EnvironmentId, IntroduceOutcome>();
  for (const environmentId of input.machines) {
    const outcome = await input
      .introduce(environmentId)
      .catch((): IntroduceOutcome => ({ kind: "failed", labels: ["", ""], detail: null }));
    outcomes.set(environmentId, outcome);
    input.onOutcome?.(environmentId, outcome);
  }
  return outcomes;
}

/** How a batch went, and the machines a retry would run again. */
export const linkBatchSummary = (outcomes: ReadonlyMap<EnvironmentId, IntroduceOutcome>) => {
  const failed = [...outcomes].flatMap(([environmentId, outcome]) =>
    outcome.kind === "linked" ? [] : [environmentId],
  );
  return { linked: outcomes.size - failed.length, failed };
};

export type LinkBatchFailure = PeerLinkFailureKind | "no_code";

export type LinkAttemptOutcome =
  | { readonly kind: "linked" }
  | { readonly kind: "failed"; readonly failure: LinkBatchFailure; readonly detail: string | null };

export const linkBatchFailureLabel = (failure: LinkBatchFailure, resolve: M = mSource): string => {
  switch (failure) {
    case "unreachable":
      return resolve(msg("Unreachable"));
    case "code_refused":
      return resolve(msg("The other computer refused the link"));
    case "wrong_environment":
      return resolve(msg("Another environment answered"));
    case "no_code":
      return resolve(msg("Could not get permission to link there"));
    case "other":
      return resolve(msg("Could not link"));
  }
};

/**
 * Only the linking environment's own error passes its message through:
 * anything else may carry the request, and with it the pairing code.
 */
const linkFailure = (failure: unknown): LinkAttemptOutcome & { readonly kind: "failed" } => {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "PeerLinkError" &&
    "reason" in failure &&
    "message" in failure &&
    typeof failure.message === "string"
  ) {
    const error = failure as unknown as Parameters<typeof peerLinkFailureKind>[0];
    return { kind: "failed", failure: peerLinkFailureKind(error), detail: failure.message };
  }
  return { kind: "failed", failure: "other", detail: null };
};

/**
 * A link at a chosen access level between two introduced computers: a one-use code minted on
 * `machine` with the client's session there, handed to `link`, which finds it among its paired
 * computers. It replaces the automatic link. The code stays in this call.
 */
export async function linkWithMintedCode(input: {
  readonly machine: Pick<LinkableMachine, "environmentId" | "label">;
  readonly access: AuthMcpClientAccess;
  readonly mint: (
    environmentId: EnvironmentId,
    access: AuthMcpClientAccess,
  ) => Promise<Result.Result<string, unknown>>;
  readonly link: (input: PeerLinkCreateInput) => Promise<Result.Result<unknown, unknown>>;
}): Promise<LinkAttemptOutcome> {
  const { machine } = input;
  try {
    const minted = await input.mint(machine.environmentId, input.access);
    if (Result.isFailure(minted)) return { kind: "failed", failure: "no_code", detail: null };
    const linked = await input.link({
      expectedEnvironmentId: machine.environmentId,
      expectedLabel: machine.label,
      pairingCode: minted.success,
      access: input.access,
    });
    return Result.isSuccess(linked) ? { kind: "linked" } : linkFailure(linked.failure);
  } catch {
    return { kind: "failed", failure: "other", detail: null };
  }
}
