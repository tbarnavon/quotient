// The side of the encrypted link that only opens other computers, as a phone does: it accepts
// invitations, never makes any, and lets no peer open anything here. For the desktop app, which
// has no server of its own while the local environment is off.
//
// Each paired computer is reached at `http://127.0.0.1:<port>/device-link/<secret>/`, the same
// path and the same proxy a server uses for its clients. The secret is made for each run and is
// known only to this app, so another program on this computer cannot use the port.
// The invitation is a password: it is not logged, stored or put into an error here.
// oxlint-disable effecttsgo/node-builtin-import -- raw Node HTTP over link streams.
// oxlint-disable effecttsgo/global-timers -- a plain module beside link.ts, outside any runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import { DEVICE_LINK_PATH_PREFIX } from "@t3tools/contracts";

import { Link, LinkError, type LinkStorage, type LinkTiming } from "./link.ts";
import type { Aead } from "./link-noise.ts";
import { proxyRequest, proxyUpgrade, splitDevicePath } from "./proxy.ts";
import { PeerStreams } from "./streams.ts";

export type DeviceLinkClientErrorCode =
  | "ERR_LINK_INVALID"
  | "ERR_LINK_REFUSED"
  | "ERR_LINK_TIMEOUT"
  | "ERR_LINK_RELAY"
  | "ERR_LINK_UNKNOWN"
  | "ERR_LINK_STORAGE";

export class DeviceLinkClientError extends Error {
  readonly code: DeviceLinkClientErrorCode;
  constructor(code: DeviceLinkClientErrorCode, message: string) {
    super(message);
    this.name = "DeviceLinkClientError";
    this.code = code;
  }
}

const CODES = {
  invalid: "ERR_LINK_INVALID",
  refused: "ERR_LINK_REFUSED",
  timeout: "ERR_LINK_TIMEOUT",
  relay: "ERR_LINK_RELAY",
  storage: "ERR_LINK_STORAGE",
} as const;

/** How long a request waits for the encrypted channel, such as just after a start. */
const CHANNEL_WAIT_MS = 10_000;
const MAX_CONNECTIONS = 256;
const MAX_HEADER = 16 * 1024;

export interface DeviceLinkClientOptions {
  /** Keeps the identity and the pairings. It throws when that is not possible. */
  readonly storage: LinkStorage;
  /** What the other computers call this one. */
  readonly name: string;
  /** The web origins that may use the listener. Requests without an origin are let through. */
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly aead?: Aead;
  readonly timing?: Partial<LinkTiming>;
  readonly channelWaitMs?: number;
  readonly onChange?: () => void;
}

export interface DeviceLinkEndpoint {
  readonly port: number;
  /** The computer's path on the port, with its secret. */
  readonly path: string;
}

export interface DeviceLinkPeer {
  readonly address: string;
  readonly name: string;
  readonly port: number | null;
  readonly online: boolean;
  /** Whether the encrypted channel is up. */
  readonly open: boolean;
}

export class DeviceLinkClient {
  private readonly link: Link;
  private readonly streams: PeerStreams;
  private readonly server: NodeHttp.Server;
  private readonly sockets = new Set<NodeStream.Duplex>();
  private readonly secrets = new Map<string, string>();
  private readonly bySecret = new Map<string, string>();
  private readonly waiting = new Set<() => void>();
  private readonly options: DeviceLinkClientOptions;
  private listening: Promise<number> | undefined;
  private port: number | null = null;
  private closed = false;

  constructor(options: DeviceLinkClientOptions) {
    this.options = options;
    try {
      this.link = new Link({
        storage: options.storage,
        name: options.name,
        ...(options.aead === undefined ? {} : { aead: options.aead }),
        ...(options.timing === undefined ? {} : { timing: options.timing }),
      });
    } catch {
      // The cause is left out: it could quote what is stored.
      throw new DeviceLinkClientError("ERR_LINK_STORAGE", "The saved pairings cannot be used.");
    }
    this.streams = new PeerStreams({
      send: (address, data) => this.link.send(address, data),
      connect: () => {
        throw new Error("Nothing can be opened here.");
      },
      accepts: () => false,
      dialHalf: () => 0,
    });
    this.link.on("message", (address, data) => this.streams.receive(address, data));
    this.link.on("change", () => this.changed());
    this.server = NodeHttp.createServer({ maxHeaderSize: MAX_HEADER, requestTimeout: 0 });
    this.server.maxConnections = MAX_CONNECTIONS;
    this.server.on("request", (request, response) => void this.request(request, response));
    this.server.on("upgrade", (request, socket, head) => void this.upgrade(request, socket, head));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
  }

  /** Accepts an invitation (`quotient-link:…`). */
  async pair(invitation: string): Promise<DeviceLinkEndpoint & { address: string; name: string }> {
    // Before the invitation is used up.
    const port = await this.listen();
    let address: string;
    try {
      address = await this.link.acceptInvitation(invitation);
    } catch (error) {
      if (error instanceof LinkError) {
        throw new DeviceLinkClientError(CODES[error.code], error.message);
      }
      throw error;
    }
    const name = this.link.list().find((peer) => peer.address === address)?.name ?? "";
    return { address, name, port, path: this.path(address) };
  }

  /** Where a paired computer is now. Also hurries its relay connection along. */
  async open(address: string): Promise<DeviceLinkEndpoint> {
    this.known(address);
    const port = await this.listen();
    this.known(address);
    const idle = this.link
      .relays()
      .some(({ state }) => state === "waiting" || state === "replaced");
    if (idle) this.link.reconnect();
    return { port, path: this.path(address) };
  }

  /** Forgets a computer. Its record on the other side stays until it is removed there. */
  forget(address: string): void {
    this.known(address);
    const secret = this.secrets.get(address);
    if (secret !== undefined) this.bySecret.delete(secret);
    this.secrets.delete(address);
    this.streams.closePeer(address);
    try {
      this.link.forget(address);
    } catch {
      throw new DeviceLinkClientError("ERR_LINK_STORAGE", "The change could not be saved.");
    }
  }

  list(): Array<DeviceLinkPeer> {
    return this.link.list().map(({ address, name, online, open }) => ({
      address,
      name,
      port: this.port,
      online,
      open,
    }));
  }

  /** After sleep or a network change: connections that look alive may be dead, so all are new. */
  reconnect(): void {
    this.link.reconnect(true);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.link.close();
    this.streams.close();
    for (const wake of [...this.waiting]) wake();
    this.server.close();
    for (const socket of this.sockets) socket.destroy();
  }

  private known(address: string): void {
    if (this.closed) throw new DeviceLinkClientError("ERR_LINK_RELAY", "The link is closed.");
    if (this.link.list().some((peer) => peer.address === address)) return;
    throw new DeviceLinkClientError("ERR_LINK_UNKNOWN", "This computer is not paired.");
  }

  private listen(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      const failed = (error: Error) => {
        this.listening = undefined;
        reject(error);
      };
      this.server.once("error", failed);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", failed);
        this.server.on("error", () => undefined);
        this.port = (this.server.address() as NodeNet.AddressInfo).port;
        resolve(this.port);
      });
    });
    return this.listening;
  }

  private path(address: string): string {
    let secret = this.secrets.get(address);
    if (secret === undefined) {
      secret = NodeCrypto.randomBytes(32).toString("base64url");
      this.secrets.set(address, secret);
      this.bySecret.set(secret, address);
    }
    return `${DEVICE_LINK_PATH_PREFIX}${secret}/`;
  }

  private isOpen(address: string): boolean {
    return this.link.list().some((peer) => peer.address === address && peer.open);
  }

  private changed(): void {
    if (this.closed) return;
    for (const address of this.streams.addresses()) {
      if (!this.isOpen(address)) this.streams.closePeer(address);
    }
    for (const wake of [...this.waiting]) wake();
    this.options.onChange?.();
  }

  /**
   * Any web page can send requests to a loopback port. `Host` stops a page that points its own
   * name at this computer, and `Origin` every other page; a request that carries none, such as
   * one from another program, still needs the secret.
   */
  private allows(request: NodeHttp.IncomingMessage): boolean {
    if (this.closed || request.headers.host !== `127.0.0.1:${this.port}`) return false;
    const { origin } = request.headers;
    return origin === undefined || this.options.allowedOrigins.includes(origin);
  }

  private async ready(url: string, client: NodeStream.Duplex): Promise<boolean> {
    const address = this.bySecret.get(splitDevicePath(url)?.secret ?? "");
    // The proxy answers an unknown secret.
    if (address === undefined || this.isOpen(address)) return true;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(check);
        client.off("close", done);
        resolve();
      };
      const check = () => {
        if (this.closed || !this.bySecret.has(this.secrets.get(address) ?? "")) done();
        else if (this.isOpen(address)) done();
      };
      const timer = setTimeout(done, this.options.channelWaitMs ?? CHANNEL_WAIT_MS);
      this.waiting.add(check);
      client.once("close", done);
    });
    return !client.destroyed;
  }

  private readonly dial = (secret: string): (() => NodeStream.Duplex) | undefined => {
    const address = this.bySecret.get(secret);
    return address === undefined ? undefined : () => this.streams.dial(address);
  };

  private async request(
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ): Promise<void> {
    if (!this.allows(request)) {
      request.resume();
      response.writeHead(403, { "content-length": 0, "cache-control": "no-store" });
      response.end();
      return;
    }
    if (request.method !== "OPTIONS" && !(await this.ready(request.url ?? "", request.socket))) {
      return;
    }
    proxyRequest(this.dial, request, response);
  }

  private async upgrade(
    request: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ): Promise<void> {
    socket.on("error", () => undefined);
    if (!this.allows(request)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    if (await this.ready(request.url ?? "", socket)) proxyUpgrade(this.dial, request, socket, head);
  }
}
