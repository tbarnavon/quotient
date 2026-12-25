// TCP streams over the encrypted link, one frame per link message:
// 1 byte type, 4 bytes stream id (big endian), payload. A peer opens streams; each one is
// connected to this server's own port and nothing else. A paired device is still untrusted input.
// Between two computers both sides also dial: each takes the ids of its own half (the top bit),
// so the two directions never collide. A phone only dials, with ids anywhere.
// oxlint-disable effecttsgo/node-builtin-import -- the streams are plain TCP sockets.
// oxlint-disable effecttsgo/global-timers -- a plain module beside link.ts, outside any runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeStream from "node:stream";

export const FRAME = { open: 1, data: 2, end: 3, reset: 4, credit: 5 } as const;
export const MAX_DATA = 32 * 1024;
/** What each direction of a stream may have unacknowledged. */
export const STREAM_CREDIT = 256 * 1024;
/** What one peer may have unacknowledged over all its streams. */
export const PEER_CREDIT = 2 * 1024 * 1024;
export const MAX_STREAMS = 64;
const CREDIT_BATCH = 64 * 1024;
/**
 * Many streams can each hold less than a batch and together fill the sender's whole cap,
 * so all of it is acknowledged once this much is waiting.
 */
const PEER_CREDIT_BATCH = 512 * 1024;
const PAGE = 16 * 1024;
/** Opening and resetting in a loop must not turn into endless connects. */
const OPEN_BURST = 256;
const OPENS_PER_SECOND = 128;
const MAX_QUEUED_RESETS = 1024;
const RESET_RETRY_MS = 50;

export function frame(type: number, id: number, payload?: Uint8Array): Buffer {
  const bytes = Buffer.allocUnsafe(5 + (payload?.length ?? 0));
  bytes.writeUInt8(type, 0);
  bytes.writeUInt32BE(id, 1);
  if (payload !== undefined) bytes.set(payload, 5);
  return bytes;
}

/** Keeps many tiny frames from becoming as many tiny allocations. */
class Inbound {
  private pages: Array<Buffer> = [];
  private tail: Buffer | undefined;
  private used = 0;

  push(bytes: Buffer): void {
    for (let offset = 0; offset < bytes.length;) {
      this.tail ??= Buffer.allocUnsafe(PAGE);
      const copied = bytes.copy(this.tail, this.used, offset);
      offset += copied;
      this.used += copied;
      if (this.used === PAGE) {
        this.pages.push(this.tail);
        this.tail = undefined;
        this.used = 0;
      }
    }
  }

  take(): Buffer | undefined {
    if (this.tail !== undefined) this.pages.push(this.tail.subarray(0, this.used));
    const pages = this.pages;
    this.pages = [];
    this.tail = undefined;
    this.used = 0;
    if (pages.length === 0) return undefined;
    return pages.length === 1 ? pages[0] : Buffer.concat(pages);
  }
}

interface Stream {
  readonly id: number;
  /** Made by this side, rather than opened by the peer. */
  readonly dialed: boolean;
  readonly socket: NodeStream.Duplex;
  connected: boolean;
  dead: boolean;
  // Socket to peer.
  credit: number;
  unacknowledged: number;
  pending: Buffer | undefined;
  socketEnded: boolean;
  sentEnd: boolean;
  pumping: boolean;
  // Peer to socket.
  readonly inbound: Inbound;
  /** Received and not yet acknowledged. */
  outstanding: number;
  /** Written to the socket and not yet acknowledged. */
  consumed: number;
  writing: boolean;
  receivedEnd: boolean;
  ending: boolean;
  written: boolean;
}

interface Peer {
  readonly address: string;
  readonly streams: Map<number, Stream>;
  readonly resets: Set<number>;
  opens: number;
  refilled: number;
  flushingResets: boolean;
  resetRetry: NodeJS.Timeout | undefined;
  closed: boolean;
}

export interface PeerStreamsOptions {
  /** Rejects without a channel or with too much waiting, as `Link.send` does. */
  readonly send: (address: string, data: Buffer) => Promise<void>;
  /** A new connection to this server for a stream the peer opened, with `allowHalfOpen`. */
  readonly connect: (address: string) => NodeStream.Duplex;
  /** Whether the peer may open streams now; refused ones are reset. */
  readonly accepts?: (address: string) => boolean;
  /**
   * The half of the ids this side dials a peer with, by top bit; undefined for a peer that is
   * never dialed (a phone), whose opens may use any id.
   */
  readonly dialHalf?: (address: string) => 0 | 1 | undefined;
}

const TOP_BIT = 0x80000000;
const inHalf = (id: number, half: 0 | 1) => (id >= TOP_BIT ? 1 : 0) === half;

export class PeerStreams {
  private readonly peers = new Map<string, Peer>();

  private readonly options: PeerStreamsOptions;

  constructor(options: PeerStreamsOptions) {
    this.options = options;
  }

  /**
   * A new stream to the peer's own server, as a local duplex. Throws when it cannot be opened;
   * a refusal by the peer destroys the duplex.
   */
  dial(address: string): NodeStream.Duplex {
    const half = this.options.dialHalf?.(address);
    if (half === undefined) throw new Error("This device cannot be opened.");
    const peer = this.peer(address);
    let dialed = 0;
    for (const stream of peer.streams.values()) if (stream.dialed) dialed += 1;
    if (dialed >= MAX_STREAMS) throw new Error("Too many connections to this device.");
    let id: number;
    do {
      id = (NodeCrypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff) + (half === 1 ? TOP_BIT : 0);
    } while (peer.streams.has(id) || peer.resets.has(id));
    const [local, remote] = NodeStream.duplexPair({ allowHalfOpen: true });
    // A pair does not pass a teardown on: each side takes the other's with it.
    local.once("close", () => remote.destroy());
    remote.once("close", () => local.destroy());
    local.on("error", () => undefined);
    const stream = this.stream(id, true, remote);
    stream.connected = true;
    peer.streams.set(id, stream);
    this.attach(peer, stream);
    this.send(peer, stream, frame(FRAME.open, id));
    return local;
  }

  /** Ends the streams a peer opened, and keeps the ones this side dialed. */
  closeOpenedBy(address: string): void {
    const peer = this.peers.get(address);
    if (peer === undefined) return;
    for (const stream of [...peer.streams.values()]) {
      if (!stream.dialed) this.fail(peer, stream);
    }
  }

  /** How many streams of a peer are live. */
  count(address: string): number {
    return this.peers.get(address)?.streams.size ?? 0;
  }

  addresses(): ReadonlyArray<string> {
    return [...this.peers.keys()];
  }

  receive(address: string, data: Buffer): void {
    // Without five bytes there is no stream to blame.
    if (data.length < 5) return;
    const type = data.readUInt8(0);
    const id = data.readUInt32BE(1);
    const payload = data.subarray(5);
    const peer = this.peer(address);
    const stream = peer.streams.get(id);
    switch (type) {
      case FRAME.open:
        return this.open(peer, id, payload, stream);
      case FRAME.data:
        if (stream === undefined) return this.queueReset(peer, id);
        return this.data(peer, stream, payload);
      case FRAME.end:
        if (stream === undefined) return;
        if (payload.length !== 0) return this.fail(peer, stream);
        stream.receivedEnd = true;
        return this.write(peer, stream);
      case FRAME.reset:
        if (stream !== undefined) this.drop(peer, stream);
        return;
      case FRAME.credit: {
        if (stream === undefined) return;
        const bytes = payload.length === 4 ? payload.readUInt32BE(0) : 0;
        if (bytes === 0 || bytes > stream.unacknowledged) return this.fail(peer, stream);
        stream.unacknowledged -= bytes;
        stream.credit += bytes;
        return this.pumpAll(peer);
      }
      default:
        return stream === undefined ? this.queueReset(peer, id) : this.fail(peer, stream);
    }
  }

  /** The channel is gone: so is every stream of this peer. */
  closePeer(address: string): void {
    const peer = this.peers.get(address);
    if (peer === undefined) return;
    this.peers.delete(address);
    peer.closed = true;
    clearTimeout(peer.resetRetry);
    for (const stream of peer.streams.values()) this.drop(peer, stream);
    peer.resets.clear();
  }

  close(): void {
    for (const address of this.addresses()) this.closePeer(address);
  }

  private peer(address: string): Peer {
    let peer = this.peers.get(address);
    if (peer === undefined) {
      peer = {
        address,
        streams: new Map(),
        resets: new Set(),
        opens: OPEN_BURST,
        refilled: performance.now(),
        flushingResets: false,
        resetRetry: undefined,
        closed: false,
      };
      this.peers.set(address, peer);
    }
    return peer;
  }

  private open(peer: Peer, id: number, payload: Buffer, existing: Stream | undefined): void {
    if (existing !== undefined) return this.fail(peer, existing);
    const half = this.options.dialHalf?.(peer.address);
    // A computer opens only in its own half; the other is where this side dials.
    if (half !== undefined && inHalf(id, half)) return this.queueReset(peer, id);
    // A reset still waiting to go out would otherwise end the new stream.
    peer.resets.delete(id);
    const now = performance.now();
    peer.opens = Math.min(
      OPEN_BURST,
      peer.opens + ((now - peer.refilled) / 1000) * OPENS_PER_SECOND,
    );
    peer.refilled = now;
    let opened = 0;
    for (const stream of peer.streams.values()) if (!stream.dialed) opened += 1;
    if (
      payload.length !== 0 ||
      opened >= MAX_STREAMS ||
      peer.opens < 1 ||
      this.options.accepts?.(peer.address) === false
    ) {
      return this.queueReset(peer, id);
    }
    peer.opens -= 1;
    let socket: NodeStream.Duplex;
    try {
      socket = this.options.connect(peer.address);
    } catch {
      return this.queueReset(peer, id);
    }
    const stream = this.stream(id, false, socket);
    peer.streams.set(id, stream);
    socket.once("connect", () => {
      stream.connected = true;
      (socket as { setNoDelay?: (value: boolean) => void }).setNoDelay?.(true);
      this.write(peer, stream);
    });
    this.attach(peer, stream);
  }

  private stream(id: number, dialed: boolean, socket: NodeStream.Duplex): Stream {
    return {
      id,
      dialed,
      socket,
      connected: false,
      dead: false,
      credit: STREAM_CREDIT,
      unacknowledged: 0,
      pending: undefined,
      socketEnded: false,
      sentEnd: false,
      pumping: false,
      inbound: new Inbound(),
      outstanding: 0,
      consumed: 0,
      writing: false,
      receivedEnd: false,
      ending: false,
      written: false,
    };
  }

  private attach(peer: Peer, stream: Stream): void {
    const socket = stream.socket;
    socket.on("data", (chunk: Buffer) => {
      socket.pause();
      stream.pending =
        stream.pending === undefined ? chunk : Buffer.concat([stream.pending, chunk]);
      void this.pump(peer, stream);
    });
    socket.once("end", () => {
      stream.socketEnded = true;
      void this.pump(peer, stream);
    });
    socket.on("error", () => {
      if (!stream.dead) this.fail(peer, stream);
    });
    socket.once("close", () => {
      if (!stream.dead && !(stream.socketEnded && stream.written)) this.fail(peer, stream);
    });
  }

  private data(peer: Peer, stream: Stream, payload: Buffer): void {
    let waiting = payload.length;
    for (const other of peer.streams.values()) {
      if (!other.receivedEnd) waiting += other.outstanding;
    }
    if (
      payload.length === 0 ||
      payload.length > MAX_DATA ||
      stream.receivedEnd ||
      stream.outstanding + payload.length > STREAM_CREDIT ||
      waiting > PEER_CREDIT
    ) {
      return this.fail(peer, stream);
    }
    stream.outstanding += payload.length;
    stream.inbound.push(payload);
    this.write(peer, stream);
  }

  /** Writes what arrived, one write at a time, and acknowledges it once the socket took it. */
  private write(peer: Peer, stream: Stream): void {
    if (stream.dead || !stream.connected || stream.writing || stream.ending) return;
    const bytes = stream.inbound.take();
    if (bytes === undefined) {
      if (!stream.receivedEnd) return;
      stream.ending = true;
      stream.socket.end(() => {
        stream.written = true;
        this.finish(peer, stream);
      });
      return;
    }
    stream.writing = true;
    stream.socket.write(bytes, (error) => {
      stream.writing = false;
      if (stream.dead) return;
      if (error) return this.fail(peer, stream);
      stream.consumed += bytes.length;
      this.acknowledge(peer, stream);
      this.write(peer, stream);
    });
  }

  private acknowledge(peer: Peer, stream: Stream): void {
    let total = 0;
    for (const other of peer.streams.values()) total += other.consumed;
    const due =
      total >= PEER_CREDIT_BATCH
        ? [...peer.streams.values()]
        : stream.consumed >= CREDIT_BATCH
          ? [stream]
          : [];
    for (const other of due) {
      // Nothing more will be sent on a stream the phone ended.
      if (other.consumed === 0 || other.receivedEnd) continue;
      const bytes = Buffer.allocUnsafe(4);
      bytes.writeUInt32BE(other.consumed, 0);
      other.outstanding -= other.consumed;
      other.consumed = 0;
      this.send(peer, other, frame(FRAME.credit, other.id, bytes));
    }
  }

  private pumpAll(peer: Peer): void {
    for (const stream of [...peer.streams.values()]) {
      if (stream.pending !== undefined) void this.pump(peer, stream);
    }
  }

  private unacknowledged(peer: Peer): number {
    let total = 0;
    for (const stream of peer.streams.values()) {
      // A direction that ended stops counting, so its unacknowledged tail cannot stall the rest.
      if (!stream.sentEnd) total += stream.unacknowledged;
    }
    return total;
  }

  /** Sends what the socket gave, as far as credit goes. The socket stays paused until it is out. */
  private async pump(peer: Peer, stream: Stream): Promise<void> {
    if (stream.pumping || stream.dead) return;
    stream.pumping = true;
    while (!stream.dead && stream.pending !== undefined) {
      const length = Math.min(
        MAX_DATA,
        stream.pending.length,
        stream.credit,
        PEER_CREDIT - this.unacknowledged(peer),
      );
      if (length <= 0) break;
      const chunk = stream.pending.subarray(0, length);
      stream.pending =
        length === stream.pending.length ? undefined : stream.pending.subarray(length);
      stream.credit -= length;
      stream.unacknowledged += length;
      // To the back of the line, so one stream cannot keep the whole cap.
      peer.streams.delete(stream.id);
      peer.streams.set(stream.id, stream);
      try {
        await this.options.send(peer.address, frame(FRAME.data, stream.id, chunk));
      } catch {
        if (!stream.dead) this.fail(peer, stream);
      }
    }
    stream.pumping = false;
    if (stream.dead || stream.pending !== undefined) return;
    if (!stream.socketEnded) {
      stream.socket.resume();
      return;
    }
    if (stream.sentEnd) return;
    stream.sentEnd = true;
    this.send(peer, stream, frame(FRAME.end, stream.id));
    this.finish(peer, stream);
    // Ending released this stream's share of the cap.
    this.pumpAll(peer);
  }

  private finish(peer: Peer, stream: Stream): void {
    if (stream.dead || !stream.sentEnd || !stream.written) return;
    stream.dead = true;
    peer.streams.delete(stream.id);
  }

  private send(peer: Peer, stream: Stream, data: Buffer): void {
    this.options.send(peer.address, data).catch(() => {
      if (peer.closed) return;
      // Something of this stream is lost, also if it finished meanwhile.
      this.drop(peer, stream);
      this.queueReset(peer, stream.id);
    });
  }

  private drop(peer: Peer, stream: Stream): void {
    if (stream.dead) return;
    stream.dead = true;
    stream.pending = undefined;
    stream.inbound.take();
    if (peer.streams.get(stream.id) === stream) peer.streams.delete(stream.id);
    stream.socket.destroy();
    if (!peer.closed) this.pumpAll(peer);
  }

  private fail(peer: Peer, stream: Stream): void {
    this.drop(peer, stream);
    this.queueReset(peer, stream.id);
  }

  private queueReset(peer: Peer, id: number): void {
    // Only a flood of unknown streams fills this, and then nothing of value is dropped.
    if (peer.closed || peer.resets.size >= MAX_QUEUED_RESETS) return;
    peer.resets.add(id);
    void this.flushResets(peer);
  }

  private async flushResets(peer: Peer): Promise<void> {
    if (peer.flushingResets || peer.resetRetry !== undefined) return;
    peer.flushingResets = true;
    for (const id of peer.resets) {
      try {
        await this.options.send(peer.address, frame(FRAME.reset, id));
      } catch {
        if (!peer.closed) {
          peer.resetRetry = setTimeout(() => {
            peer.resetRetry = undefined;
            void this.flushResets(peer);
          }, RESET_RETRY_MS);
        }
        break;
      }
      peer.resets.delete(id);
    }
    peer.flushingResets = false;
  }
}
