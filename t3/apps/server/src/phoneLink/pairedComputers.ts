// The computers paired with this one, as the environment links use them. Apart from `host.ts`, so
// that links work without pairing: in the CLI, and on a server that offers none.
import type { AuthMcpClientAccess, DeviceEnvironmentLinkState } from "@t3tools/contracts";
import * as Context from "effect/Context";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a stream of the encrypted link.
import type * as NodeStream from "node:stream";

export interface PairedComputer {
  /** Its lasting link address: the only name by which it is dialed. */
  readonly address: string;
  /** What it says it is; null until it said so. Whoever answers must still prove to be it. */
  readonly environmentId: string | null;
  /** Whether it lets this computer use it; null while unknown. */
  readonly allowsThis: boolean | null;
  readonly connected: boolean;
  /** When it was paired; 0 when that was not kept. */
  readonly pairedAt: number;
  /** Changes when it comes back, perhaps as another version: what it refused before is asked again. */
  readonly connection: number;
}

/** How the link to a paired computer stands, when that is not plain from the pairing itself. */
export type ReportedLinkState = Extract<
  DeviceEnvironmentLinkState,
  "linked" | "linking" | "not-allowed" | "outdated" | "removed" | "disabled" | "failed"
>;

/** The levels a paired computer gives a link made without anyone asking. Never more. */
export const PAIRED_LINK_ACCESS = [
  "approval-required",
  "read-only",
] as const satisfies ReadonlyArray<AuthMcpClientAccess>;
export type PairedLinkAccess = (typeof PAIRED_LINK_ACCESS)[number];

export type PairedLinkAnswer =
  /** The link this computer holds still works there. */
  | { readonly state: "live" }
  /** Someone ended this computer's link there, so it gets no new one by itself. */
  | { readonly state: "ended" }
  /** A one-time code to link with. A password. */
  | { readonly state: "code"; readonly credential: string; readonly access: PairedLinkAccess };

export interface PairedComputersShape {
  /** Undefined while this server does not offer pairing. Throws when the pairings cannot be read. */
  readonly list: () => ReadonlyArray<PairedComputer> | undefined;
  /** A new stream to that computer's server, once its channel is open. */
  readonly connect: (address: string) => Promise<NodeStream.Duplex>;
  /** Asks to link to it. `held`: this computer still has a link that was made this way. */
  readonly requestLink: (address: string, held: boolean) => Promise<PairedLinkAnswer>;
  /** Tells the clients that watch the paired computers how the link to one stands. */
  readonly report: (address: string, state: ReportedLinkState) => void;
  /** Calls `listener` when anything about the paired computers may have changed. */
  readonly observe: (listener: () => void) => () => void;
}

export const PairedComputers = Context.Reference<PairedComputersShape | undefined>(
  "t3/phoneLink/PairedComputers",
  { defaultValue: () => undefined },
);
