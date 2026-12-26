/**
 * Encryption of the backups that leave the server (docs/19-backup.md).
 *
 * A file is a header and then chunks of 64 KiB, each sealed with AES-256-GCM. Every file has its own random salt,
 * so its own key and nonces. A chunk's nonce is its number plus a mark on the last one, so a chunk that is changed,
 * moved, dropped or added does not open, and neither does a file that stops early.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

const magic = Buffer.from('QTBK\x01', 'latin1');
const saltSize = 32, checkSize = 16, tagSize = 16, chunkSize = 64 * 1024;
const headerSize = magic.length + saltSize + checkSize;
/** Crockford's base32: no I, L, O or U to mistake while copying. */
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const codeBytes = 20, codeLength = 32;

const derive = (secret: Buffer, salt: Buffer | string, info: string) => Buffer.from(hkdfSync('sha256', secret, salt, info, 32));
const keyOf = (secret: Buffer) => derive(secret, 'quotient-backup', 'recovery-code-v1');

/** Names a key without saying anything about it. */
export const keyId = (key: Buffer) => createHmac('sha256', key).update('key-id').digest('hex').slice(0, 8);

/** 160 random bits, and the key that comes from them. The code is shown once and never kept. */
export function newRecoveryCode(): { code: string; key: Buffer } {
  const secret = randomBytes(codeBytes);
  let bits = BigInt(`0x${secret.toString('hex')}`), text = '';
  for (let index = 0; index < codeLength; index++) { text = alphabet[Number(bits & 31n)] + text; bits >>= 5n; }
  return { code: text.match(/.{4}/g)!.join('-'), key: keyOf(secret) };
}

/** The key of a recovery code, however it was typed. */
export function keyFromCode(code: string): Buffer {
  const text = code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (text.length !== codeLength || [...text].some(letter => !alphabet.includes(letter))) throw new Error(`A recovery code has ${codeLength} letters and digits`);
  let bits = 0n;
  for (const letter of text) bits = bits << 5n | BigInt(alphabet.indexOf(letter));
  return keyOf(Buffer.from(bits.toString(16).padStart(codeBytes * 2, '0'), 'hex'));
}

function nonce(counter: number, last: boolean): Buffer {
  const value = Buffer.alloc(12);
  value.writeUIntBE(counter, 5, 6);
  value[11] = last ? 1 : 0;
  return value;
}
const check = (fileKey: Buffer) => createHmac('sha256', fileKey).update('check').digest().subarray(0, checkSize);

export function encryptStream(key: Buffer): Transform {
  const salt = randomBytes(saltSize), fileKey = derive(key, salt, 'file-v1');
  const header = Buffer.concat([magic, salt, check(fileKey)]);
  let waiting: Buffer = Buffer.alloc(0), counter = 0;
  const seal = (data: Buffer, last: boolean) => {
    const cipher = createCipheriv('aes-256-gcm', fileKey, nonce(counter++, last));
    cipher.setAAD(header);
    return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  };
  const stream = new Transform({
    transform(part: Buffer, _encoding, done: TransformCallback) {
      waiting = Buffer.concat([waiting, part]);
      // The last chunk is marked, so one is always held back until more arrives or the input ends.
      while (waiting.length > chunkSize) { this.push(seal(waiting.subarray(0, chunkSize), false)); waiting = waiting.subarray(chunkSize); }
      done();
    },
    flush(done: TransformCallback) { this.push(seal(waiting, true)); done(); },
  });
  stream.push(header);
  return stream;
}

const damaged = () => new Error('The encrypted backup is damaged, cut short or changed');

export function decryptStream(key: Buffer): Transform {
  let waiting: Buffer = Buffer.alloc(0), header: Buffer | undefined, fileKey: Buffer, counter = 0;
  const open = (data: Buffer, last: boolean) => {
    const decipher = createDecipheriv('aes-256-gcm', fileKey, nonce(counter++, last), { authTagLength: tagSize });
    decipher.setAAD(header!);
    decipher.setAuthTag(data.subarray(data.length - tagSize));
    try { return Buffer.concat([decipher.update(data.subarray(0, data.length - tagSize)), decipher.final()]); }
    catch { throw damaged(); }
  };
  return new Transform({
    transform(part: Buffer, _encoding, done: TransformCallback) {
      try {
        waiting = Buffer.concat([waiting, part]);
        if (!header) {
          if (waiting.length < headerSize) return done();
          if (!waiting.subarray(0, magic.length).equals(magic)) throw new Error('This is not an encrypted Quotient backup');
          header = Buffer.from(waiting.subarray(0, headerSize));
          fileKey = derive(key, header.subarray(magic.length, magic.length + saltSize), 'file-v1');
          if (!timingSafeEqual(check(fileKey), header.subarray(headerSize - checkSize))) throw new Error('Wrong recovery code for this backup (or its first bytes are damaged)');
          waiting = waiting.subarray(headerSize);
        }
        while (waiting.length > chunkSize + tagSize) { this.push(open(waiting.subarray(0, chunkSize + tagSize), false)); waiting = waiting.subarray(chunkSize + tagSize); }
        done();
      } catch (error) { done(error as Error); }
    },
    flush(done: TransformCallback) {
      try {
        if (!header || waiting.length < tagSize) throw damaged();
        this.push(open(waiting, true));
        done();
      } catch (error) { done(error as Error); }
    },
  });
}
