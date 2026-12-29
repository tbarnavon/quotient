// What this server knows about each paired device beyond the link itself, in `devices.json`
// beside `link.json`. A pairing without an entry is a phone paired by an earlier release.
// oxlint-disable effecttsgo/node-builtin-import -- a plain file next to link.json.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface PeerCore {
  /** The other computer's Quotient core, by its link address. */
  readonly address: string;
  /** Whether that core is paired with this computer's core. */
  readonly paired: boolean;
}

export interface DeviceRecord {
  readonly kind: "phone" | "computer";
  /** Whether it may open this computer and, from a computer, send work here. */
  readonly allowed: boolean;
  /** Whether a computer lets this one use it; null while unknown. */
  readonly allowsThis: boolean | null;
  readonly environmentId: string | null;
  /** The other computer's core, as it last announced it; null when it has none or for a phone. */
  readonly core: PeerCore | null;
  /** Whether the other computer ever announced its core, so that null means "none". */
  readonly coreKnown: boolean;
  /** This server paired the two cores, so it may undo that pairing. */
  readonly coreAuto: boolean;
  /** What a one-time code made for it may grant: never more than whoever paired it held. */
  readonly scopes: ReadonlyArray<string>;
  /** Names its permission here. A new one is given whenever that is taken away or paired anew. */
  readonly grant: string;
  /** Sessions this server issued over its tunnel. One leaves only once it is over. */
  readonly sessions: ReadonlyArray<string>;
  /** The session of the other computer's environment link to this one, until it is taken away here. */
  readonly linkSession: string | null;
  /** The other computer ended the pairing. */
  readonly removedByPeer: boolean;
  /** When it was paired; 0 for a pairing made before this was kept. */
  readonly pairedAt: number;
}

/** Past this many live sessions, a device's oldest are signed out. */
export const MAX_DEVICE_SESSIONS = 200;

export const newGrant = (): string => NodeCrypto.randomUUID();

export const phoneRecord = (): DeviceRecord => ({
  kind: "phone",
  allowed: true,
  allowsThis: null,
  environmentId: null,
  core: null,
  coreKnown: false,
  coreAuto: false,
  scopes: [],
  grant: "",
  sessions: [],
  linkSession: null,
  removedByPeer: false,
  pairedAt: 0,
});

const strings = (value: unknown, limit = Infinity): ReadonlyArray<string> =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string").slice(-limit)
    : [];

function record(value: unknown): DeviceRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const base = phoneRecord();
  const core =
    typeof raw.core === "object" &&
    raw.core !== null &&
    typeof (raw.core as Record<string, unknown>).address === "string"
      ? {
          address: (raw.core as Record<string, unknown>).address as string,
          paired: (raw.core as Record<string, unknown>).paired === true,
        }
      : null;
  return {
    kind: raw.kind === "computer" ? "computer" : "phone",
    allowed: typeof raw.allowed === "boolean" ? raw.allowed : base.allowed,
    allowsThis: typeof raw.allowsThis === "boolean" ? raw.allowsThis : null,
    environmentId: typeof raw.environmentId === "string" ? raw.environmentId : null,
    core,
    coreKnown: raw.coreKnown === true,
    coreAuto: raw.coreAuto === true,
    scopes: strings(raw.scopes, 32),
    grant: typeof raw.grant === "string" ? raw.grant : base.grant,
    sessions: strings(raw.sessions),
    linkSession: typeof raw.linkSession === "string" ? raw.linkSession : null,
    removedByPeer: raw.removedByPeer === true,
    pairedAt: typeof raw.pairedAt === "number" ? raw.pairedAt : 0,
  };
}

export class DeviceStore {
  private readonly path: string;
  private cache: Map<string, DeviceRecord> | undefined;

  constructor(directory: string) {
    this.path = NodePath.join(directory, "devices.json");
  }

  /** The record of a paired device; a pairing without one is an allowed phone. */
  get(address: string): DeviceRecord {
    return this.load().get(address) ?? phoneRecord();
  }

  has(address: string): boolean {
    return this.load().has(address);
  }

  set(address: string, change: Partial<DeviceRecord>): DeviceRecord {
    const next = { ...this.get(address), ...change };
    const all = new Map(this.load());
    all.set(address, next);
    this.write(all);
    return next;
  }

  delete(address: string): void {
    if (!this.load().has(address)) return;
    const all = new Map(this.load());
    all.delete(address);
    this.write(all);
  }

  /** Drops entries of pairings the link no longer has. */
  keepOnly(addresses: ReadonlyArray<string>): void {
    const keep = new Set(addresses);
    const all = this.load();
    if ([...all.keys()].every((address) => keep.has(address))) return;
    this.write(new Map([...all].filter(([address]) => keep.has(address))));
  }

  private load(): Map<string, DeviceRecord> {
    if (this.cache !== undefined) return this.cache;
    const all = new Map<string, DeviceRecord>();
    let text: string | undefined;
    try {
      text = NodeFS.readFileSync(this.path, "utf8");
    } catch {
      text = undefined;
    }
    if (text !== undefined) {
      try {
        const parsed = JSON.parse(text) as { devices?: Record<string, unknown> };
        for (const [address, value] of Object.entries(parsed.devices ?? {})) {
          const entry = record(value);
          if (entry !== undefined) all.set(address, entry);
        }
      } catch {
        // An unreadable file loses what it said: the pairings themselves are in link.json.
      }
    }
    this.cache = all;
    return all;
  }

  private write(all: Map<string, DeviceRecord>): void {
    NodeFS.mkdirSync(NodePath.dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${NodeCrypto.randomUUID()}.tmp`;
    const content = `${JSON.stringify({ v: 1, devices: Object.fromEntries(all) })}\n`;
    try {
      NodeFS.writeFileSync(temporary, content, { mode: 0o600 });
      NodeFS.renameSync(temporary, this.path);
    } catch (error) {
      NodeFS.rmSync(temporary, { force: true });
      throw error;
    }
    this.cache = all;
  }
}
