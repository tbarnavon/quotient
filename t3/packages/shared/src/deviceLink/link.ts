// COPY of src/link.ts in the repository root; only the imports may differ.
// @ts-nocheck -- the root package checks the original. Change that first; test/t3-link-copy.test.ts fails on drift.
// The environment half of the Quotient link protocol (version 1): paired environments talk through a relay that can neither read nor forge what they say.
// The relay and everything it passes on are untrusted input.
import { createHash, randomBytes, randomUUID, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, closeSync, existsSync, fchmodSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { CipherState, Handshake, keyPair, privateBytes, type Aead, type KeyPair } from './link-noise.ts';

const MAX_TEXT = 8192, MAX_CONTENT = 65534, TAG = 16, MAX_PEERS = 64, MAX_BUFFERED = 8 * 1024 * 1024;
export const MAX_PLAINTEXT = MAX_CONTENT - TAG;
const MAX_MESSAGES = 1n << 48n;
const PAIR_FIRST = 0x01, PAIR_SECOND = 0x02, CHANNEL_FIRST = 0x11, CHANNEL_SECOND = 0x12, NO_CHANNEL = 0x13, DATA = 0x20;
const EMPTY = Buffer.alloc(0), PAIRED = Buffer.from('paired');
const PREFIX = 'quotient-link:';

/** Why a pairing failed: a bad invitation, one that was refused, no answer in time, no relay, or no place to keep it. */
export type LinkErrorCode = 'invalid' | 'refused' | 'timeout' | 'relay' | 'storage';
export class LinkError extends Error {
  readonly code: LinkErrorCode;
  constructor(code: LinkErrorCode, message: string) { super(message); this.name = 'LinkError'; this.code = code; }
}

/** The protocol's waiting times, in milliseconds. Only tests change them. */
export interface LinkTiming {
  signIn: number; reconnectMin: number; reconnectMax: number; stable: number; keepalive: number;
  invitation: number; pairing: number; retry: number; retryMax: number; lost: number; oldKeys: number; renew: number; expire: number;
}
const defaults: LinkTiming = {
  signIn: 15_000, reconnectMin: 1000, reconnectMax: 60_000, stable: 30_000, keepalive: 30_000,
  invitation: 600_000, pairing: 30_000, retry: 10_000, retryMax: 300_000, lost: 10_000, oldKeys: 30_000, renew: 24 * 3600_000, expire: 25 * 3600_000,
};

const encode = (bytes: Buffer) => bytes.toString('base64url');
const decode = (text: string) => Buffer.from(text, 'base64url');
/** Only the canonical unpadded base64url spelling of 32 bytes. */
const key32 = z.string().length(43).refine(text => encode(decode(text)) === text, 'Not 32 bytes of base64url');
const label = z.string().max(400).refine(text => [...text].length <= 200, 'Up to 200 characters');
const printable = (text: string) => text.replace(/\p{Cc}/gu, '');

export function relayUrl(text: string): string {
  const refuse = () => new Error('A relay URL is https:, or http: for this computer, without credentials, query or fragment');
  if (text.length > 2048 || /[?#]/.test(text)) throw refuse();
  let url: URL;
  try { url = new URL(text); } catch { throw refuse(); }
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) throw refuse();
  return url.origin + url.pathname.replace(/\/+$/, '');
}

const relayMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('challenge'), version: z.literal(1), nonce: key32 }),
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('presence'), peer: key32, online: z.boolean() }),
  z.object({ type: z.literal('joined'), peer: key32 }),
  z.object({ type: z.literal('refused'), request: z.literal('join') }),
  z.object({ type: z.literal('undelivered'), to: key32 }),
]);
type Control = Extract<z.infer<typeof relayMessage>, { type: 'presence' | 'joined' | 'refused' | 'undelivered' }>;

const relayText = z.string().max(2048).refine(text => { try { return relayUrl(text) === text; } catch { return false; } }, 'Unsupported relay URL');
const storedPeer = z.object({ address: key32, channel: key32, relay: relayText, name: label, pending: z.boolean().optional() }).strict();
const storedFile = z.object({ version: z.literal(1), addressKey: key32, channelKey: key32, peers: z.array(storedPeer).max(MAX_PEERS) }).strict()
  .refine(file => new Set(file.peers.map(peer => peer.address)).size === file.peers.length, 'An address is listed twice');
type Stored = z.infer<typeof storedFile>;
const invitationSchema = z.object({ v: z.literal(1), relay: z.string().max(2048), address: key32, channel: key32, ticket: key32, key: key32 }).strict();
const pairingPayload = z.object({ name: label });

/** Writes beside the file and then puts it in place, so a reader never sees half of it. `create` never replaces. */
function writeAtomic(path: string, value: Stored, create = false): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = openSync(temporary, 'wx', 0o600);
    try { fchmodSync(file, 0o600); writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); fsyncSync(file); } finally { closeSync(file); }
    if (create) linkSync(temporary, path); else renameSync(temporary, path);
    const directory = openSync(dirname(path), 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally { rmSync(temporary, { force: true }); }
}

/** Keeps the identity and the pairings, one secret text, elsewhere than in a file. Both calls throw when that fails. */
export interface LinkStorage { load(): string | undefined; save(text: string): void }

const newIdentity = (): Stored => ({ version: 1, addressKey: encode(privateBytes(keyPair('ed25519'))), channelKey: encode(privateBytes(keyPair())), peers: [] });

function loadStorage(storage: LinkStorage): Stored {
  const text = storage.load();
  if (text === undefined) {
    const stored = newIdentity();
    storage.save(JSON.stringify(stored));
    return stored;
  }
  // The cause is left out: it could quote a private key.
  try { return storedFile.parse(JSON.parse(text)); } catch { throw new Error('The stored identity is damaged'); }
}

function loadFile(path: string): Stored {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try { writeAtomic(path, newIdentity(), true); }
    // Another process made the identity first; its keys are the ones to use.
    catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure; }
    text = readFileSync(path, 'utf8');
  }
  let parsed: Stored;
  try { parsed = storedFile.parse(JSON.parse(text)); }
  // The keys cannot be made again, so a person has to look. The cause is left out: it could quote a private key.
  catch { throw new Error(`${path} is damaged. It was left as it is; restore it, or move it away to make a new identity`); }
  chmodSync(path, 0o600);
  return parsed;
}

export interface RelayStatus { relay: string; state: 'connecting' | 'ready' | 'waiting' | 'replaced' | 'closed'; error?: string }

interface RelayHandlers {
  ready(relay: Relay): void;
  down(relay: Relay): void;
  control(relay: Relay, message: Control): void;
  binary(relay: Relay, from: string, payload: Buffer): void;
  keepalive(relay: Relay): void;
}

class Relay {
  state: RelayStatus['state'] = 'connecting';
  error?: string;
  /** Peers the relay says are online. */
  readonly online = new Set<string>();
  #socket?: WebSocket;
  #attempt = 0;
  #reconnect?: NodeJS.Timeout;
  #signIn?: NodeJS.Timeout;
  #stable?: NodeJS.Timeout;
  #keepalive?: NodeJS.Timeout;
  #waiting = new Set<(error?: Error) => void>();

  // Fields rather than parameter properties: the T3 fork's copy runs as TypeScript in Node.
  readonly url: string;
  private readonly identity: KeyPair;
  private readonly timing: LinkTiming;
  private readonly handlers: RelayHandlers;

  constructor(url: string, identity: KeyPair, timing: LinkTiming, handlers: RelayHandlers) {
    this.url = url; this.identity = identity; this.timing = timing; this.handlers = handlers;
    this.start();
  }

  get ready(): boolean { return this.state === 'ready' && this.#socket?.readyState === WebSocket.OPEN; }
  get buffered(): number { return this.#socket?.bufferedAmount ?? 0; }

  start(): void {
    this.#clear();
    this.#socket?.close();
    this.state = 'connecting';
    let socket: WebSocket;
    try { socket = new WebSocket(this.url.replace(/^http/, 'ws') + '/v1/link'); }
    catch { this.#socket = undefined; this.#down(undefined, 'The relay cannot be reached'); return; }
    socket.binaryType = 'arraybuffer';
    this.#socket = socket;
    let stage: 'challenge' | 'ready' | 'open' = 'challenge';
    this.#signIn = setTimeout(() => this.#fail('The relay did not sign this environment in'), this.timing.signIn);
    // Compression would let a few bytes unpack into any amount of memory.
    socket.addEventListener('open', () => { if (this.#socket === socket && socket.extensions) this.#fail('The relay asked for compression'); });
    socket.addEventListener('error', () => { if (this.#socket === socket) this.#down(undefined, this.error ?? 'The connection to the relay failed'); });
    socket.addEventListener('close', event => { if (this.#socket === socket) this.#down(event.code, event.code === 1006 ? 'The connection to the relay was lost' : `The relay closed the connection (${event.code})`); });
    socket.addEventListener('message', event => {
      if (this.#socket !== socket) return;
      try {
        const data: unknown = event.data;
        if (typeof data !== 'string') {
          const bytes = Buffer.from(data as ArrayBuffer);
          if (stage !== 'open' || bytes.length < 33 || bytes.length > 32 + 65_535) return this.#fail('The relay sent a malformed message');
          return this.handlers.binary(this, encode(bytes.subarray(0, 32)), bytes.subarray(32));
        }
        if (data.length > MAX_TEXT || Buffer.byteLength(data) > MAX_TEXT) return this.#fail('The relay sent an oversized message');
        let message: z.infer<typeof relayMessage>;
        try { message = relayMessage.parse(JSON.parse(data)); } catch { return this.#fail('The relay sent a malformed message'); }
        if (message.type === 'challenge') {
          if (stage !== 'challenge') return this.#fail('The relay sent a second challenge');
          stage = 'ready';
          const address = encode(this.identity.publicKey);
          const signed = ['quotient-relay-link-v1', new URL(this.url).host, message.nonce, address].join('\n');
          this.text({ type: 'hello', version: 1, address, signature: encode(sign(null, Buffer.from(signed), this.identity.privateKey)) });
        } else if (message.type === 'ready') {
          if (stage !== 'ready') return this.#fail('The relay sent an unexpected message');
          stage = 'open';
          clearTimeout(this.#signIn);
          this.state = 'ready'; this.error = undefined;
          this.#stable = setTimeout(() => { this.#attempt = 0; }, this.timing.stable);
          // Writing now and then is also what makes a silently dead connection fail.
          this.#keepalive = setInterval(() => this.handlers.keepalive(this), this.timing.keepalive);
          this.handlers.ready(this);
          this.#settle();
        } else {
          if (stage !== 'open') return this.#fail('The relay sent an unexpected message');
          this.handlers.control(this, message);
        }
      } catch (error) {
        this.#fail(error instanceof Error ? error.message : 'A relay message could not be handled');
      }
    });
  }

  /** Drops a connection that may have died without a sign, and makes a new one. */
  restart(): void {
    const socket = this.#socket;
    this.#down(undefined, 'Connecting again');
    socket?.close();
    // A pairing that this ended may have been the only use of the relay.
    if (this.state === 'closed') return;
    this.#attempt = 0;
    this.start();
  }

  text(message: object): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  binary(to: Buffer, type: number, content: Buffer): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(Buffer.concat([to, Buffer.from([type]), content]));
  }

  whenReady(timeout: number): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.state === 'replaced' || this.state === 'closed') return Promise.reject(new Error(this.error ?? 'The relay connection is closed'));
    return new Promise((resolve, reject) => {
      const done = (error?: Error) => { clearTimeout(timer); this.#waiting.delete(done); if (error) reject(error); else resolve(); };
      const timer = setTimeout(() => done(new Error(this.error ?? 'The relay cannot be reached')), timeout);
      this.#waiting.add(done);
    });
  }

  stop(): void {
    this.#clear();
    const socket = this.#socket;
    this.#socket = undefined;
    this.state = 'closed';
    this.online.clear();
    socket?.close();
    this.#settle(new Error('The relay connection is closed'));
  }

  #settle(error?: Error): void { for (const done of [...this.#waiting]) done(error); }
  #clear(): void { clearTimeout(this.#reconnect); clearTimeout(this.#signIn); clearTimeout(this.#stable); clearInterval(this.#keepalive); }

  #fail(reason: string): void {
    const socket = this.#socket;
    // The relay may never answer the close, so nothing waits for it.
    this.#down(undefined, reason);
    socket?.close();
  }

  #down(code: number | undefined, reason: string): void {
    this.#socket = undefined;
    this.#clear();
    this.online.clear();
    this.error = reason;
    if (code === 4001) {
      this.state = 'replaced';
      this.error = 'Another connection with this address replaced this one (4001)';
      this.#settle(new Error(this.error));
    } else {
      this.state = 'waiting';
      const delay = code === 4029 ? this.timing.reconnectMax : Math.min(this.timing.reconnectMin * 2 ** Math.min(this.#attempt, 30), this.timing.reconnectMax);
      this.#attempt++;
      this.#reconnect = setTimeout(() => this.start(), delay * (0.5 + Math.random() / 2));
    }
    this.handlers.down(this);
  }
}

interface Session { send: CipherState; receive: CipherState; opened: number; received: number }

interface Peer {
  address: string; bytes: Buffer; channel: Buffer; relay: string; name: string;
  /** Stored by an accepting environment that has not yet heard `paired`. */
  pending: boolean;
  /** The open channel, and earlier ones kept only to receive. */
  current?: Session;
  old: Session[];
  /** Initiator: the handshake under way, with its keys once answered. */
  attempt?: { handshake: Handshake; session?: Session };
  /** Responder: the unconfirmed handshake. */
  next?: Session;
  attempts: number;
  lastStart: number;
  retry?: NodeJS.Timeout;
  delayed?: NodeJS.Timeout;
  renewal?: NodeJS.Timeout;
  dropOld?: NodeJS.Timeout;
}

interface Invitation {
  relay: Relay; ticket: Buffer; key: Buffer; expires: number; timer: NodeJS.Timeout;
  /** The environment that used the ticket, and the pairing keys once its first message was answered. */
  candidate?: { address: string; keys?: { send: CipherState; receive: CipherState; channel: Buffer; name: string } };
}

interface Accepting {
  relay: Relay; address: string; channel: Buffer; ticket: string; key: Buffer;
  stage: 'connecting' | 'joining' | 'second' | 'confirm';
  handshake?: Handshake; send?: CipherState; receive?: CipherState; name?: string;
  timer: NodeJS.Timeout;
  resolve: (address: string) => void;
  reject: (error: LinkError) => void;
}

const peerState = (address: string, channel: Buffer, relay: string, name: string, pending = false): Peer =>
  ({ address, bytes: decode(address), channel, relay, name, pending, old: [], attempts: 0, lastStart: 0 });
const session = (keys: { send: CipherState; receive: CipherState }): Session => ({ ...keys, opened: 0, received: 0 });

export interface LinkOptions {
  /** Where the identity and the paired environments are kept, in `link.json`. */
  directory?: string;
  /** Keeps them instead of `directory`. */
  storage?: LinkStorage;
  /** Replaces Node's own ChaCha20-Poly1305, which Electron is built without. */
  aead?: Aead;
  /** The relay invitations are made on. Without one, this environment can only accept invitations. */
  relay?: string | null;
  /** The label the other environment shows. */
  name: string;
  timing?: Partial<LinkTiming>;
}

export interface PairedEnvironment { address: string; name: string; relay: string; online: boolean; open: boolean }

/** The pairings on disk, for while no link is open. Nothing is created. */
export function storedEnvironments(directory: string): PairedEnvironment[] {
  const path = join(directory, 'link.json');
  if (!existsSync(path)) return [];
  return loadFile(path).peers.filter(peer => !peer.pending).map(peer => ({ address: peer.address, name: peer.name, relay: peer.relay, online: false, open: false }));
}

/** Forgets a pairing while no link is open. */
export function forgetStoredEnvironment(directory: string, address: string): void {
  const path = join(directory, 'link.json');
  if (!existsSync(path)) return;
  const file = loadFile(path);
  writeAtomic(path, { ...file, peers: file.peers.filter(peer => peer.address !== address) });
}

export class Link extends EventEmitter<{ message: [address: string, data: Buffer]; paired: [address: string]; change: [] }> {
  readonly address: string;
  readonly #write: (value: Stored) => void;
  readonly #aead: Aead | undefined;
  readonly #identity: KeyPair;
  readonly #channelKey: KeyPair;
  readonly #stored: Stored;
  readonly #home: string | undefined;
  readonly #name: string;
  readonly #timing: LinkTiming;
  readonly #peers = new Map<string, Peer>();
  readonly #relays = new Map<string, Relay>();
  #invitation?: Invitation;
  #invitations = 0;
  #accepting?: Accepting;
  #closed = false;
  #changed = false;

  constructor(options: LinkOptions) {
    super();
    this.#home = options.relay ? relayUrl(options.relay) : undefined;
    this.#name = label.parse(options.name);
    this.#timing = { ...defaults, ...options.timing };
    this.#aead = options.aead;
    const { directory, storage } = options;
    if (storage) {
      this.#write = value => storage.save(JSON.stringify(value));
      this.#stored = loadStorage(storage);
    } else {
      if (directory === undefined) throw new Error('A link needs a directory or a storage');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = join(directory, 'link.json');
      this.#write = value => writeAtomic(file, value);
      this.#stored = loadFile(file);
    }
    this.#identity = keyPair('ed25519', decode(this.#stored.addressKey));
    this.#channelKey = keyPair('x25519', decode(this.#stored.channelKey));
    this.address = encode(this.#identity.publicKey);
    for (const peer of this.#stored.peers) {
      // A pairing that was never confirmed is undone.
      if (!peer.pending) this.#peers.set(peer.address, peerState(peer.address, decode(peer.channel), peer.relay, peer.name));
    }
    if (this.#peers.size !== this.#stored.peers.length) this.#save();
    if (this.#home) this.#relay(this.#home);
    for (const peer of this.#peers.values()) this.#relay(peer.relay);
  }

  list(): PairedEnvironment[] {
    return [...this.#peers.values()].filter(peer => !peer.pending).map(peer => ({ address: peer.address, name: peer.name, relay: peer.relay, online: this.#online(peer), open: !!peer.current }));
  }

  /** When the open invitation stops working; undefined without one. */
  get invitationExpires(): number | undefined { return this.#invitation?.expires; }

  relays(): RelayStatus[] {
    return [...this.#relays.values()].map(relay => ({ relay: relay.url, state: relay.state, ...(relay.error ? { error: relay.error } : {}) }));
  }

  /**
   * Connects again at once, also after another connection replaced this one. `all` also replaces connections
   * that look alive: after sleep or on another network they may be dead without a sign.
   */
  reconnect(all = false): void {
    if (this.#closed) return;
    for (const relay of [...this.#relays.values()]) if (all) relay.restart(); else if (!relay.ready) relay.start();
    this.#change();
  }

  /** Rejects without an open channel. Delivery is not confirmed. */
  async send(address: string, data: Buffer): Promise<void> {
    if (!data.length || data.length > MAX_PLAINTEXT) throw new Error(`A message has 1 to ${MAX_PLAINTEXT} bytes`);
    const peer = this.#peers.get(address);
    if (this.#closed || !peer || peer.pending) throw new Error('Not paired with this environment');
    this.#expire(peer);
    const relay = this.#relays.get(peer.relay);
    if (!peer.current || !relay?.ready) throw new Error('There is no open channel to this environment');
    // Checked before encrypting: a nonce used for a message that is not sent would break the channel.
    if (relay.buffered > MAX_BUFFERED) throw new Error('Too much is waiting to be sent');
    relay.binary(peer.bytes, DATA, peer.current.send.encrypt(data));
    this.#wear(peer, peer.current);
  }

  async createInvitation(): Promise<string> {
    if (!this.#home) throw new Error('Set a relay before inviting another environment');
    this.cancelInvitation();
    const generation = this.#invitations;
    const relay = this.#relay(this.#home);
    await relay.whenReady(this.#timing.pairing);
    if (this.#closed || generation !== this.#invitations) throw new Error('The invitation was cancelled');
    const ticket = randomBytes(32), key = randomBytes(32);
    const timer = setTimeout(() => this.cancelInvitation(), this.#timing.invitation);
    this.#invitation = { relay, ticket, key, expires: Date.now() + this.#timing.invitation, timer };
    this.#invite();
    this.#change();
    const value = { v: 1, relay: relay.url, address: this.address, channel: encode(this.#channelKey.publicKey), ticket: encode(ticket), key: encode(key) };
    return PREFIX + encode(Buffer.from(JSON.stringify(value)));
  }

  cancelInvitation(): void {
    this.#invitations++;
    const invitation = this.#invitation;
    if (!invitation) return;
    this.#invitation = undefined;
    clearTimeout(invitation.timer);
    invitation.relay.text({ type: 'invite', ticket_hash: null });
    this.#allow(invitation.relay);
    this.#change();
  }

  /** Resolves with the other environment's address once both have stored each other. */
  async acceptInvitation(text: string): Promise<string> {
    let invitation: z.infer<typeof invitationSchema>, url: string;
    try {
      const trimmed = text.trim();
      if (trimmed.length > 4096 || !trimmed.startsWith(PREFIX) || !/^[A-Za-z0-9_-]+$/.test(trimmed.slice(PREFIX.length))) throw new Error();
      invitation = invitationSchema.parse(JSON.parse(decode(trimmed.slice(PREFIX.length)).toString('utf8')));
      url = relayUrl(invitation.relay);
    } catch { throw new LinkError('invalid', 'This is not a Quotient link'); }
    if (this.#closed) throw new LinkError('relay', 'The link is closed');
    if (this.#accepting) throw new LinkError('refused', 'Another pairing is under way');
    if (invitation.address === this.address) throw new LinkError('invalid', 'This link was made by this environment');
    if (!this.#peers.has(invitation.address) && this.#peers.size >= MAX_PEERS) throw new LinkError('refused', `Only ${MAX_PEERS} environments can be paired`);
    const relay = this.#relay(url);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#refuse(relay.ready ? 'timeout' : 'relay', 'Pairing timed out'), this.#timing.pairing);
      this.#accepting = { relay, address: invitation.address, channel: decode(invitation.channel), ticket: invitation.ticket, key: decode(invitation.key), stage: 'connecting', timer, resolve, reject };
      if (relay.ready) this.#join();
      else if (relay.state === 'replaced') this.#refuse('relay', relay.error!);
    });
  }

  forget(address: string): void {
    if (this.#accepting?.address === address) this.#refuse('refused', 'The environment was forgotten');
    if (this.#invitation?.candidate?.address === address) this.#invitation.candidate = undefined;
    const peer = this.#peers.get(address);
    if (!peer) return;
    this.#reset(peer);
    this.#peers.delete(address);
    const relay = this.#relays.get(peer.relay);
    if (relay) this.#allow(relay);
    this.#prune();
    this.#change();
    this.#save();
  }

  close(): void {
    if (this.#closed) return;
    if (this.#accepting) this.#refuse('relay', 'The link is closed');
    this.cancelInvitation();
    this.#closed = true;
    for (const peer of this.#peers.values()) this.#reset(peer);
    for (const relay of this.#relays.values()) relay.stop();
  }

  #save(): void {
    this.#stored.peers = [...this.#peers.values()].map(peer => ({ address: peer.address, channel: encode(peer.channel), relay: peer.relay, name: peer.name, ...(peer.pending ? { pending: true } : {}) }));
    this.#write(this.#stored);
  }

  #change(): void {
    if (this.#changed) return;
    this.#changed = true;
    queueMicrotask(() => { this.#changed = false; this.emit('change'); });
  }

  #relay(url: string): Relay {
    let relay = this.#relays.get(url);
    if (!relay) {
      relay = new Relay(url, this.#identity, this.#timing, {
        ready: value => this.#ready(value), down: value => this.#down(value), control: (value, message) => this.#control(value, message),
        binary: (value, from, payload) => this.#binary(value, from, payload), keepalive: value => this.#allow(value),
      });
      this.#relays.set(url, relay);
    }
    return relay;
  }

  /** Closes connections to relays that nothing uses any more. */
  #prune(): void {
    for (const [url, relay] of this.#relays) {
      if (url === this.#home || this.#accepting?.relay === relay || this.#invitation?.relay === relay || [...this.#peers.values()].some(peer => peer.relay === url)) continue;
      this.#relays.delete(url);
      relay.stop();
    }
  }

  #allowed(relay: Relay): string[] {
    const pairing = [this.#accepting?.relay === relay ? this.#accepting.address : undefined, this.#invitation?.relay === relay ? this.#invitation.candidate?.address : undefined];
    const paired = [...this.#peers.values()].filter(peer => peer.relay === relay.url).map(peer => peer.address);
    return [...new Set([...pairing.filter(address => address !== undefined), ...paired])].slice(0, MAX_PEERS);
  }

  #allow(relay: Relay): void {
    if (relay.ready) relay.text({ type: 'allow', peers: this.#allowed(relay) });
  }

  #invite(): void {
    const invitation = this.#invitation!;
    const seconds = Math.min(900, Math.max(1, Math.ceil((invitation.expires - Date.now()) / 1000)));
    invitation.relay.text({ type: 'invite', ticket_hash: encode(createHash('sha256').update(invitation.ticket).digest()), seconds });
  }

  #ready(relay: Relay): void {
    this.#allow(relay);
    // The relay forgets an invitation with its connection.
    if (this.#invitation?.relay === relay && this.#invitation.expires > Date.now()) this.#invite();
    if (this.#accepting?.relay === relay && this.#accepting.stage === 'connecting') this.#join();
    this.#change();
  }

  #down(relay: Relay): void {
    for (const peer of this.#peers.values()) if (peer.relay === relay.url) this.#reset(peer);
    if (this.#invitation?.relay === relay) this.#invitation.candidate = undefined;
    const accepting = this.#accepting;
    if (accepting?.relay === relay && (accepting.stage !== 'connecting' || relay.state === 'replaced')) this.#refuse('relay', relay.error ?? 'The relay connection was lost');
    this.#change();
  }

  #control(relay: Relay, message: Control): void {
    const accepting = this.#accepting?.relay === relay ? this.#accepting : undefined;
    if (message.type === 'presence') this.#presence(relay, message.peer, message.online);
    else if (message.type === 'refused') {
      if (accepting?.stage === 'joining') this.#refuse('refused', 'The relay refused the invitation: it has expired or was used, or the other environment is offline');
    } else if (message.type === 'joined') {
      if (accepting?.stage === 'joining' && accepting.address === message.peer) this.#first(accepting);
      else {
        const invitation = this.#invitation;
        if (invitation?.relay === relay && invitation.expires > Date.now()) invitation.candidate = { address: message.peer };
        // Otherwise nobody was expected: this takes the permission back.
        else this.#allow(relay);
      }
    }
  }

  #join(): void {
    const accepting = this.#accepting!;
    accepting.stage = 'joining';
    this.#allow(accepting.relay);
    accepting.relay.text({ type: 'join', to: accepting.address, ticket: accepting.ticket });
  }

  #first(accepting: Accepting): void {
    const bytes = decode(accepting.address);
    accepting.handshake = new Handshake({ initiator: true, prologue: Buffer.concat([Buffer.from('quotient-link-pair-v1'), this.#identity.publicKey, bytes]), s: this.#channelKey, rs: accepting.channel, psk: accepting.key, aead: this.#aead });
    accepting.stage = 'second';
    accepting.relay.binary(bytes, PAIR_FIRST, accepting.handshake.write(Buffer.from(JSON.stringify({ name: this.#name }))));
  }

  /** The inviting side answers the first pairing message. */
  #pairFirst(relay: Relay, from: string, content: Buffer): void {
    const invitation = this.#invitation;
    const candidate = invitation?.candidate;
    if (!invitation || invitation.relay !== relay || invitation.expires <= Date.now() || candidate?.address !== from || candidate.keys) return;
    if (!this.#peers.has(from) && this.#peers.size >= MAX_PEERS) return;
    const bytes = decode(from);
    const handshake = new Handshake({ initiator: false, prologue: Buffer.concat([Buffer.from('quotient-link-pair-v1'), bytes, this.#identity.publicKey]), s: this.#channelKey, psk: invitation.key, aead: this.#aead });
    let name: string, answer: Buffer;
    try {
      name = printable(pairingPayload.parse(JSON.parse(handshake.read(content).toString('utf8'))).name);
      answer = handshake.write(Buffer.from(JSON.stringify({ name: this.#name })));
    } catch { return; }
    candidate.keys = { ...handshake.split(), channel: handshake.remoteStatic!, name };
    relay.binary(bytes, PAIR_SECOND, answer);
  }

  #pairSecond(relay: Relay, from: string, content: Buffer): void {
    const accepting = this.#accepting;
    if (!accepting || accepting.relay !== relay || accepting.address !== from || accepting.stage !== 'second') return;
    let payload: Buffer;
    try { payload = accepting.handshake!.read(content); } catch { return; }
    try { accepting.name = printable(pairingPayload.parse(JSON.parse(payload.toString('utf8'))).name); }
    catch { return this.#refuse('refused', 'The other environment sent a malformed pairing message'); }
    const keys = accepting.handshake!.split();
    accepting.send = keys.send; accepting.receive = keys.receive; accepting.stage = 'confirm';
    // A known environment keeps its record until the new pairing has succeeded.
    if (!this.#peers.has(from)) {
      if (this.#peers.size >= MAX_PEERS) return this.#refuse('refused', `Only ${MAX_PEERS} environments can be paired`);
      this.#peers.set(from, peerState(from, accepting.channel, relay.url, accepting.name, true));
      try { this.#save(); } catch { return this.#refuse('storage', 'The pairing could not be stored'); }
    }
    relay.binary(decode(from), DATA, accepting.send.encrypt(PAIRED));
  }

  /** Stores a confirmed pairing in place of any earlier record. */
  #store(address: string, channel: Buffer, relay: string, name: string): Peer {
    const before = this.#peers.get(address);
    const peer = peerState(address, channel, relay, name);
    this.#peers.set(address, peer);
    try { this.#save(); } catch (error) {
      if (before) this.#peers.set(address, before); else this.#peers.delete(address);
      throw error;
    }
    if (before) this.#reset(before);
    return peer;
  }

  #refuse(code: LinkErrorCode, reason: string): void {
    const accepting = this.#accepting;
    if (!accepting) return;
    this.#accepting = undefined;
    clearTimeout(accepting.timer);
    try {
      if (this.#peers.get(accepting.address)?.pending) { this.#peers.delete(accepting.address); this.#save(); }
    } catch {
      // The record stays marked as pending, so the next start drops it.
    }
    this.#allow(accepting.relay);
    this.#prune();
    this.#change();
    accepting.reject(new LinkError(code, reason));
  }

  #binary(relay: Relay, from: string, payload: Buffer): void {
    const type = payload[0], content = payload.subarray(1);
    if (type === PAIR_FIRST) return this.#pairFirst(relay, from, content);
    if (type === PAIR_SECOND) return this.#pairSecond(relay, from, content);
    if (type === DATA && this.#confirmation(relay, from, content)) return;
    const peer = this.#peers.get(from);
    if (!peer || peer.pending || peer.relay !== relay.url) return;
    if (type === DATA) this.#data(peer, content);
    else if (type === CHANNEL_FIRST) { if (!this.#initiates(peer)) this.#respond(peer, content); }
    else if (type === CHANNEL_SECOND) { if (this.#initiates(peer)) this.#answered(peer, content); }
    else if (type === NO_CHANNEL && !content.length && this.#initiates(peer)) this.#schedule(peer);
  }

  /** Whether a data message was the `paired` that finishes a pairing, on either side. */
  #confirmation(relay: Relay, from: string, content: Buffer): boolean {
    const accepting = this.#accepting;
    if (accepting?.relay === relay && accepting.address === from && accepting.stage === 'confirm') {
      const plaintext = accepting.receive!.decrypt(content);
      if (plaintext) {
        if (!plaintext.equals(PAIRED)) { this.#refuse('refused', 'The other environment did not confirm the pairing'); return true; }
        let peer: Peer;
        try { peer = this.#store(from, accepting.channel, relay.url, accepting.name!); }
        catch { this.#refuse('storage', 'The pairing could not be stored'); return true; }
        this.#accepting = undefined;
        clearTimeout(accepting.timer);
        this.#paired(relay, peer);
        accepting.resolve(from);
        return true;
      }
    }
    const invitation = this.#invitation;
    const keys = invitation?.candidate?.keys;
    if (!invitation || !keys || invitation.relay !== relay || invitation.candidate!.address !== from || invitation.expires <= Date.now()) return false;
    const plaintext = keys.receive.decrypt(content);
    if (!plaintext) return false;
    // Checked again here: an acceptance under way may have taken the last place.
    if (!plaintext.equals(PAIRED) || (!this.#peers.has(from) && this.#peers.size >= MAX_PEERS)) return true;
    const peer = this.#store(from, keys.channel, relay.url, keys.name);
    // The invitation is over before `paired` goes out: it pairs once.
    this.#invitations++;
    this.#invitation = undefined;
    clearTimeout(invitation.timer);
    relay.text({ type: 'invite', ticket_hash: null });
    relay.binary(peer.bytes, DATA, keys.send.encrypt(PAIRED));
    this.#paired(relay, peer);
    return true;
  }

  #paired(relay: Relay, peer: Peer): void {
    this.#allow(relay);
    this.#prune();
    this.emit('paired', peer.address);
    if (this.#initiates(peer)) this.#start(peer);
    this.#change();
  }

  // Channel

  #initiates(peer: Peer): boolean { return Buffer.compare(this.#identity.publicKey, peer.bytes) < 0; }
  #online(peer: Peer): boolean { return !!this.#relays.get(peer.relay)?.online.has(peer.address); }
  #prologue(initiator: Buffer, responder: Buffer): Buffer { return Buffer.concat([Buffer.from('quotient-link-v1'), initiator, responder]); }

  #presence(relay: Relay, address: string, online: boolean): void {
    // Only allowed peers are remembered, so the relay cannot grow this set at will.
    if (online && this.#allowed(relay).includes(address)) relay.online.add(address); else relay.online.delete(address);
    const peer = this.#peers.get(address);
    if (peer && peer.relay === relay.url) {
      if (!online) this.#reset(peer);
      else if (!peer.pending && !peer.current && !peer.attempt && this.#initiates(peer)) this.#start(peer);
    }
    this.#change();
  }

  #start(peer: Peer): void {
    clearTimeout(peer.retry); clearTimeout(peer.delayed); peer.delayed = undefined;
    const relay = this.#relays.get(peer.relay);
    if (!relay?.ready || !this.#online(peer) || peer.pending) return;
    const handshake = new Handshake({ initiator: true, prologue: this.#prologue(this.#identity.publicKey, peer.bytes), s: this.#channelKey, rs: peer.channel, aead: this.#aead });
    let first: Buffer;
    // A stored channel key of small order cannot be used; the peer just stays closed.
    try { first = handshake.write(EMPTY); } catch { return; }
    peer.attempt = { handshake };
    peer.lastStart = Date.now();
    relay.binary(peer.bytes, CHANNEL_FIRST, first);
    peer.retry = setTimeout(() => this.#start(peer), Math.min(this.#timing.retry * 2 ** Math.min(peer.attempts++, 30), this.#timing.retryMax));
  }

  /** A new handshake asked for by a lost channel: not more often than the protocol allows. */
  #schedule(peer: Peer): void {
    if (peer.delayed || !this.#online(peer)) return;
    const wait = peer.lastStart + this.#timing.lost - Date.now();
    if (wait <= 0) this.#start(peer);
    else peer.delayed = setTimeout(() => { peer.delayed = undefined; this.#start(peer); }, wait);
  }

  #respond(peer: Peer, content: Buffer): void {
    const handshake = new Handshake({ initiator: false, prologue: this.#prologue(peer.bytes, this.#identity.publicKey), s: this.#channelKey, aead: this.#aead });
    let answer: Buffer;
    try {
      if (handshake.read(content).length || !handshake.remoteStatic!.equals(peer.channel)) return;
      answer = handshake.write(EMPTY);
    } catch { return; }
    peer.next = session(handshake.split());
    this.#relays.get(peer.relay)?.binary(peer.bytes, CHANNEL_SECOND, answer);
  }

  #answered(peer: Peer, content: Buffer): void {
    const attempt = peer.attempt;
    if (!attempt || attempt.session) return;
    try { if (attempt.handshake.read(content).length) return; } catch { return; }
    attempt.session = session(attempt.handshake.split());
    this.#relays.get(peer.relay)?.binary(peer.bytes, DATA, attempt.session.send.encrypt(EMPTY));
  }

  #data(peer: Peer, content: Buffer): void {
    this.#expire(peer);
    const relay = this.#relays.get(peer.relay)!;
    // Newest keys first. A handshake's keys open nothing but its empty confirmation.
    const unconfirmed = this.#initiates(peer) ? peer.attempt?.session : peer.next;
    const confirmation = unconfirmed?.receive.decrypt(content);
    if (unconfirmed && confirmation) {
      if (confirmation.length) return;
      const responder = !this.#initiates(peer);
      this.#open(peer, unconfirmed);
      if (responder) relay.binary(peer.bytes, DATA, unconfirmed.send.encrypt(EMPTY));
      return;
    }
    for (const keys of peer.current ? [peer.current, ...peer.old] : []) {
      const plaintext = keys.receive.decrypt(content);
      if (!plaintext) continue;
      // A second message on the new channel shows that the other side has moved to it.
      if (keys === peer.current && ++keys.received >= 2) this.#forgetOld(peer);
      if (plaintext.length) queueMicrotask(() => { if (!this.#closed) this.emit('message', peer.address, plaintext); });
      this.#wear(peer, keys);
      return;
    }
    if (peer.current) this.#end(peer);
    else if (this.#initiates(peer)) { if (!peer.attempt) this.#schedule(peer); }
    else if (!peer.next) relay.binary(peer.bytes, NO_CHANNEL, EMPTY);
  }

  #open(peer: Peer, keys: Session): void {
    this.#forgetOld(peer, false);
    if (peer.current) peer.old = [peer.current, ...peer.old].slice(0, 2);
    if (peer.old.length) peer.dropOld = setTimeout(() => this.#forgetOld(peer), this.#timing.oldKeys);
    keys.opened = Date.now();
    keys.received = 1;
    peer.current = keys;
    clearTimeout(peer.renewal);
    if (this.#initiates(peer)) {
      clearTimeout(peer.retry); clearTimeout(peer.delayed); peer.delayed = undefined;
      peer.attempt = undefined; peer.attempts = 0;
      peer.renewal = setTimeout(() => this.#start(peer), this.#timing.renew);
    } else {
      peer.next = undefined;
      peer.renewal = setTimeout(() => this.#end(peer), this.#timing.expire);
    }
    this.#change();
  }

  /** Also stops the timer that would drop them, and by default the keys themselves. */
  #forgetOld(peer: Peer, keys = true): void {
    clearTimeout(peer.dropOld);
    if (keys) peer.old = [];
  }

  /** Timers stand still while a computer sleeps, so the age is checked on use too. */
  #expire(peer: Peer): void {
    if (peer.current && !this.#initiates(peer) && Date.now() - peer.current.opened > this.#timing.expire) this.#end(peer);
  }

  #wear(peer: Peer, keys: Session): void {
    const used = keys.send.count > keys.receive.count ? keys.send.count : keys.receive.count;
    if (used >= MAX_MESSAGES && peer.current === keys) this.#end(peer);
    else if (used >= MAX_MESSAGES / 2n && this.#initiates(peer) && !peer.attempt) this.#schedule(peer);
  }

  /** The channel is gone while the other may still be there. */
  #end(peer: Peer): void {
    this.#forgetOld(peer);
    clearTimeout(peer.renewal);
    peer.current = undefined;
    if (this.#online(peer)) {
      if (!this.#initiates(peer)) this.#relays.get(peer.relay)!.binary(peer.bytes, NO_CHANNEL, EMPTY);
      else if (!peer.attempt) this.#schedule(peer);
    }
    this.#change();
  }

  /** Everything about the channel goes: the other is offline, forgotten or paired anew. */
  #reset(peer: Peer): void {
    const open = !!peer.current;
    this.#forgetOld(peer);
    clearTimeout(peer.retry); clearTimeout(peer.delayed); clearTimeout(peer.renewal);
    peer.current = undefined; peer.attempt = undefined; peer.next = undefined; peer.delayed = undefined;
    peer.attempts = 0; peer.lastStart = 0;
    if (open) this.#change();
  }
}
