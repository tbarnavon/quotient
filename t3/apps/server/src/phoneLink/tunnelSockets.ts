// The encrypted link reaches this server over its own loopback port, so a paired device's requests
// look local. Each such socket is registered here with the device it carries, and the request
// checks treat it as remote. Which device sent a request is known only from its socket.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the tunnel is a plain TCP socket.
import type * as NodeNet from "node:net";

/** A request read just before its socket closed is still recognised for this long. */
const LINGER_MS = 60_000;

interface Entry {
  open: number;
  until: number;
  /** The link address of the device behind the socket. */
  device: string;
  holder: TunnelHolder | undefined;
}

/** The device links a tunnel belongs to, as sign-in asks them about its device. */
export interface TunnelHolder {
  /**
   * Names the permission a paired, allowed device has right now; undefined without one. Taking
   * the permission away changes the name for good, so whatever was handed out under it is over.
   */
  readonly grantOf: (device: string) => string | undefined;
  /** False, and the session is ended, when `grant` is no longer the device's. */
  readonly recordSession: (
    device: string,
    sessionId: string,
    environmentLink: boolean,
    grant: string | undefined,
  ) => boolean;
}

const sockets = new Map<string, Entry>();

const peerKey = (address: string, port: number) => `${address.replace(/^::ffff:/i, "")} ${port}`;

/** Call on `connect`, before anything is written to the socket. */
export function registerTunnelSocket(
  socket: NodeNet.Socket,
  device = "",
  holder?: TunnelHolder,
): void {
  const { localAddress, localPort } = socket;
  if (localAddress === undefined || localPort === undefined) return;
  const now = performance.now();
  for (const [key, entry] of sockets) {
    if (entry.open === 0 && entry.until <= now) sockets.delete(key);
  }
  const key = peerKey(localAddress, localPort);
  // A port used again belongs to the new socket's device alone.
  const entry: Entry = { open: 1, until: 0, device, holder };
  sockets.set(key, entry);
  socket.once("close", () => {
    entry.open -= 1;
    entry.until = performance.now() + LINGER_MS;
  });
}

/** Whether a connection's peer, as the server sees it, is a paired device behind the link. */
export function isTunnelPeer(address: string | undefined, port: number | undefined): boolean {
  if (address === undefined || port === undefined) return false;
  const entry = sockets.get(peerKey(address, port));
  return entry !== undefined && (entry.open > 0 || entry.until > performance.now());
}

/**
 * The device behind a connection that is open right now, or undefined. A closed socket's port
 * can be taken by any local process, so only an open one identifies a device.
 */
export function tunnelDevice(
  address: string | undefined,
  port: number | undefined,
): string | undefined {
  return openEntry(address, port)?.device;
}

function openEntry(address: string | undefined, port: number | undefined): Entry | undefined {
  if (address === undefined || port === undefined) return undefined;
  const entry = sockets.get(peerKey(address, port));
  return entry !== undefined && entry.open > 0 && entry.device !== "" ? entry : undefined;
}

/** The socket a Node or Effect request came in on. */
export function requestSocket(source: unknown): {
  readonly remoteAddress?: string | undefined;
  readonly remotePort?: number | undefined;
} | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  return (source as { readonly socket?: { remoteAddress?: string; remotePort?: number } }).socket;
}

/** The device a request came from over the link, if it did. */
export function requestDevice(source: unknown): string | undefined {
  const socket = requestSocket(source);
  return tunnelDevice(socket?.remoteAddress, socket?.remotePort);
}

/** The device a sign-in request came from, with the permission it had when it arrived. */
export interface TunnelCaller {
  readonly device: string;
  readonly grant: string | undefined;
  readonly holder: TunnelHolder | undefined;
}

/**
 * Read this before anything is awaited: later the socket may be closed, or the device no longer
 * allowed. Undefined for a request that did not come over the link.
 */
export function tunnelCaller(source: unknown): TunnelCaller | undefined {
  const socket = requestSocket(source);
  const entry = openEntry(socket?.remoteAddress, socket?.remotePort);
  return entry === undefined
    ? undefined
    : { device: entry.device, grant: entry.holder?.grantOf(entry.device), holder: entry.holder };
}

/** Whether the device still has the very permission it had when the request arrived. */
export const isStillGranted = ({ device, grant, holder }: TunnelCaller): boolean =>
  grant !== undefined && holder?.grantOf(device) === grant;

/**
 * Remembers a session for the device its request came from, so that it ends with the device's
 * permission; `environmentLink` for one that links environments. False when that permission is
 * already over, and then the session must not be handed out.
 */
export function recordTunnelSession(
  caller: TunnelCaller | undefined,
  sessionId: string,
  environmentLink = false,
): boolean {
  return (
    caller === undefined ||
    caller.holder?.recordSession(caller.device, sessionId, environmentLink, caller.grant) === true
  );
}
