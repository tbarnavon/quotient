// This server's own end of the encrypted link to paired phones. It is apart from the link of the
// Quotient core: its own identity, in its own file, and it leads only to this server's port.
// The relay is connected only while a phone is paired or an invitation is open.
// oxlint-disable effecttsgo/node-builtin-import -- a Node boundary like link.ts, outside any runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import type {
  PhoneLinkPhone,
  PhoneLinkStatus,
  PhoneLinkUnavailable,
} from "@t3tools/contracts";

import {
  forgetStoredEnvironment,
  Link,
  type LinkTiming,
  relayUrl,
  storedEnvironments,
} from "./link.ts";
import { PeerStreams } from "./streams.ts";
import { registerTunnelSocket } from "./tunnelSockets.ts";

const MAX_NAME = 80;
const MAX_LINK_NAME = 200;

/** A phone names itself: bounded, without control or direction-changing characters. */
export function phoneName(name: string): string {
  const clean = [...name.replace(/[\p{Cc}\p{Cf}]/gu, "")].slice(0, MAX_NAME).join("").trim();
  return clean.length === 0 ? "Phone" : clean;
}

/** A connection to this server that its request checks know comes from a paired phone. */
export function connectToServer(target: {
  readonly host: string;
  readonly port: number;
}): NodeNet.Socket {
  const socket = NodeNet.connect({ ...target, allowHalfOpen: true });
  socket.once("connect", () => registerTunnelSocket(socket));
  return socket;
}

export interface PhoneLinkHostOptions {
  /** Holds `link.json` and `settings.json`. */
  readonly directory: string;
  /** This computer's name, as the phone shows it. */
  readonly name: string;
  /** Where this server listens. */
  readonly target: { readonly host: string; readonly port: number };
  /** The relay from the environment or the build, used while none is saved. */
  readonly defaultRelayUrl: string | undefined;
  readonly unavailable: PhoneLinkUnavailable | null;
  readonly timing?: Partial<LinkTiming>;
}

interface Invitation {
  readonly id: string;
  readonly expiresAt: number;
  /** Withdraws the pairing code, when no phone used the invitation. */
  readonly discard: () => void;
}

export class PhoneLinkHost {
  private link: Link | undefined;
  private linkRelay: string | null = null;
  private readonly streams: PeerStreams;
  private invitation: Invitation | undefined;
  private paired: PhoneLinkStatus["paired"] = null;
  private generation = 0;
  private creating = 0;
  private failure: string | null = null;
  private closed = false;
  private readonly listeners = new Set<() => void>();

  private readonly options: PhoneLinkHostOptions;

  constructor(options: PhoneLinkHostOptions) {
    this.options = options;
    this.streams = new PeerStreams({
      send: (address, data) =>
        this.link === undefined
          ? Promise.reject(new Error("The link is closed"))
          : this.link.send(address, data),
      connect: () => connectToServer(options.target),
    });
  }

  /** Connects again for the phones paired before. */
  start(): void {
    if (this.options.unavailable !== null || this.closed) return;
    try {
      if (storedEnvironments(this.options.directory).length > 0) this.open(this.relay().url);
    } catch (error) {
      this.failure = message(error);
    }
    this.changed();
  }

  status(): PhoneLinkStatus {
    const { url, source, error } = this.relay();
    let phones: ReadonlyArray<PhoneLinkPhone> = [];
    let failure = this.failure ?? error;
    try {
      phones = (this.link?.list() ?? storedEnvironments(this.options.directory)).map((peer) => ({
        address: peer.address,
        name: phoneName(peer.name),
        online: peer.online,
        connected: peer.open,
      }));
    } catch (cause) {
      failure = message(cause);
    }
    const relays = this.link?.relays() ?? [];
    const relay = relays.find((candidate) => candidate.relay === url) ?? relays[0];
    return {
      unavailable: this.options.unavailable,
      relayUrl: url,
      relaySource: source,
      connection: relay === undefined || relay.state === "closed" ? "off" : relay.state,
      error: failure ?? relay?.error ?? null,
      phones,
      invitation:
        this.invitation === undefined
          ? null
          : { id: this.invitation.id, expiresAt: this.invitation.expiresAt },
      paired: this.paired,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setRelayUrl(value: string | null): void {
    const saved = value === null || value.trim() === "" ? null : relayUrl(value.trim());
    this.directory();
    const temporary = `${this.settingsPath()}.${NodeCrypto.randomUUID()}.tmp`;
    NodeFS.writeFileSync(temporary, `${JSON.stringify({ relayUrl: saved })}\n`, { mode: 0o600 });
    NodeFS.renameSync(temporary, this.settingsPath());
    this.failure = null;
    const next = this.relay().url;
    // The relay of an open link cannot be moved, and its invitation names the old one.
    if (this.link !== undefined && next !== this.linkRelay) {
      this.cancelInvitation();
      this.shut();
      this.start();
    }
    this.changed();
  }

  /**
   * A new invitation, replacing any open one. `discard` is called once if it ends without a phone,
   * also when this rejects.
   */
  async createInvitation(
    discard: () => void,
  ): Promise<{ readonly id: string; readonly link: string; readonly expiresAt: number }> {
    let kept = false;
    try {
      if (this.options.unavailable !== null || this.closed) {
        throw new Error("Pairing a phone is not available on this server.");
      }
      const relay = this.relay().url;
      if (relay === null) throw new Error("Set a relay address first.");
      this.cancelInvitation();
      const generation = ++this.generation;
      this.creating += 1;
      let text: string;
      let link: Link;
      try {
        link = this.open(relay);
        text = await link.createInvitation();
      } finally {
        this.creating -= 1;
      }
      const expiresAt = link.invitationExpires;
      if (generation !== this.generation || link !== this.link || expiresAt === undefined) {
        throw new Error("The invitation was replaced or cancelled.");
      }
      const id = NodeCrypto.randomUUID();
      this.invitation = { id, expiresAt, discard };
      kept = true;
      this.failure = null;
      this.changed();
      return { id, link: text, expiresAt };
    } finally {
      if (!kept) {
        discard();
        this.release();
      }
    }
  }

  /** Cancels the open invitation; with an id, only that one. */
  cancelInvitation(id?: string): void {
    if (id !== undefined && this.invitation?.id !== id) return;
    this.generation += 1;
    const invitation = this.invitation;
    this.invitation = undefined;
    this.link?.cancelInvitation();
    invitation?.discard();
    this.release();
    this.changed();
  }

  /** Forgets a phone and ends its streams at once. */
  removePhone(address: string): void {
    this.streams.closePeer(address);
    if (this.link === undefined) forgetStoredEnvironment(this.options.directory, address);
    else this.link.forget(address);
    if (this.paired?.address === address) this.paired = null;
    this.release();
    this.changed();
  }

  close(): void {
    if (this.closed) return;
    this.cancelInvitation();
    this.closed = true;
    this.shut();
    this.listeners.clear();
  }

  private relay(): {
    readonly url: string | null;
    readonly source: "settings" | "server" | null;
    readonly error: string | null;
  } {
    let saved: unknown;
    try {
      saved = (JSON.parse(NodeFS.readFileSync(this.settingsPath(), "utf8")) as { relayUrl?: unknown })
        .relayUrl;
    } catch {
      saved = undefined;
    }
    const [value, source] =
      typeof saved === "string"
        ? [saved, "settings" as const]
        : [this.options.defaultRelayUrl?.trim() || undefined, "server" as const];
    if (value === undefined) return { url: null, source: null, error: null };
    try {
      return { url: relayUrl(value), source, error: null };
    } catch (error) {
      return { url: null, source: null, error: message(error) };
    }
  }

  private settingsPath(): string {
    return NodePath.join(this.options.directory, "settings.json");
  }

  private directory(): void {
    NodeFS.mkdirSync(this.options.directory, { recursive: true, mode: 0o700 });
  }

  private open(relay: string | null): Link {
    if (this.link !== undefined && this.linkRelay === relay) return this.link;
    this.shut();
    const link = new Link({
      directory: this.options.directory,
      relay,
      name: [...this.options.name].slice(0, MAX_LINK_NAME).join(""),
      ...(this.options.timing === undefined ? {} : { timing: this.options.timing }),
    });
    this.link = link;
    this.linkRelay = relay;
    link.on("message", (address, data) => {
      if (this.link === link) this.streams.receive(address, data);
    });
    link.on("paired", (address) => {
      const invitation = this.invitation;
      if (this.link !== link || invitation === undefined) return;
      this.invitation = undefined;
      const name = link.list().find((peer) => peer.address === address)?.name ?? "";
      this.paired = { invitationId: invitation.id, address, name: phoneName(name) };
      this.changed();
    });
    link.on("change", () => {
      if (this.link !== link) return;
      const open = new Set(
        link
          .list()
          .filter((peer) => peer.open)
          .map((peer) => peer.address),
      );
      for (const address of this.streams.addresses()) {
        if (!open.has(address)) this.streams.closePeer(address);
      }
      const invitation = this.invitation;
      if (invitation !== undefined && link.invitationExpires === undefined) {
        this.invitation = undefined;
        invitation.discard();
        this.release();
      }
      this.changed();
    });
    return link;
  }

  /** Closes the link when no phone and no invitation needs it. */
  private release(): void {
    if (
      this.link !== undefined &&
      this.creating === 0 &&
      this.invitation === undefined &&
      this.link.list().length === 0
    ) {
      this.shut();
    }
  }

  private shut(): void {
    const link = this.link;
    this.link = undefined;
    this.linkRelay = null;
    this.streams.close();
    link?.close();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
