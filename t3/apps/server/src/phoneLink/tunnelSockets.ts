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
}

const sockets = new Map<string, Entry>();

const peerKey = (address: string, port: number) => `${address.replace(/^::ffff:/i, "")} ${port}`;

/** Call on `connect`, before anything is written to the socket. */
export function registerTunnelSocket(socket: NodeNet.Socket, device = ""): void {
  const { localAddress, localPort } = socket;
  if (localAddress === undefined || localPort === undefined) return;
  const now = performance.now();
  for (const [key, entry] of sockets) {
    if (entry.open === 0 && entry.until <= now) sockets.delete(key);
  }
  const key = peerKey(localAddress, localPort);
  // A port used again belongs to the new socket's device alone.
  const entry: Entry = { open: 1, until: 0, device };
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
  if (address === undefined || port === undefined) return undefined;
  const entry = sockets.get(peerKey(address, port));
  return entry !== undefined && entry.open > 0 && entry.device !== "" ? entry.device : undefined;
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

type SessionRecorder = (device: string, sessionId: string) => void;
let sessionRecorder: SessionRecorder | undefined;

/** Set by the running device links; sessions made over the link are remembered per device. */
export function setTunnelSessionRecorder(recorder: SessionRecorder | undefined): void {
  sessionRecorder = recorder;
}

/** Called when a request over the link was given a session. */
export function recordTunnelSession(source: unknown, sessionId: string): void {
  const device = requestDevice(source);
  if (device !== undefined) sessionRecorder?.(device, sessionId);
}
