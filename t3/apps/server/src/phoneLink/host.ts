// This server's own end of the encrypted link to paired devices. It is apart from the link of the
// Quotient core: its own identity, in its own file, and its streams lead only to this server's
// port. A phone can open this computer. Two paired computers can each open the other, as far as
// the other allows, and their Quotient cores are paired with each other (`corePairing.ts`).
// The relay is connected only while a device is paired or an invitation is open.
// oxlint-disable effecttsgo/node-builtin-import -- a Node boundary like link.ts, outside any runtime.
// oxlint-disable effecttsgo/global-timers -- a plain module beside link.ts, outside any runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import {
  AuthStandardClientScopes,
  DEVICE_LINK_PATH_PREFIX,
  type DeviceAccess,
  type DeviceLinkStatus,
  type DeviceLinkUnavailable,
  type DeviceEnvironmentLinkState,
  EnvironmentId,
  type LinkedDevice,
  mcpClientScopes,
} from "@t3tools/contracts";
import { parseDevicePairing } from "@t3tools/shared/phoneLink";

import { CorePairing, type CoreEnvironments, type CoreTiming } from "./corePairing.ts";
import {
  answer,
  cleanText,
  DEVICE_API_PREFIX,
  encodeHello,
  type Hello,
  LINKS_DISABLED,
  parseCode,
  parseScopes,
  parseCorePairing,
  parseHello,
  parseLinkAnswer,
  peerRequest,
  PeerRequestError,
  RateLimit,
  readBody,
} from "./deviceApi.ts";
import { type DeviceRecord, DeviceStore, MAX_DEVICE_SESSIONS, newGrant } from "./deviceStore.ts";
import {
  PAIRED_LINK_ACCESS,
  type PairedComputersShape,
  type PairedLinkAccess,
  type PairedLinkAnswer,
  type ReportedLinkState,
} from "./pairedComputers.ts";
import {
  forgetStoredEnvironment,
  Link,
  type LinkTiming,
  type PairedEnvironment,
  relayUrl,
  storedEnvironments,
} from "@t3tools/shared/deviceLink/link";
import { proxyRequest, proxyUpgrade, splitDevicePath } from "@t3tools/shared/deviceLink/proxy";
import { PeerStreams } from "@t3tools/shared/deviceLink/streams";
import { isLinkRoutePath } from "../peer/linkRoutePaths.ts";
import type { PairingDevice } from "../persistence/AuthPairingLinks.ts";
import {
  isTunnelPeer,
  registerTunnelSocket,
  requestDevice,
  requestSocket,
  type TunnelHolder,
} from "./tunnelSockets.ts";

const MAX_NAME = 80;
const MAX_LINK_NAME = 200;
const CHANNEL_WAIT_MS = 10_000;
const API_TIMEOUT_MS = 15_000;
/** The other core's acceptance waits for its relay, for up to a minute. */
const CORE_PAIRING_TIMEOUT_MS = 75_000;

const NOT_SIGNED_OUT = "It is no longer let in, but could not be signed out. Try again.";

/** A device names itself: bounded, without control or direction-changing characters. */
export function phoneName(name: string, fallback = "Phone"): string {
  const clean = cleanText(name, MAX_NAME);
  return clean.length === 0 ? fallback : clean;
}

/** A connection to this server that its request checks know comes from a paired device. */
export function connectToServer(
  target: { readonly host: string; readonly port: number },
  device = "",
  holder?: TunnelHolder,
): NodeNet.Socket {
  const socket = NodeNet.connect({ ...target, allowHalfOpen: true });
  socket.once("connect", () => registerTunnelSocket(socket, device, holder));
  return socket;
}

export interface DeviceLinkHostOptions {
  /** Holds `link.json`, `settings.json` and `devices.json`. */
  readonly directory: string;
  /** This computer's name, as the other device shows it. */
  readonly name: string;
  /** Where this server listens. */
  readonly target: { readonly host: string; readonly port: number };
  /** The relay from the environment or the build, used while none is saved. */
  readonly defaultRelayUrl: string | undefined;
  readonly unavailable: DeviceLinkUnavailable | null;
  /** This server's environment, as other computers learn it. */
  readonly environmentId?: string;
  /** A one-time pairing code of this server with these scopes, for a paired computer. */
  readonly issueCode?: (scopes: ReadonlyArray<string>) => Promise<string>;
  /**
   * A one-time code of this server for a paired computer's environment link, at that level. Only
   * `holder` may use it, while it has that very permission. Absent while this server has linked
   * environments off.
   */
  readonly issueLinkCode?: (access: PairedLinkAccess, holder: PairingDevice) => Promise<string>;
  /** Whether a session of this server was ended, rather than expired. */
  readonly sessionState?: (sessionId: string) => Promise<"active" | "ended" | "gone">;
  /** Signs out sessions of this server; fails when one could not be. */
  readonly revokeSessions?: (ids: ReadonlyArray<string>) => Promise<void>;
  /** This server's Quotient core, if it has one now. */
  readonly core?: () => Promise<CoreEnvironments | undefined>;
  readonly timing?: Partial<LinkTiming>;
  readonly coreTiming?: Partial<CoreTiming>;
  /** How long opening a computer waits for the encrypted channel. */
  readonly channelWait?: number;
  /**
   * Calls `invalid` once a session of this server is revoked or expires; returns a cancel. The
   * paths a client was given end with its session.
   */
  readonly watchSession?: (
    sessionId: string,
    proofKeyThumbprint: string | undefined,
    invalid: () => void,
  ) => () => void;
}

/** The client of this server that asks: its session and what it may do. */
export interface DeviceCaller {
  readonly sessionId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly proofKeyThumbprint?: string | undefined;
}

/** A path to a paired computer, given to one client session. */
interface PathEntry {
  readonly secret: string;
  readonly address: string;
  readonly sessionId: string;
  /** Its open streams, cut when the path ends. */
  readonly streams: Set<NodeStream.Duplex>;
}

interface Invitation {
  readonly id: string;
  readonly expiresAt: number;
  /** What a computer that pairs through it may be given. */
  readonly scopes: ReadonlyArray<string>;
  /** Withdraws the pairing code, when no device used the invitation. */
  readonly discard: () => void;
}

/** The address inside a link invitation, read without trusting it. */
function invitationAddress(text: string): string | undefined {
  const prefix = "quotient-link:";
  if (!text.startsWith(prefix)) return undefined;
  try {
    const value = JSON.parse(Buffer.from(text.slice(prefix.length), "base64url").toString("utf8"));
    return typeof value?.address === "string" ? value.address : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a client's path to a paired computer leads to what that computer keeps for this server
 * itself: over the tunnel it could not tell the client from this server.
 */
function isBetweenServers(url: string): boolean {
  const path = splitDevicePath(url)?.path ?? "/";
  return path.startsWith(DEVICE_API_PREFIX) || isLinkRoutePath(path);
}

const standardScopes = (scopes: ReadonlyArray<string>) =>
  AuthStandardClientScopes.filter((scope) => scopes.includes(scope));

export class DeviceLinkHost implements TunnelHolder {
  private link: Link | undefined;
  private linkRelay: string | null = null;
  private readonly streams: PeerStreams;
  private readonly store: DeviceStore;
  private readonly pairing: CorePairing;
  private readonly limit = new RateLimit(30, 0.5);
  private invitation: Invitation | undefined;
  private paired: DeviceLinkStatus["paired"] = null;
  private joining: string | undefined;
  private generation = 0;
  private creating = 0;
  private failure: string | null = null;
  private closed = false;
  private readonly listeners = new Set<() => void>();
  /** Told of the same changes as `listeners`, without counting as someone who watches the tasks. */
  private readonly observers = new Set<() => void>();
  /** Per client session and paired computer, the secret of its path here. In memory only. */
  private readonly paths = new Map<string, PathEntry>();
  private readonly bySecret = new Map<string, PathEntry>();
  /** Per client session with a path, the cancel of its watch. */
  private readonly watches = new Map<string, () => void>();
  private readonly open = new Set<string>();
  /** Per computer, how often it came back since this server started. */
  private readonly connections = new Map<string, number>();
  /** Computers that came back and have not said hello since. */
  private readonly returned = new Set<string>();
  /** How the environment links to the paired computers stand, as `PeerAutoLinks` found them. */
  private readonly linkStates = new Map<string, ReportedLinkState>();
  private readonly announcing = new Map<string, Promise<Hello | undefined>>();
  private readonly again = new Set<string>();
  /** Computers being removed: another hello would tell them that they are still paired. */
  private readonly removing = new Set<string>();
  /** Devices whose oldest sessions are being signed out. */
  private readonly trimming = new Set<string>();

  private readonly options: DeviceLinkHostOptions;

  constructor(options: DeviceLinkHostOptions) {
    this.options = options;
    this.store = new DeviceStore(options.directory);
    this.streams = new PeerStreams({
      send: (address, data) =>
        this.link === undefined
          ? Promise.reject(new Error("The link is closed"))
          : this.link.send(address, data),
      connect: (address) => connectToServer(options.target, address, this),
      // A phone that is not allowed gets no stream; a computer still reaches the device API.
      accepts: (address) => {
        if (!this.isPaired(address)) return false;
        const record = this.record(address);
        return record.kind === "computer" || record.allowed;
      },
      dialHalf: (address) =>
        this.link !== undefined && this.record(address).kind === "computer"
          ? this.link.address < address
            ? 0
            : 1
          : undefined,
    });
    this.pairing = new CorePairing(
      {
        core: async () => (options.core === undefined ? undefined : options.core()),
        ownAddress: () => this.link?.address,
        computers: () =>
          this.peers()
            .filter((peer) => this.record(peer.address).kind === "computer")
            .map((peer) => ({ address: peer.address, record: this.record(peer.address), open: peer.open })),
        record: (address) => (this.isPaired(address) ? this.record(address) : undefined),
        update: (address, change) => {
          if (this.isPaired(address)) this.store.set(address, change);
        },
        name: () => options.name,
        // Without one of its own, the relay that a computer is already reached through.
        relay: () =>
          this.relay().url ??
          this.peers().find((peer) => {
            const record = this.record(peer.address);
            return record.kind === "computer" && !record.removedByPeer;
          })?.relay ??
          null,
        sendInvitation: async (address, link, core) => {
          await this.call(address, "core-pair", { link, address: core }, CORE_PAIRING_TIMEOUT_MS);
        },
        announce: (address) => void this.announce(address).catch(() => undefined),
        ask: (address) =>
          this.announce(address).then(
            (hello) => hello?.core,
            () => undefined,
          ),
        changed: () => this.changed(),
        watched: () => this.listeners.size > 0,
      },
      options.coreTiming,
    );
  }

  /** Connects again for the devices paired before. */
  start(): void {
    if (this.options.unavailable !== null || this.closed) return;
    try {
      const stored = storedEnvironments(this.options.directory);
      this.store.keepOnly(stored.map((peer) => peer.address));
      if (stored.length > 0) this.openLink(this.relay().url);
    } catch (error) {
      this.failure = message(error);
    }
    this.pairing.poke();
    this.changed();
  }

  /**
   * The status as one client sees it. A client that came through another computer's tunnel is
   * given no computers here: one hop only.
   */
  statusFor(caller: DeviceCaller): DeviceLinkStatus {
    const status = this.status();
    return this.throughComputer(caller)
      ? { ...status, devices: status.devices.filter((device) => device.kind !== "computer") }
      : status;
  }

  status(): DeviceLinkStatus {
    const { url, source, error } = this.relay();
    let devices: ReadonlyArray<LinkedDevice> = [];
    let failure = this.failure ?? error;
    try {
      devices = this.peers().map((peer) => this.describe(peer));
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
      devices,
      invitation:
        this.invitation === undefined
          ? null
          : { id: this.invitation.id, expiresAt: this.invitation.expiresAt },
      paired: this.paired,
      tasks: [...this.pairing.tasks()],
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    // The tasks are read while someone watches.
    if (this.listeners.size === 1) this.pairing.poke();
    return () => this.listeners.delete(listener);
  }

  /** The paired computers, for this server's own links to other environments. */
  readonly computers: PairedComputersShape = {
    list: () =>
      this.options.unavailable !== null
        ? undefined
        : this.peers().flatMap((peer) => {
            const record = this.record(peer.address);
            return record.kind !== "computer"
              ? []
              : [
                  {
                    address: peer.address,
                    environmentId: record.environmentId,
                    allowsThis: record.removedByPeer ? false : record.allowsThis,
                    connected: peer.open,
                    pairedAt: record.pairedAt,
                    connection: this.connections.get(peer.address) ?? 0,
                  },
                ];
          }),
    connect: async (address) => {
      this.usableComputer(address);
      await this.waitOpen(address, false);
      return this.streams.dial(address);
    },
    requestLink: async (address, held): Promise<PairedLinkAnswer> => {
      this.usableComputer(address);
      const answered = parseLinkAnswer(
        await this.call(address, "link", { v: 1, held }, API_TIMEOUT_MS),
      );
      if (answered === null) throw new Error("The other computer sent a malformed answer.");
      return answered;
    },
    report: (address, state) => {
      if (this.linkStates.get(address) === state || !this.isPaired(address)) return;
      this.linkStates.set(address, state);
      // Not the observers: they are what reports it.
      for (const listener of [...this.listeners]) listener();
    },
    observe: (listener) => this.observe(listener),
  };

  private observe(listener: () => void): () => void {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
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
   * A new invitation, replacing any open one. `discard` is called once if it ends without a
   * device, also when this rejects. A computer that pairs through it may be given `scopes`.
   */
  async createInvitation(
    discard: () => void,
    scopes: ReadonlyArray<string> = [],
  ): Promise<{ readonly id: string; readonly link: string; readonly expiresAt: number }> {
    let kept = false;
    try {
      if (this.options.unavailable !== null || this.closed) {
        throw new Error("Pairing a device is not available on this server.");
      }
      const relay = this.relay().url;
      if (relay === null) throw new Error("Set a relay address first.");
      this.cancelInvitation();
      const generation = ++this.generation;
      this.creating += 1;
      let text: string;
      let link: Link;
      try {
        link = this.openLink(relay);
        text = await link.createInvitation();
      } finally {
        this.creating -= 1;
      }
      const expiresAt = link.invitationExpires;
      if (generation !== this.generation || link !== this.link || expiresAt === undefined) {
        throw new Error("The invitation was replaced or cancelled.");
      }
      const id = NodeCrypto.randomUUID();
      this.invitation = { id, expiresAt, discard, scopes: standardScopes(scopes) };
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

  /**
   * Pairs with the computer that made a pairing text. `allow` lets it use this one, with at most
   * the caller's scopes. The text's own code is handed back, to open that computer through this
   * server. A caller that came through another computer may do this too, as it may invite one: it
   * introduces two computers it can use, and still reaches nothing further through this one.
   */
  async joinDevice(
    text: string,
    allow: boolean,
    caller: DeviceCaller,
  ): Promise<DeviceAccess> {
    const scopes = caller.scopes;
    const pairing = parseDevicePairing(text);
    if (pairing === null) throw new Error("This is not a pairing code from Quotient.");
    if (this.options.unavailable !== null || this.closed) {
      throw new Error("Pairing a device is not available on this server.");
    }
    const expected = invitationAddress(pairing.link);
    if (expected === undefined) throw new Error("This is not a pairing code from Quotient.");
    if (this.link?.address === expected) throw new Error("This pairing code was made here.");
    const granted = allow ? standardScopes(scopes) : [];
    this.creating += 1;
    this.joining = expected;
    let address: string;
    try {
      const link = this.link ?? this.openLink(this.relay().url);
      address = await link.acceptInvitation(pairing.link);
    } catch (error) {
      throw new Error(`Could not pair: ${message(error)}`, { cause: error });
    } finally {
      this.joining = undefined;
      this.creating -= 1;
      this.release();
    }
    this.store.set(address, {
      kind: "computer",
      // Known before, it still has to say so again: until then it does not know this one either.
      environmentId: null,
      allowed: allow,
      allowsThis: true,
      scopes: granted,
      grant: newGrant(),
      linkSession: null,
      removedByPeer: false,
      pairedAt: Date.now(),
    });
    this.linkStates.delete(address);
    this.changed();
    await this.waitOpen(address);
    await this.announce(address);
    const record = this.record(address);
    if (record.environmentId === null) {
      throw new Error(
        "Paired, but the other computer did not answer. Open it from Devices once it is online.",
      );
    }
    return {
      address,
      name: this.nameOf(address, "computer"),
      environmentId: EnvironmentId.make(record.environmentId),
      path: this.endpoint(address, caller),
      credential: pairing.token,
    };
  }

  /**
   * A fresh one-time code of a paired computer that allows this one, with no more than the
   * caller's own standard scopes.
   */
  async openDevice(address: string, caller: DeviceCaller): Promise<DeviceAccess> {
    this.requireDirect(caller);
    const record = this.usableComputer(address);
    const scopes = standardScopes(caller.scopes);
    if (scopes.length === 0) throw new Error("This session cannot open other computers.");
    await this.waitOpen(address);
    let credential: string | null;
    try {
      credential = parseCode(await this.call(address, "code", { scopes }, API_TIMEOUT_MS));
    } catch (error) {
      if (error instanceof PeerRequestError && error.status === 403) {
        throw new Error("That computer does not let this one open it.", { cause: error });
      }
      throw error;
    }
    if (credential === null) throw new Error("The other computer sent a malformed answer.");
    const environmentId = this.record(address).environmentId ?? record.environmentId;
    if (environmentId === null) throw new Error("The other computer has not said who it is yet.");
    return {
      address,
      name: this.nameOf(address, "computer"),
      environmentId: EnvironmentId.make(environmentId),
      path: this.endpoint(address, caller),
      credential,
    };
  }

  /** The path that leads to a paired computer, once its channel is open. */
  async resolveEndpoint(address: string, caller: DeviceCaller): Promise<{ readonly path: string }> {
    this.requireDirect(caller);
    this.usableComputer(address);
    await this.waitOpen(address);
    return { path: this.endpoint(address, caller) };
  }

  /** The one permission of a device here: opening this computer and sending it work. */
  async setAllowed(address: string, allowed: boolean): Promise<void> {
    this.requirePaired(address);
    const errors: Array<string> = [];
    let signedOut = true;
    if (allowed) {
      this.store.set(address, { allowed });
    } else {
      this.disallow(address);
      this.streams.closeOpenedBy(address);
      signedOut = await this.revoke(address).then(
        () => true,
        () => false,
      );
    }
    this.changed();
    await this.pairing.applyAllowed(address).catch((error) => errors.push(message(error)));
    if (this.record(address).kind === "computer") {
      await this.announce(address).catch(() => undefined);
    }
    if (!signedOut) throw new Error(NOT_SIGNED_OUT);
    if (errors.length > 0) {
      throw new Error(`Saved, but the orchestrator could not be changed: ${errors[0]}`);
    }
  }

  /** Ends a pairing: signs the device out, stops its work and tells it, if it is online. */
  async removeDevice(address: string): Promise<void> {
    this.requirePaired(address);
    this.removing.add(address);
    try {
      await this.endPairing(address);
    } finally {
      this.removing.delete(address);
    }
  }

  private async endPairing(address: string): Promise<void> {
    const record = this.record(address);
    if (record.kind === "computer" && this.isOpen(address)) {
      await this.call(address, "removed", {}, 3000).catch(() => undefined);
    }
    // Nothing more is issued to it while its sessions end.
    this.disallow(address);
    this.streams.closePeer(address);
    // Forgotten only once it is signed out: afterwards nothing here knows its sessions.
    await this.revoke(address).catch((cause) => {
      this.changed();
      throw new Error(NOT_SIGNED_OUT, { cause });
    });
    let coreError: string | undefined;
    await this.pairing.forget(address, record).catch((error) => {
      coreError = message(error);
    });
    if (this.link === undefined) forgetStoredEnvironment(this.options.directory, address);
    else this.link.forget(address);
    this.store.delete(address);
    this.dropPaths((entry) => entry.address === address);
    this.limit.forget(address);
    this.open.delete(address);
    this.connections.delete(address);
    this.returned.delete(address);
    this.linkStates.delete(address);
    if (this.paired?.address === address) this.paired = null;
    this.release();
    this.changed();
    if (coreError !== undefined) {
      throw new Error(`Removed, but the orchestrator still lists it: ${coreError}`);
    }
  }

  /** Kept for the phone release: removing a phone is removing a device. */
  removePhone(address: string): Promise<void> {
    return this.removeDevice(address);
  }

  stopTask(id: string): Promise<void> {
    return this.pairing.stopTask(id);
  }

  /** The name of what a device may do here now; undefined for one that may do nothing. */
  grantOf(device: string): string | undefined {
    return this.permits(device) ? this.record(device).grant : undefined;
  }

  isComputer(device: string): boolean {
    return this.isPaired(device) && this.record(device).kind === "computer";
  }

  /**
   * Remembers a session this server issued over a device's tunnel, under the permission the
   * device had when it asked. False, and the session is ended, when that is over.
   */
  recordSession(
    device: string,
    sessionId: string,
    environmentLink: boolean,
    grant: string | undefined,
  ): boolean {
    if (grant === undefined || this.grantOf(device) !== grant) {
      void this.options.revokeSessions?.([sessionId]).catch(() => undefined);
      return false;
    }
    const { sessions } = this.record(device);
    this.store.set(device, {
      sessions: [...sessions.filter((id) => id !== sessionId), sessionId],
      ...(environmentLink ? { linkSession: sessionId } : {}),
    });
    if (sessions.length >= MAX_DEVICE_SESSIONS) {
      void this.trimSessions(device).catch(() => undefined);
    }
    return true;
  }

  /** Forgets the sessions that are over, then signs out the oldest beyond the limit. */
  private async trimSessions(device: string): Promise<void> {
    const { sessionState, revokeSessions } = this.options;
    if (this.trimming.has(device) || revokeSessions === undefined) return;
    this.trimming.add(device);
    try {
      while (this.isPaired(device) && this.record(device).sessions.length > MAX_DEVICE_SESSIONS) {
        const { sessions, linkSession } = this.record(device);
        const live: Array<string> = [];
        for (const id of sessions) {
          if (sessionState === undefined || (await sessionState(id)) === "active") live.push(id);
        }
        const excess = live
          .filter((id) => id !== linkSession)
          .slice(0, Math.max(0, live.length - MAX_DEVICE_SESSIONS));
        if (excess.length > 0) await revokeSessions(excess);
        const kept = new Set(live.filter((id) => !excess.includes(id)));
        this.forgetSessions(
          device,
          sessions.filter((id) => !kept.has(id)),
        );
      }
    } finally {
      this.trimming.delete(device);
    }
  }

  private forgetSessions(device: string, over: ReadonlyArray<string>): void {
    if (!this.isPaired(device)) return;
    const { sessions } = this.record(device);
    this.store.set(device, { sessions: sessions.filter((id) => !over.includes(id)) });
  }

  /**
   * Takes the requests that are this module's: the paths to paired computers, the device API,
   * and every request over the tunnel of a device that is not allowed. False leaves it to the app.
   */
  handleRequest(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse): boolean {
    const url = request.url ?? "";
    const tunneled = isTunnelPeer(requestSocket(request));
    if (url.startsWith(DEVICE_LINK_PATH_PREFIX)) {
      proxyRequest(
        (secret) =>
          isBetweenServers(url) ? undefined : this.dialSecret(secret, request, tunneled),
        request,
        response,
      );
      return true;
    }
    const device = tunneled ? requestDevice(request) : undefined;
    if (url.startsWith(DEVICE_API_PREFIX)) {
      if (device === undefined) {
        request.resume();
        answer(response, 404);
      } else {
        void this.api(device, request, response).catch(() => answer(response, 500));
      }
      return true;
    }
    if (tunneled && (device === undefined || !this.permits(device))) {
      request.resume();
      answer(response, 403, { error: "This computer does not let yours use it." });
      return true;
    }
    return false;
  }

  handleUpgrade(request: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head: Buffer): boolean {
    const url = request.url ?? "";
    const tunneled = isTunnelPeer(requestSocket(request));
    const reject = (status: string) => {
      socket.on("error", () => undefined);
      socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return true;
    };
    if (url.startsWith(DEVICE_LINK_PATH_PREFIX)) {
      proxyUpgrade(
        (secret) =>
          isBetweenServers(url) ? undefined : this.dialSecret(secret, request, tunneled),
        request,
        socket,
        head,
      );
      return true;
    }
    if (url.startsWith(DEVICE_API_PREFIX)) return reject("404 Not Found");
    if (tunneled) {
      const device = requestDevice(request);
      if (device === undefined || !this.permits(device)) return reject("403 Forbidden");
    }
    return false;
  }

  close(): void {
    if (this.closed) return;
    this.cancelInvitation();
    this.closed = true;
    this.dropPaths(() => true);
    this.pairing.close();
    this.shut();
    this.listeners.clear();
    this.observers.clear();
  }

  // The device API, as the other computer calls it.

  private async api(
    device: string,
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ): Promise<void> {
    if (!this.isPaired(device)) {
      request.resume();
      return answer(response, 404);
    }
    if (!this.limit.take(device)) {
      request.resume();
      return answer(response, 429, { error: "Too many requests." });
    }
    if (request.method !== "POST") {
      request.resume();
      return answer(response, 405);
    }
    let body: unknown;
    try {
      body = await readBody(request);
    } catch {
      return answer(response, 400, { error: "Malformed request." });
    }
    const route = (request.url ?? "").slice(DEVICE_API_PREFIX.length).split("?")[0];
    switch (route) {
      case "hello": {
        const hello = parseHello(body);
        if (hello === null) return answer(response, 400, { error: "Malformed request." });
        // It says hello when it starts, also when its channel here never closed in between.
        if (!this.returned.delete(device) && this.linkStates.get(device) !== "linked") {
          this.countConnection(device);
        }
        this.applyHello(device, hello);
        return answer(response, 200, encodeHello(this.hello(device)));
      }
      case "code": {
        const record = this.record(device);
        // Never more than standard scopes, what it was given here, and what its client holds.
        const requested = parseScopes(body);
        const scopes = standardScopes(record.scopes).filter(
          (scope) => requested === undefined || requested.includes(scope),
        );
        if (record.kind !== "computer" || !record.allowed || scopes.length === 0) {
          return answer(response, 403, { error: "This computer does not let yours open it." });
        }
        if (this.options.issueCode === undefined) return answer(response, 503);
        const credential = await this.options.issueCode(scopes).catch(() => undefined);
        return credential === undefined
          ? answer(response, 503, { error: "Could not create a pairing code." })
          : answer(response, 200, { credential });
      }
      case "link": {
        const answered = await this.linkAnswer(
          device,
          (body as { readonly held?: unknown } | null)?.held === true,
        );
        return answered === undefined
          ? answer(response, 403, {
              error: "This computer does not let yours link to it.",
              ...(this.options.issueLinkCode === undefined ? { code: LINKS_DISABLED } : {}),
            })
          : answer(response, 200, answered);
      }
      case "core-pair": {
        const pairing = parseCorePairing(body);
        if (pairing === null) return answer(response, 400, { error: "Malformed request." });
        try {
          await this.pairing.accept(device, pairing.link, pairing.address);
          return answer(response, 200, {});
        } catch (error) {
          return answer(response, 409, { error: cleanText(message(error), 200) });
        }
      }
      case "removed": {
        if (this.record(device).kind === "computer") {
          this.store.set(device, { removedByPeer: true, allowsThis: false });
          this.changed();
        }
        return answer(response, 200, {});
      }
      default:
        return answer(response, 404);
    }
  }

  /** Undefined when that computer gets no link here. */
  private async linkAnswer(device: string, held: boolean): Promise<PairedLinkAnswer | undefined> {
    const { issueLinkCode, sessionState } = this.options;
    const { linkSession } = this.record(device);
    if (issueLinkCode === undefined || this.linkAccess(device) === undefined) return undefined;
    const state =
      linkSession === null || sessionState === undefined ? "gone" : await sessionState(linkSession);
    if (state === "ended") return { state: "ended" };
    if (state === "active" && held) return { state: "live" };
    const access = this.linkAccess(device);
    const grant = this.grantOf(device);
    if (access === undefined || grant === undefined) return undefined;
    const credential = await issueLinkCode(access, { device, grant });
    // Its permission changed meanwhile, which made this code useless.
    return this.grantOf(device) === grant
      ? { state: "code", credential, access }
      : this.linkAnswer(device, held);
  }

  /** The highest level a link by itself gets that stays within what the computer was given here. */
  private linkAccess(device: string): PairedLinkAccess | undefined {
    const record = this.record(device);
    if (record.kind !== "computer" || !this.permits(device)) return undefined;
    const granted: ReadonlyArray<string> = standardScopes(record.scopes);
    return PAIRED_LINK_ACCESS.find((access) =>
      mcpClientScopes(access).every((scope) => granted.includes(scope)),
    );
  }

  private applyHello(device: string, hello: Hello): void {
    this.store.set(device, {
      kind: "computer",
      environmentId: hello.environmentId,
      allowsThis: hello.allowed,
      core: hello.core,
      coreKnown: !hello.coreUnknown,
      removedByPeer: false,
    });
    this.pairing.poke();
    this.changed();
  }

  private hello(device: string): Hello {
    const record = this.record(device);
    const core = this.pairing.coreFor(record);
    return {
      kind: "computer",
      environmentId: this.options.environmentId ?? "",
      allowed: record.allowed,
      core: core ?? null,
      coreUnknown: core === undefined,
    };
  }

  /** Tells a paired computer about this one, and learns about it from the answer. */
  private announce(address: string): Promise<Hello | undefined> {
    const running = this.announcing.get(address);
    if (running !== undefined) {
      this.again.add(address);
      return running;
    }
    const run = (async () => {
      // Listed before it starts, so that no caller waits on a run that is already over.
      await Promise.resolve();
      let hello: Hello | null;
      try {
        do {
          this.again.delete(address);
          if (!this.isPaired(address) || this.record(address).kind !== "computer") return undefined;
          if (this.record(address).removedByPeer || !this.isOpen(address)) return undefined;
          if (this.removing.has(address)) return undefined;
          const answerValue = await this.call(
            address,
            "hello",
            encodeHello(this.hello(address)),
            API_TIMEOUT_MS,
          );
          // It ended the pairing after this answer.
          if (this.record(address).removedByPeer) return undefined;
          hello = parseHello(answerValue);
          if (hello !== null) this.applyHello(address, hello);
        } while (this.again.has(address));
        return hello ?? undefined;
      } finally {
        this.announcing.delete(address);
      }
    })();
    this.announcing.set(address, run);
    return run;
  }

  private call(address: string, path: string, body: unknown, timeout: number): Promise<unknown> {
    return peerRequest(() => this.streams.dial(address), path, body, timeout);
  }

  // Devices.

  private peers(): ReadonlyArray<PairedEnvironment> {
    return this.link?.list() ?? storedEnvironments(this.options.directory);
  }

  private isPaired(address: string): boolean {
    return this.peers().some((peer) => peer.address === address);
  }

  private record(address: string): DeviceRecord {
    return this.store.get(address);
  }

  private permits(device: string): boolean {
    return this.isPaired(device) && this.record(device).allowed;
  }

  private isOpen(address: string): boolean {
    return this.link?.list().some((peer) => peer.address === address && peer.open) === true;
  }

  private nameOf(address: string, kind: "phone" | "computer"): string {
    const peer = this.peers().find((entry) => entry.address === address);
    return phoneName(peer?.name ?? "", kind === "phone" ? "Phone" : "Computer");
  }

  private describe(peer: PairedEnvironment): LinkedDevice {
    const record = this.record(peer.address);
    const computer = record.kind === "computer";
    return {
      address: peer.address,
      name: this.nameOf(peer.address, record.kind),
      kind: record.kind,
      online: peer.online,
      connected: peer.open,
      allowed: record.allowed,
      allowsThis: computer ? (record.removedByPeer ? false : record.allowsThis) : null,
      environmentId:
        computer && record.environmentId !== null ? EnvironmentId.make(record.environmentId) : null,
      orchestrator: computer ? this.pairing.state(record) : null,
      environmentLink: computer ? this.linkState(peer, record) : null,
      ...(computer &&
      this.options.issueLinkCode !== undefined &&
      record.environmentId !== null &&
      record.allowsThis === true &&
      !record.removedByPeer
        ? { linkable: true }
        : {}),
    };
  }

  /** What the pairing itself tells comes first: it is newer than what the last attempt found. */
  private linkState(peer: PairedEnvironment, record: DeviceRecord): DeviceEnvironmentLinkState {
    if (this.options.issueLinkCode === undefined) return "disabled";
    if (record.removedByPeer) return "not-allowed";
    if (!peer.open) return "offline";
    if (record.allowsThis === false) return "not-allowed";
    return this.linkStates.get(peer.address) ?? "linking";
  }

  private countConnection(address: string): void {
    this.connections.set(address, (this.connections.get(address) ?? 0) + 1);
  }

  private requirePaired(address: string): void {
    if (!this.isPaired(address)) throw new Error("This device is not paired.");
  }

  private usableComputer(address: string): DeviceRecord {
    this.requirePaired(address);
    const record = this.record(address);
    if (record.kind !== "computer") throw new Error("A phone has nothing to open.");
    if (record.removedByPeer) throw new Error("That computer ended the pairing. Remove it here.");
    return record;
  }

  /** Takes the permission away. Codes and sign-ins still pending under it are over with it. */
  private disallow(address: string): void {
    this.store.set(address, { allowed: false, grant: newGrant() });
  }

  /** Signs the device out. Call it once disallowed, so that no session is added meanwhile. */
  private async revoke(address: string): Promise<void> {
    const { sessions, linkSession } = this.record(address);
    // A link someone ended here stays ended; one that ends with this may be made again.
    const linkEnded =
      linkSession === null || (await this.options.sessionState?.(linkSession)) === "ended";
    const ids = linkEnded ? sessions : [...new Set([...sessions, linkSession])];
    if (ids.length === 0) return;
    await this.options.revokeSessions?.(ids);
    this.forgetSessions(address, ids);
    // Allowed again meanwhile, it may already have a new one.
    if (!linkEnded && this.isPaired(address) && this.record(address).linkSession === linkSession) {
      this.store.set(address, { linkSession: null });
    }
  }

  private waitOpen(address: string, reconnect = true): Promise<void> {
    const wait = this.options.channelWait ?? CHANNEL_WAIT_MS;
    if (this.isOpen(address)) return Promise.resolve();
    if (reconnect) this.link?.reconnect();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error("That computer is not reachable right now. Is it online?"));
      }, wait);
      const unsubscribe = this.observe(() => {
        if (!this.isOpen(address)) return;
        clearTimeout(timer);
        unsubscribe();
        resolve();
      });
    });
  }

  /** Sessions issued over a device's tunnel, by session. */
  private sessionDevice(sessionId: string): string | undefined {
    return this.peers()
      .map((peer) => peer.address)
      .find((address) => this.record(address).sessions.includes(sessionId));
  }

  /** Whether a client came through another computer: it gets no further computers here. */
  private throughComputer(caller: DeviceCaller): boolean {
    const device = this.sessionDevice(caller.sessionId);
    return device !== undefined && this.record(device).kind === "computer";
  }

  private requireDirect(caller: DeviceCaller): void {
    if (this.throughComputer(caller)) {
      throw new Error(
        "You reached this computer through another one, so its other computers cannot be opened from here.",
      );
    }
  }

  private endpoint(address: string, caller: DeviceCaller): string {
    const key = `${caller.sessionId}\n${address}`;
    let entry = this.paths.get(key);
    if (entry === undefined) {
      entry = {
        secret: NodeCrypto.randomBytes(32).toString("base64url"),
        address,
        sessionId: caller.sessionId,
        streams: new Set(),
      };
      this.paths.set(key, entry);
      this.bySecret.set(entry.secret, entry);
    }
    if (!this.watches.has(caller.sessionId) && this.options.watchSession !== undefined) {
      const sessionId = caller.sessionId;
      // Set before watching: a session that is already gone calls back at once.
      this.watches.set(sessionId, () => undefined);
      const cancel = this.options.watchSession(sessionId, caller.proofKeyThumbprint, () =>
        this.dropPaths((candidate) => candidate.sessionId === sessionId),
      );
      if (this.watches.has(sessionId)) this.watches.set(sessionId, cancel);
      else cancel();
    }
    return `${DEVICE_LINK_PATH_PREFIX}${entry.secret}/`;
  }

  /** Ends paths, with their open streams and WebSockets, and the watches nothing needs now. */
  private dropPaths(which: (entry: PathEntry) => boolean): void {
    for (const [key, entry] of [...this.paths]) {
      if (!which(entry)) continue;
      this.paths.delete(key);
      this.bySecret.delete(entry.secret);
      for (const stream of entry.streams) stream.destroy();
      entry.streams.clear();
    }
    const live = new Set([...this.paths.values()].map((entry) => entry.sessionId));
    for (const [sessionId, cancel] of [...this.watches]) {
      if (live.has(sessionId)) continue;
      this.watches.delete(sessionId);
      cancel();
    }
  }

  private dialSecret(
    secret: string,
    request: NodeHttp.IncomingMessage,
    tunneled: boolean,
  ): (() => NodeStream.Duplex) | undefined {
    if (secret === "") return undefined;
    const entry = this.bySecret.get(secret);
    if (entry === undefined || this.link === undefined || !this.isPaired(entry.address)) {
      return undefined;
    }
    const record = this.record(entry.address);
    if (record.kind !== "computer" || record.removedByPeer) return undefined;
    if (tunneled) {
      // Over a tunnel only the allowed phone whose session holds the path; never a computer.
      const device = requestDevice(request);
      if (device === undefined || !this.permits(device) || this.record(device).kind !== "phone") {
        return undefined;
      }
      if (this.sessionDevice(entry.sessionId) !== device) return undefined;
    }
    return () => {
      const stream = this.streams.dial(entry.address);
      entry.streams.add(stream);
      stream.once("close", () => entry.streams.delete(stream));
      // A path that ended meanwhile takes no new stream.
      if (this.bySecret.get(secret) !== entry) stream.destroy();
      return stream;
    };
  }

  // The link.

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

  private openLink(relay: string | null): Link {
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
      if (this.link !== link || address === this.joining) return;
      const invitation = this.invitation;
      if (invitation === undefined) return;
      this.invitation = undefined;
      // Paired again: of what was known of it before, only its sessions are still to be ended.
      const { sessions, linkSession } = this.record(address);
      this.store.delete(address);
      this.linkStates.delete(address);
      this.store.set(address, {
        kind: "phone",
        allowed: true,
        scopes: invitation.scopes,
        grant: newGrant(),
        sessions:
          linkSession === null || sessions.includes(linkSession)
            ? sessions
            : [...sessions, linkSession],
        pairedAt: Date.now(),
      });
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
      for (const address of open) {
        if (this.open.has(address)) continue;
        this.countConnection(address);
        this.returned.add(address);
        // Going online is announced, and may let the orchestrators pair.
        if (this.record(address).kind === "computer") {
          void this.announce(address).catch(() => undefined);
          this.pairing.poke();
        }
      }
      this.open.clear();
      for (const address of open) this.open.add(address);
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

  /** Closes the link when no device and no invitation needs it. */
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
    this.open.clear();
    this.streams.close();
    link?.close();
  }

  private changed(): void {
    for (const listener of [...this.listeners, ...this.observers]) listener();
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
