// COPY of src/link-noise.ts in the repository root; only the imports may differ.
// @ts-nocheck -- the root package checks the original. Change that first; test/t3-link-copy.test.ts fails on drift.
// Noise_IK and Noise_IKpsk2 over 25519, ChaChaPoly and SHA256, as in the Noise specification, revision 34.
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from 'node:crypto';

export interface KeyPair { publicKey: Buffer; privateKey: KeyObject }

const curves = { x25519: '302e020100300506032b656e04220420', ed25519: '302e020100300506032b657004220420' };
const TAG = 16, DH = 32, MAX_MESSAGE = 65535, MAX_NONCE = 2n ** 64n - 1n;
const EMPTY = Buffer.alloc(0);

export function keyPair(curve: keyof typeof curves = 'x25519', raw?: Buffer): KeyPair {
  const privateKey = raw
    ? createPrivateKey({ key: Buffer.concat([Buffer.from(curves[curve], 'hex'), raw]), format: 'der', type: 'pkcs8' })
    : generateKeyPairSync(curve as 'x25519').privateKey;
  return { privateKey, publicKey: Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x!, 'base64url') };
}

export function privateBytes(pair: KeyPair): Buffer {
  return Buffer.from(pair.privateKey.export({ format: 'jwk' }).d!, 'base64url');
}

function dh(own: KeyPair, remote: Buffer): Buffer {
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: remote.toString('base64url') }, format: 'jwk' });
  const shared = diffieHellman({ privateKey: own.privateKey, publicKey });
  // A small-order public key would give a key that everybody knows.
  if (shared.every(byte => byte === 0)) throw new Error('Refused an all-zero X25519 result');
  return shared;
}

const sha256 = (...parts: Buffer[]) => { const hash = createHash('sha256'); for (const part of parts) hash.update(part); return hash.digest(); };
const hmac = (key: Buffer, ...parts: Buffer[]) => { const mac = createHmac('sha256', key); for (const part of parts) mac.update(part); return mac.digest(); };

function hkdf(chainingKey: Buffer, material: Buffer, outputs: 2 | 3): Buffer[] {
  const temp = hmac(chainingKey, material);
  const result: Buffer[] = [];
  for (let index = 1; index <= outputs; index++) result.push(hmac(temp, result.at(-1) ?? EMPTY, Buffer.from([index])));
  return result;
}

function nonce(n: bigint): Buffer {
  const bytes = Buffer.alloc(12);
  bytes.writeBigUInt64LE(n, 4);
  return bytes;
}

/** ChaCha20-Poly1305, with the tag behind the ciphertext. */
export interface Aead {
  seal(key: Buffer, nonce: Buffer, plaintext: Buffer, ad: Buffer): Buffer;
  /** Undefined when the message does not open. */
  open(key: Buffer, nonce: Buffer, ciphertext: Buffer, ad: Buffer): Buffer | undefined;
}

const nodeAead: Aead = {
  seal(key, iv, plaintext, ad) {
    const cipher = createCipheriv('chacha20-poly1305', key, iv, { authTagLength: TAG });
    cipher.setAAD(ad, { plaintextLength: plaintext.length });
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  },
  open(key, iv, ciphertext, ad) {
    const decipher = createDecipheriv('chacha20-poly1305', key, iv, { authTagLength: TAG });
    decipher.setAAD(ad, { plaintextLength: ciphertext.length - TAG });
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG));
    try { return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAG)), decipher.final()]); }
    catch { return undefined; }
  },
};

/** One direction of a channel. The counter only moves forward, and only for a message that was really sealed or opened. */
export class CipherState {
  #n = 0n;
  private readonly key: Buffer;
  private readonly aead: Aead;
  constructor(key: Buffer, aead: Aead = nodeAead) { this.key = key; this.aead = aead; }
  get count(): bigint { return this.#n; }

  encrypt(plaintext: Buffer, ad: Buffer = EMPTY): Buffer {
    if (this.#n >= MAX_NONCE) throw new Error('Nonces are used up');
    return this.aead.seal(this.key, nonce(this.#n++), plaintext, ad);
  }

  /** Undefined when this key and counter do not open the message. */
  decrypt(ciphertext: Buffer, ad: Buffer = EMPTY): Buffer | undefined {
    if (this.#n >= MAX_NONCE || ciphertext.length < TAG) return undefined;
    const plaintext = this.aead.open(this.key, nonce(this.#n), ciphertext, ad);
    if (plaintext) this.#n++;
    return plaintext;
  }
}

interface Symmetric { ck: Buffer; h: Buffer; cipher?: CipherState }

export interface HandshakeOptions {
  initiator: boolean;
  prologue: Buffer;
  s: KeyPair;
  /** The responder's static key; the initiator must know it. */
  rs?: Buffer;
  /** Makes the pattern IKpsk2. */
  psk?: Buffer;
  /** Only test vectors choose the ephemeral key. */
  e?: KeyPair;
  /** Replaces Node's own cipher, which Electron is built without. */
  aead?: Aead | undefined;
}

/** IK: `<- s`, then `-> e, es, s, ss` and `<- e, ee, se` (and `psk`). */
export class Handshake {
  #state: Symmetric;
  #step = 0;
  #e?: KeyPair;
  #re?: Buffer;
  #rs?: Buffer;
  private readonly initiator: boolean;
  private readonly s: KeyPair;
  private readonly psk?: Buffer | undefined;
  private readonly fixed?: KeyPair | undefined;
  private readonly aead?: Aead | undefined;

  constructor(options: HandshakeOptions) {
    this.initiator = options.initiator;
    this.s = options.s;
    this.psk = options.psk;
    this.fixed = options.e;
    this.aead = options.aead;
    this.#rs = options.initiator ? options.rs : undefined;
    if (options.initiator && options.rs?.length !== DH) throw new Error('The initiator needs the responder’s static key');
    if (options.psk && options.psk.length !== 32) throw new Error('A pre-shared key has 32 bytes');
    const name = Buffer.from(`Noise_IK${options.psk ? 'psk2' : ''}_25519_ChaChaPoly_SHA256`);
    const h = name.length <= 32 ? Buffer.concat([name, Buffer.alloc(32 - name.length)]) : sha256(name);
    this.#state = { ck: h, h };
    this.mixHash(this.#state, options.prologue);
    this.mixHash(this.#state, options.initiator ? this.#rs! : this.s.publicKey);
  }

  get remoteStatic(): Buffer | undefined { return this.#rs; }
  get done(): boolean { return this.#step >= 2; }

  private mixHash(state: Symmetric, data: Buffer): void { state.h = sha256(state.h, data); }
  private mixKey(state: Symmetric, material: Buffer): void {
    const [ck, key] = hkdf(state.ck, material, 2);
    state.ck = ck!; state.cipher = new CipherState(key!, this.aead);
  }
  private mixKeyAndHash(state: Symmetric, material: Buffer): void {
    const [ck, hash, key] = hkdf(state.ck, material, 3);
    state.ck = ck!; this.mixHash(state, hash!); state.cipher = new CipherState(key!, this.aead);
  }
  private seal(state: Symmetric, plaintext: Buffer): Buffer {
    const out = state.cipher ? state.cipher.encrypt(plaintext, state.h) : plaintext;
    this.mixHash(state, out);
    return out;
  }
  private open(state: Symmetric, ciphertext: Buffer): Buffer {
    const out = state.cipher ? state.cipher.decrypt(ciphertext, state.h) : ciphertext;
    if (!out) throw new Error('The handshake message does not decrypt');
    this.mixHash(state, ciphertext);
    return out;
  }
  private ephemeral(state: Symmetric, publicKey: Buffer): void {
    this.mixHash(state, publicKey);
    if (this.psk) this.mixKey(state, publicKey);
  }

  write(payload: Buffer): Buffer {
    const first = this.#step === 0;
    if (this.done || first !== this.initiator) throw new Error('Not this side’s turn');
    const state = { ...this.#state };
    const e = this.fixed ?? keyPair();
    const parts = [e.publicKey];
    this.ephemeral(state, e.publicKey);
    if (first) {
      this.mixKey(state, dh(e, this.#rs!));
      parts.push(this.seal(state, this.s.publicKey));
      this.mixKey(state, dh(this.s, this.#rs!));
    } else {
      this.mixKey(state, dh(e, this.#re!));
      this.mixKey(state, dh(e, this.#rs!));
      if (this.psk) this.mixKeyAndHash(state, this.psk);
    }
    parts.push(this.seal(state, payload));
    const message = Buffer.concat(parts);
    if (message.length > MAX_MESSAGE) throw new Error('The handshake message is too long');
    this.#state = state; this.#e = e; this.#step++;
    return message;
  }

  /** Returns the payload. A message that is refused leaves the handshake as it was. */
  read(message: Buffer): Buffer {
    const first = this.#step === 0;
    if (this.done || first === this.initiator) throw new Error('Not this side’s turn');
    if (message.length > MAX_MESSAGE || message.length < (first ? DH + DH + TAG + TAG : DH + TAG)) throw new Error('Wrong handshake message length');
    const state = { ...this.#state };
    const re = Buffer.from(message.subarray(0, DH));
    let rs = this.#rs, offset = DH;
    this.ephemeral(state, re);
    if (first) {
      this.mixKey(state, dh(this.s, re));
      rs = this.open(state, message.subarray(offset, offset += DH + TAG));
      this.mixKey(state, dh(this.s, rs));
    } else {
      this.mixKey(state, dh(this.#e!, re));
      this.mixKey(state, dh(this.s, re));
      if (this.psk) this.mixKeyAndHash(state, this.psk);
    }
    const payload = this.open(state, message.subarray(offset));
    this.#state = state; this.#re = re; this.#rs = rs; this.#step++;
    return payload;
  }

  split(): { send: CipherState; receive: CipherState } {
    if (this.#step !== 2) throw new Error('The handshake is not finished, or was already split');
    // A second split would start the same keys at nonce zero again.
    this.#step++;
    const [one, two] = hkdf(this.#state.ck, EMPTY, 2).map(key => new CipherState(key, this.aead)) as [CipherState, CipherState];
    return this.initiator ? { send: one, receive: two } : { send: two, receive: one };
  }
}
