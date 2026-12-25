// The encrypted link reaches this server over its own loopback port, so a paired phone's requests
// look local. Each such socket is registered here, and the request checks treat it as remote.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the tunnel is a plain TCP socket.
import type * as NodeNet from "node:net";

/** A request read just before its socket closed is still recognised for this long. */
const LINGER_MS = 60_000;

const sockets = new Map<string, { open: number; until: number }>();

const peerKey = (address: string, port: number) => `${address.replace(/^::ffff:/i, "")} ${port}`;

/** Call on `connect`, before anything is written to the socket. */
export function registerTunnelSocket(socket: NodeNet.Socket): void {
  const { localAddress, localPort } = socket;
  if (localAddress === undefined || localPort === undefined) return;
  const now = performance.now();
  for (const [key, entry] of sockets) {
    if (entry.open === 0 && entry.until <= now) sockets.delete(key);
  }
  const key = peerKey(localAddress, localPort);
  const entry = sockets.get(key) ?? { open: 0, until: 0 };
  entry.open += 1;
  sockets.set(key, entry);
  socket.once("close", () => {
    entry.open -= 1;
    entry.until = performance.now() + LINGER_MS;
  });
}

/** Whether a connection's peer, as the server sees it, is a paired phone behind the link. */
export function isTunnelPeer(address: string | undefined, port: number | undefined): boolean {
  if (address === undefined || port === undefined) return false;
  const entry = sockets.get(peerKey(address, port));
  return entry !== undefined && (entry.open > 0 || entry.until > performance.now());
}
