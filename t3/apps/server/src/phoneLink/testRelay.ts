// A small in-process relay for tests: the parts of docs/link.md that pairing and messages need.
// Trimmed from test/link-helpers.ts in the repository root, which this package cannot import.
// oxlint-disable effecttsgo/node-builtin-import -- a plain test server for the plain link module.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

interface Client {
  readonly socket: NodeStream.Duplex;
  readonly nonce: string;
  readonly host: string;
  address: string;
  allow: Set<string>;
  invite?: string | undefined;
}

type ClientMessage =
  | { type: "hello"; address: string; signature: string }
  | { type: "allow"; peers: Array<string> }
  | { type: "invite"; ticket_hash: string | null }
  | { type: "join"; to: string; ticket: string };

const ticketHash = (ticket: string) =>
  NodeCrypto.createHash("sha256").update(Buffer.from(ticket, "base64url")).digest("base64url");

export class TestRelay {
  url = "";
  private readonly clients = new Map<string, Client>();
  private readonly server = NodeHttp.createServer();
  private readonly sockets = new Set<NodeStream.Duplex>();

  async listen(): Promise<this> {
    this.server.on("upgrade", (request, socket) =>
      this.accept(socket, request.headers.host!, request.headers["sec-websocket-key"]!),
    );
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as NodeNet.AddressInfo).port}`;
    return this;
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
    this.server.close();
  }

  /** The relay does not acknowledge `invite`; a test waits for it before using the invitation. */
  holds(invitation: string): boolean {
    const { address, ticket } = JSON.parse(
      Buffer.from(invitation.slice(invitation.indexOf(":") + 1), "base64url").toString(),
    ) as { address: string; ticket: string };
    return this.clients.get(address)?.invite === ticketHash(ticket);
  }

  private accept(socket: NodeStream.Duplex, host: string, key: string): void {
    this.sockets.add(socket);
    const accept = NodeCrypto.createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const client: Client = {
      socket,
      host,
      address: "",
      nonce: NodeCrypto.randomBytes(32).toString("base64url"),
      allow: new Set(),
    };
    let buffered = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("close", () => {
      this.sockets.delete(socket);
      if (this.clients.get(client.address) !== client) return;
      this.clients.delete(client.address);
      for (const other of this.clients.values()) {
        if (this.mutual(client, other)) this.presence(other, client.address, false);
      }
    });
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (buffered.length < 2) return;
        let length = buffered[1]! & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffered.length < 4) return;
          length = buffered.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffered.length < 10) return;
          length = Number(buffered.readBigUInt64BE(2));
          offset = 10;
        }
        if (buffered.length < offset + 4 + length) return;
        const opcode = buffered[0]! & 0x0f;
        const mask = buffered.subarray(offset, offset + 4);
        const data = Buffer.from(buffered.subarray(offset + 4, offset + 4 + length));
        for (let index = 0; index < data.length; index++) data[index]! ^= mask[index % 4]!;
        buffered = buffered.subarray(offset + 4 + length);
        if (opcode === 8) return void socket.end();
        if (opcode === 1) this.text(client, JSON.parse(data.toString()) as ClientMessage);
        if (opcode === 2) this.forward(client, data);
      }
    });
    this.json(client, { type: "challenge", version: 1, nonce: client.nonce });
  }

  private frame(client: Client, opcode: number, body: Buffer): void {
    let header: Buffer;
    if (body.length < 126) header = Buffer.from([0x80 | opcode, body.length]);
    else if (body.length < 65536) {
      header = Buffer.from([0x80 | opcode, 126, 0, 0]);
      header.writeUInt16BE(body.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(body.length), 2);
    }
    if (client.socket.writable) client.socket.write(Buffer.concat([header, body]));
  }

  private json(client: Client, message: object): void {
    this.frame(client, 1, Buffer.from(JSON.stringify(message)));
  }

  private mutual(one: Client, other: Client): boolean {
    return one.allow.has(other.address) && other.allow.has(one.address);
  }

  private presence(client: Client, peer: string, online: boolean): void {
    this.json(client, { type: "presence", peer, online });
  }

  private text(client: Client, message: ClientMessage): void {
    if (message.type === "hello") {
      const signed = ["quotient-relay-link-v1", client.host, client.nonce, message.address];
      const publicKey = NodeCrypto.createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: message.address },
        format: "jwk",
      });
      const signature = Buffer.from(message.signature, "base64url");
      if (!NodeCrypto.verify(null, Buffer.from(signed.join("\n")), publicKey, signature)) {
        return void client.socket.destroy();
      }
      this.clients.get(message.address)?.socket.destroy();
      client.address = message.address;
      this.clients.set(client.address, client);
      this.json(client, { type: "ready" });
    } else if (message.type === "allow") {
      const before = client.allow;
      client.allow = new Set(message.peers);
      for (const address of new Set([...before, ...client.allow])) {
        const other = this.clients.get(address);
        if (!other?.allow.has(client.address)) continue;
        if (before.has(address) === client.allow.has(address)) continue;
        this.presence(client, address, client.allow.has(address));
        this.presence(other, client.address, client.allow.has(address));
      }
    } else if (message.type === "invite") {
      client.invite = message.ticket_hash ?? undefined;
    } else {
      const other = this.clients.get(message.to);
      if (!other || other.invite !== ticketHash(message.ticket)) {
        return this.json(client, { type: "refused", request: "join" });
      }
      const was = this.mutual(client, other);
      other.invite = undefined;
      client.allow.add(other.address);
      other.allow.add(client.address);
      this.json(client, { type: "joined", peer: other.address });
      this.json(other, { type: "joined", peer: client.address });
      if (!was) {
        this.presence(client, other.address, true);
        this.presence(other, client.address, true);
      }
    }
  }

  private forward(client: Client, data: Buffer): void {
    const to = data.subarray(0, 32).toString("base64url");
    const recipient = this.clients.get(to);
    if (recipient?.allow.has(client.address)) {
      const from = Buffer.from(client.address, "base64url");
      this.frame(recipient, 2, Buffer.concat([from, data.subarray(32)]));
    } else {
      this.json(client, { type: "undelivered", to });
    }
  }
}
