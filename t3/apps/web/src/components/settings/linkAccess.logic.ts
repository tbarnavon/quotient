import type { IntroduceEnd } from "@t3tools/client-runtime/introduce";
import type { AuthMcpClientAccess, EnvironmentId } from "@t3tools/contracts";

export type LinkAccessEnd = Pick<IntroduceEnd, "environmentId" | "label">;

/** A link's level as the server holding it says: `access` is null where it has no working link. */
export type LinkAccessRead =
  | { readonly known: true; readonly access: AuthMcpClientAccess | null }
  | { readonly known: false };

export interface LinkAccessIO {
  readonly read: (from: EnvironmentId, to: EnvironmentId) => Promise<LinkAccessRead>;
  /** Sets `from`'s link to `to`, answering why it could not, or null. */
  readonly set: (
    from: LinkAccessEnd,
    to: LinkAccessEnd,
    access: AuthMcpClientAccess,
  ) => Promise<string | null>;
}

/** One direction of a link being made: the agents on `from` working on `to`. */
export interface LinkDirection {
  readonly from: LinkAccessEnd;
  readonly to: LinkAccessEnd;
  /** False where it could not be read whether the link was there before. */
  readonly checked: boolean;
}

export interface LinkAccessFailure {
  readonly from: LinkAccessEnd;
  readonly to: LinkAccessEnd;
  /** The level the link stands at, or null when unknown. */
  readonly level: AuthMcpClientAccess | null;
  /** Null where the link may be an older one, which is left as it is. */
  readonly reason: string | null;
}

/**
 * The directions whose level the user's choice sets, read before the two are linked. A link the
 * other way that is already there keeps its level. `picked` says the user chose a level
 * themselves, which also applies to a link this way that turns out to be there already.
 */
export async function planLinkAccess(input: {
  readonly ends: readonly [LinkAccessEnd, LinkAccessEnd];
  readonly picked: boolean;
  readonly read: LinkAccessIO["read"];
}): Promise<ReadonlyArray<LinkDirection>> {
  const [source, target] = input.ends;
  const [forward, back] = await Promise.all([
    input.read(source.environmentId, target.environmentId),
    input.read(target.environmentId, source.environmentId),
  ]);
  const plan: Array<LinkDirection> = [];
  if (input.picked || !forward.known || forward.access === null) {
    plan.push({ from: source, to: target, checked: true });
  }
  if (!back.known || back.access === null) {
    plan.push({ from: target, to: source, checked: back.known });
  }
  return plan;
}

/**
 * Brings each planned direction to `access`, once the two are linked. A link already at that
 * level is left alone, so it stays one the servers look after themselves.
 */
export async function applyLinkAccess(input: {
  readonly plan: ReadonlyArray<LinkDirection>;
  readonly access: AuthMcpClientAccess;
  readonly io: LinkAccessIO;
}): Promise<ReadonlyArray<LinkAccessFailure>> {
  const { access, io } = input;
  const failures: Array<LinkAccessFailure> = [];
  // One after another: both may need a code from the other's server.
  for (const { from, to, checked } of input.plan) {
    const now = await io.read(from.environmentId, to.environmentId);
    const level = now.known ? now.access : null;
    if (level === access) continue;
    if (!checked) {
      failures.push({ from, to, level, reason: null });
      continue;
    }
    const reason = await io.set(from, to, access);
    if (reason !== null) failures.push({ from, to, level, reason });
  }
  return failures;
}
