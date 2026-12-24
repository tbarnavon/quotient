// A small in-process relay that follows docs/link.md closely enough, and can be told to misbehave.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { TestContext } from 'node:test';
import { Link, type LinkTiming } from '../src/link.js';

export const quick: Partial<LinkTiming> = { reconnectMin: 20, reconnectMax: 100, retry: 150, retryMax: 600, lost: 40, pairing: 1500, signIn: 2000 };

export async function until(check: () => unknown, what = 'condition', timeout = 5000): Promise<void> {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface Client { socket: Duplex; address: string; nonce: string; host: string; allow: Set<string>; invite?: string }
export interface Passed { from: string; to: string; payload: Buffer }

export class FakeRelay {
  url = '';
  readonly clients = new Map<string, Client>();
  readonly log: Passed[] = [];
  readonly texts: Array<{ address: string; type: string }> = [];
  connections = 0;
  /** What the recipient gets instead of one message: nothing, altered or repeated messages, or another sender. */
  intercept: (message: Passed) => Passed[] = message => [message];
  private readonly server = createServer();
  private readonly sockets = new Set<Duplex>();

  async listen(): Promise<this> {
    this.server.on('upgrade', (request, socket) => this.accept(socket, request.headers.host!, request.headers['sec-websocket-key']!));
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
    this.server.close();
  }

  private accept(socket: Duplex, host: string, key: string): void {
    this.connections++;
    this.sockets.add(socket);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
    const client: Client = { socket, host, address: '', nonce: randomBytes(32).toString('base64url'), allow: new Set() };
    let buffered = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('close', () => {
      this.sockets.delete(socket);
      if (this.clients.get(client.address) === client) this.remove(client);
    });
    socket.on('data', chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (buffered.length < 2) return;
        let length = buffered[1]! & 0x7f, offset = 2;
        if (length === 126) { if (buffered.length < 4) return; length = buffered.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffered.length < 10) return; length = Number(buffered.readBigUInt64BE(2)); offset = 10; }
        if (buffered.length < offset + 4 + length) return;
        const opcode = buffered[0]! & 0x0f, mask = buffered.subarray(offset, offset + 4);
        const data = Buffer.from(buffered.subarray(offset + 4, offset + 4 + length));
        for (let index = 0; index < data.length; index++) data[index]! ^= mask[index % 4]!;
        buffered = buffered.subarray(offset + 4 + length);
        if (opcode === 8) { socket.end(); return; }
        if (opcode === 1) this.text(client, JSON.parse(data.toString()));
        if (opcode === 2) this.forward(client, data);
      }
    });
    this.raw(socket, 1, JSON.stringify({ type: 'challenge', version: 1, nonce: client.nonce }));
  }

  raw(socket: Duplex, opcode: number, data: string | Buffer): void {
    const body = Buffer.from(data);
    let header: Buffer;
    if (body.length < 126) header = Buffer.from([0x80 | opcode, body.length]);
    else if (body.length < 65536) { header = Buffer.from([0x80 | opcode, 126, 0, 0]); header.writeUInt16BE(body.length, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(body.length), 2); }
    if (socket.writable) socket.write(Buffer.concat([header, body]));
  }

  send(address: string, message: object | string): void {
    this.raw(this.clients.get(address)!.socket, 1, typeof message === 'string' ? message : JSON.stringify(message));
  }

  deliver(message: Passed): void {
    const recipient = this.clients.get(message.to);
    if (recipient) this.raw(recipient.socket, 2, Buffer.concat([Buffer.from(message.from, 'base64url'), message.payload]));
  }

  kick(address: string, code: number): void {
    const client = this.clients.get(address)!;
    this.remove(client);
    this.raw(client.socket, 8, Buffer.from([code >> 8, code & 0xff]));
    client.socket.end();
  }

  private mutual(one: Client, other: Client): boolean { return one.allow.has(other.address) && other.allow.has(one.address); }
  private presence(client: Client, peer: string, online: boolean): void { this.raw(client.socket, 1, JSON.stringify({ type: 'presence', peer, online })); }

  private remove(client: Client): void {
    this.clients.delete(client.address);
    for (const other of this.clients.values()) if (this.mutual(client, other)) this.presence(other, client.address, false);
  }

  private text(client: Client, message: any): void {
    this.texts.push({ address: client.address || message.address, type: message.type });
    if (message.type === 'hello') {
      const signed = ['quotient-relay-link-v1', client.host, client.nonce, message.address].join('\n');
      const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: message.address }, format: 'jwk' });
      if (!verify(null, Buffer.from(signed), key, Buffer.from(message.signature, 'base64url'))) return this.raw(client.socket, 8, Buffer.from([0x0f, 0xa3]));
      const old = this.clients.get(message.address);
      if (old) this.kick(message.address, 4001);
      client.address = message.address;
      this.clients.set(client.address, client);
      this.raw(client.socket, 1, '{"type":"ready"}');
    } else if (message.type === 'allow') {
      const before = client.allow;
      client.allow = new Set(message.peers);
      for (const address of new Set([...before, ...client.allow])) {
        const other = this.clients.get(address);
        if (!other?.allow.has(client.address) || before.has(address) === client.allow.has(address)) continue;
        this.presence(client, address, client.allow.has(address));
        this.presence(other, client.address, client.allow.has(address));
      }
    } else if (message.type === 'invite') {
      client.invite = message.ticket_hash ?? undefined;
    } else if (message.type === 'join') {
      const other = this.clients.get(message.to);
      if (!other || other.invite !== createHash('sha256').update(Buffer.from(message.ticket, 'base64url')).digest('base64url')) return this.raw(client.socket, 1, '{"type":"refused","request":"join"}');
      const was = this.mutual(client, other);
      other.invite = undefined;
      for (const [one, two] of [[client, other], [other, client]] as const) {
        one.allow.add(two.address);
        this.raw(one.socket, 1, JSON.stringify({ type: 'joined', peer: two.address }));
      }
      if (!was) { this.presence(client, other.address, true); this.presence(other, client.address, true); }
    }
  }

  private forward(client: Client, data: Buffer): void {
    const message = { from: client.address, to: data.subarray(0, 32).toString('base64url'), payload: data.subarray(32) };
    this.log.push(message);
    for (const out of this.intercept(message)) {
      if (this.clients.get(out.to)?.allow.has(out.from)) this.deliver(out);
      else this.raw(client.socket, 1, JSON.stringify({ type: 'undelivered', to: out.to }));
    }
  }
}

export interface Environment { link: Link; directory: string; received: Array<{ from: string; data: string }>; restart(relay?: string): Environment }

export function environment(t: TestContext, relay: string, name: string, timing: Partial<LinkTiming> = {}, directory?: string): Environment {
  const dir = directory ?? join(mkdtempSync(join(tmpdir(), 'quotient-link-test-')), 'state');
  const link = new Link({ directory: dir, relay, name, timing: { ...quick, ...timing } });
  const received: Environment['received'] = [];
  link.on('message', (from, data) => received.push({ from, data: data.toString() }));
  t.after(() => { link.close(); if (!directory) rmSync(join(dir, '..'), { recursive: true, force: true }); });
  return { link, directory: dir, received, restart: (next = relay) => { link.close(); return environment(t, next, name, timing, dir); } };
}

export const open = (link: Link, peer: Link) => link.list().some(value => value.address === peer.address && value.open);
export const connected = (one: Environment, two: Environment) => until(() => open(one.link, two.link) && open(two.link, one.link), 'an open channel');

/** The environment that starts the channel first. */
export function ordered(one: Environment, two: Environment): [initiator: Environment, responder: Environment] {
  return Buffer.compare(Buffer.from(one.link.address, 'base64url'), Buffer.from(two.link.address, 'base64url')) < 0 ? [one, two] : [two, one];
}

export async function exchange(one: Environment, two: Environment, text: string): Promise<void> {
  await one.link.send(two.link.address, Buffer.from(`${text} >`));
  await two.link.send(one.link.address, Buffer.from(`${text} <`));
  await until(() => two.received.some(value => value.data === `${text} >`) && one.received.some(value => value.data === `${text} <`), `messages ${text}`);
}

/** The relay does not acknowledge `invite`, and here the other side can be faster than it arrives. */
export async function invite(fake: FakeRelay, link: Link): Promise<string> {
  const text = await link.createInvitation();
  const ticket = Buffer.from(JSON.parse(Buffer.from(text.slice(text.indexOf(':') + 1), 'base64url').toString()).ticket, 'base64url');
  const hash = createHash('sha256').update(ticket).digest('base64url');
  await until(() => fake.clients.get(link.address)?.invite === hash, 'the invitation to arrive');
  return text;
}
