// COPY of src/backup.ts, so the desktop app backs up its own data without Docker. Change both together:
// test/t3-link-copy.test.ts compares them.
/**
 * Backup and restore of the server's state (docs/19-backup.md).
 *
 * An archive is an ordinary .tar.gz with one folder per volume and, last, manifest.json with a checksum of every
 * file. SQLite databases are in use while we read them, so each is copied through SQLite (VACUUM INTO) rather than
 * byte for byte, which could catch it half written.
 */
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, createReadStream, createWriteStream, readFileSync, readlinkSync } from 'node:fs';
import { chmod, chown, copyFile, lchown, lstat, lutimes, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

export type Volume = {
  name: string;
  path: string;
  /** Paths inside the volume, `*` standing for one folder, that are rebuilt when missing. */
  exclude?: string[];
  /** A damaged database here fails the backup; elsewhere it is copied as it is, with a warning. */
  critical?: boolean;
  /** When set, only these folders (paths inside the volume) and what leads to them are read. */
  only?: string[];
};

export function stateVolumes(env: NodeJS.ProcessEnv = process.env): Volume[] {
  return [
    { name: 'data', path: '/data', exclude: ['quotient/project-copies/blobs', 'quotient/project-copies/tmp', 'quotient/project-copies/peers'], critical: true },
    { name: 'claude-home', path: '/home/node', exclude: ['.cache', '.npm'] },
    { name: 'sessions', path: '/sessions', exclude: ['*/tmp', '*/.cache'] },
    { name: 'fork-state', path: '/fork-state', exclude: ['caches', 'userdata/logs'], critical: true },
    { name: 'github', path: '/github' },
    ...(flag(env.QUOTIENT_BACKUP_INCLUDE_PROJECTS, false) ? [{ name: 'projects', path: '/projects' }] : []),
  ];
}

export function flag(value: string | undefined, fallback: boolean): boolean {
  const text = value?.trim().toLowerCase();
  if (!text) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  throw new Error(`Use true or false, not ${value}`);
}

function count(value: string | undefined, fallback: number, name: string): number {
  if (!value?.trim()) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 100000) throw new Error(`${name} must be a whole number from 1`);
  return number;
}

type Entry =
  | { path: string; type: 'directory'; mode: number; uid: number; gid: number; mtime: number }
  | { path: string; type: 'file'; mode: number; uid: number; gid: number; mtime: number; size: number; sha256: string }
  | { path: string; type: 'symlink'; mode: number; uid: number; gid: number; mtime: number; target: string };
/** Archive folders that are no volume: a restore leaves them in the archive, to be unpacked by hand. */
export const apart = ['android-keys'];
export type Manifest = { format: 1; createdAt: string; version: string; volumes: string[]; databases: Record<string, number>; warnings: string[]; entries: Entry[] };

const manifestName = 'manifest.json';
const archivePattern = /^quotient-backup-\d{8}T\d{9}Z\.tar\.gz$/;
const heartbeatName = '.quotient-running';
const moving = '.quotient-moving', previous = '.quotient-previous', done = '.quotient-done';
const reserved = new Set([moving, previous, done, heartbeatName, 'lost+found']);
/** Files up to this size are read whole, so one rewritten meanwhile is still taken in one piece. */
const wholeFile = 8 * 1024 * 1024;

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const appVersion = () => String(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version);
/** Encrypts an archive as it is written, and decrypts it again as it is read. */
export type Seal = { encrypt: () => Transform; decrypt: () => Transform };
const exists = async (path: string) => lstat(path).then(() => true, error => { if (code(error) === 'ENOENT') return false; throw error; });

// --- Tar ---------------------------------------------------------------------------------------------------------

function octal(header: Buffer, value: number, offset: number, length: number): void {
  header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, 'ascii');
}
const padding = (size: number) => Buffer.alloc((512 - size % 512) % 512);

/** A ustar header, preceded by a pax record when a name, link or number does not fit in it. */
function tarHeader(path: string, type: '0' | '2' | '5' | 'x', size: number, meta: { mode: number; uid: number; gid: number; mtime: number }, target = ''): Buffer {
  const long: Record<string, string> = {};
  if (Buffer.byteLength(path) > 100) long.path = path;
  if (Buffer.byteLength(target) > 100) long.linkpath = target;
  if (size >= 8 ** 11) long.size = String(size);
  for (const key of ['uid', 'gid'] as const) if (meta[key] >= 8 ** 7) long[key] = String(meta[key]);
  const header = Buffer.alloc(512);
  header.write(path, 0, 100);
  octal(header, meta.mode, 100, 8); octal(header, long.uid ? 0 : meta.uid, 108, 8); octal(header, long.gid ? 0 : meta.gid, 116, 8);
  octal(header, long.size ? 0 : size, 124, 12); octal(header, Math.max(0, Math.floor(meta.mtime)), 136, 12);
  header.write(' '.repeat(8), 148, 'ascii');
  header.write(type, 156, 'ascii');
  header.write(target, 157, 100);
  header.write('ustar\0' + '00', 257, 'ascii');
  octal(header, header.reduce((sum, byte) => sum + byte, 0), 148, 7);
  if (type === 'x' || !Object.keys(long).length) return header;
  const body = Buffer.from(Object.entries(long).map(([key, value]) => {
    const rest = ` ${key}=${value}\n`;
    // A pax record starts with its own length, digits included.
    let length = Buffer.byteLength(rest);
    while (length !== Buffer.byteLength(rest) + String(length).length) length = Buffer.byteLength(rest) + String(length).length;
    return `${length}${rest}`;
  }).join(''));
  return Buffer.concat([tarHeader('pax', 'x', body.length, meta), body, padding(body.length), header]);
}

class Reader {
  private buffer: Buffer = Buffer.alloc(0);
  private source: AsyncIterator<Buffer>;
  constructor(source: AsyncIterable<Buffer>) { this.source = source[Symbol.asyncIterator](); }
  async *take(length: number): AsyncGenerator<Buffer> {
    while (length > 0) {
      if (!this.buffer.length) {
        const next = await this.source.next();
        if (next.done) throw new Error('The archive is cut short');
        this.buffer = next.value;
      }
      const part = this.buffer.subarray(0, length);
      this.buffer = this.buffer.subarray(part.length);
      length -= part.length;
      yield part;
    }
  }
  async read(length: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of this.take(length)) parts.push(part);
    return Buffer.concat(parts);
  }
  /** Reads to the end, which is where gzip checks its own checksum. */
  async drain(): Promise<void> { while (!(await this.source.next()).done) this.buffer = Buffer.alloc(0); }
}

type Header = { path: string; type: string; size: number; mode: number; uid: number; gid: number; mtime: number; target: string };
async function* tarEntries(reader: Reader): AsyncGenerator<Header> {
  let long: Record<string, string> = {};
  for (;;) {
    const header = await reader.read(512);
    if (header.every(byte => byte === 0)) return;
    const text = (offset: number, length: number) => header.subarray(offset, offset + length).toString('utf8').split('\0')[0]!;
    const number = (offset: number, length: number) => {
      const value = parseInt(text(offset, length).trim() || '0', 8);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error('The archive has a damaged header');
      return value;
    };
    const checked = Buffer.from(header); checked.fill(' ', 148, 156);
    if (checked.reduce((sum, byte) => sum + byte, 0) !== number(148, 8)) throw new Error('The archive has a damaged header');
    const type = text(156, 1), size = long.size === undefined ? number(124, 12) : Number(long.size);
    if (type === 'x') {
      if (size > 65536) throw new Error('The archive has a damaged header');
      let body = await reader.read(size);
      await reader.read(padding(size).length);
      long = {};
      while (body.length) {
        const length = parseInt(body.toString('ascii', 0, 12), 10);
        if (!(length > 0 && length <= body.length)) throw new Error('The archive has a damaged header');
        const record = body.subarray(0, length - 1).toString('utf8');
        const match = /^\d+ ([a-z]+)=([\s\S]*)$/.exec(record);
        if (match) long[match[1]!] = match[2]!;
        body = body.subarray(length);
      }
      continue;
    }
    const entry = { path: long.path ?? text(0, 100), type, size, mode: number(100, 8) & 0o7777, uid: Number(long.uid ?? number(108, 8)),
      gid: Number(long.gid ?? number(116, 8)), mtime: number(136, 12), target: long.linkpath ?? text(157, 100) };
    long = {};
    yield entry;
    await reader.read(padding(size).length);
  }
}

// --- What an archive may contain ---------------------------------------------------------------------------------

/** A link may only lead somewhere inside its own volume, mounted at `root`. */
export function linkStaysInside(root: string, path: string, target: string): boolean {
  if (!target || target.includes('\0')) return false;
  const parts = target.split('/').filter(part => part && part !== '.');
  // `..` after a folder name would be resolved from wherever that folder leads, so only leading ones are allowed.
  if (parts.some((part, index) => part === '..' && parts.slice(0, index).some(before => before !== '..'))) return false;
  const resolved = posix.resolve(posix.dirname(posix.join(root, path)), target);
  return resolved === root || resolved.startsWith(`${root}/`);
}

/**
 * Checks names one entry at a time. Every entry's parent must be a folder listed before it, so nothing can be
 * written through a link or outside its volume.
 */
function entryChecker(roots: Map<string, string>): (header: Header) => { volume: string; relative: string } {
  const folders = new Set<string>(), seen = new Set<string>();
  return header => {
    const path = header.type === '5' ? header.path.replace(/\/$/, '') : header.path;
    const parts = path.split('/');
    const refuse = (why: string) => { throw new Error(`Unsafe archive: ${why} (${JSON.stringify(header.path)})`); };
    if (path.includes('\0') || parts.some(part => part === '' || part === '.' || part === '..' || reserved.has(part))) refuse('a bad file name');
    const [volume, ...rest] = parts as [string, ...string[]];
    const root = roots.get(volume);
    if (root === undefined) refuse(`this server has no volume "${volume}" to restore it to`);
    if (seen.has(path)) refuse('the same name twice');
    if (rest.length ? !folders.has(posix.dirname(path)) : header.type !== '5') refuse('a file outside a folder of the archive');
    seen.add(path);
    if (header.type === '5') folders.add(path);
    else if (header.type === '2') { if (!linkStaysInside(root!, rest.join('/'), header.target)) refuse('a link leading outside its volume'); }
    else if (header.type !== '0') refuse('an unsupported kind of file');
    return { volume, relative: rest.join('/') };
  };
}

// --- Backup ------------------------------------------------------------------------------------------------------

async function isDatabase(path: string): Promise<boolean> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const magic = Buffer.alloc(16);
    const { bytesRead } = await file.read(magic, 0, 16, 0);
    return bytesRead === 16 && magic.toString('latin1') === 'SQLite format 3\0';
  } finally { await file.close(); }
}

function vacuumInto(source: string, output: string, readOnly: boolean): void {
  const db = new DatabaseSync(source, { readOnly, allowExtension: false });
  try {
    db.exec('PRAGMA busy_timeout=30000');
    db.prepare('VACUUM INTO ?').run(output);
  } finally { db.close(); }
}

/** A consistent copy of a database that may be in use, on a volume we may only read. */
async function snapshot(source: string, staging: string): Promise<{ path: string; userVersion: number }> {
  const output = join(staging, `${randomUUID()}.db`);
  for (let attempt = 1; ; attempt++) {
    try { vacuumInto(source, output, true); break; }
    catch (error) {
      await rm(output, { force: true });
      // SQLite cannot open a WAL database that nobody else has open from a read-only mount (READONLY, CANTOPEN):
      // its index files are missing and it may not create them. Then it is safe to copy, as long as nothing
      // writes during the copy, and the copy can be opened here.
      const primary = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
      if (primary !== 8 && primary !== 14) throw error;
      const state = async () => Promise.all(['', '-wal', '-journal'].map(suffix => stat(source + suffix, { bigint: true })
        .then(s => `${s.size}:${s.mtimeNs}:${s.ino}`, e => { if (code(e) === 'ENOENT') return ''; throw e; })));
      const before = await state();
      if (!before[0]) throw Object.assign(new Error('it was removed'), { code: 'ENOENT' });
      const copy = join(staging, `${randomUUID()}.copy`);
      try {
        for (const [index, suffix] of ['', '-wal', '-journal'].entries()) if (before[index]) await copyFile(source + suffix, copy + suffix);
        if ((await state()).join() === before.join()) { vacuumInto(copy, output, false); break; }
      } finally { for (const suffix of ['', '-wal', '-shm', '-journal']) await rm(copy + suffix, { force: true }); }
      if (attempt >= 5) throw new Error('it kept changing while being copied');
    }
  }
  const db = new DatabaseSync(output, { readOnly: true, allowExtension: false });
  try {
    const result = db.prepare('PRAGMA integrity_check(1)').get()!.integrity_check;
    if (result !== 'ok') throw Object.assign(new Error(`integrity check failed: ${result}`), { errcode: 11 });
    return { path: output, userVersion: Number(db.prepare('PRAGMA user_version').get()!.user_version) };
  } finally { db.close(); }
}

async function unfinishedRestore(volumes: Volume[]): Promise<void> {
  for (const volume of volumes) {
    if (await exists(join(volume.path, moving)) || await exists(join(volume.path, previous))) {
      throw new Error(`A restore of ${volume.name} is running or did not finish. Run restore again before the next backup.`);
    }
  }
}

export type ArchiveOptions = { volumes: Volume[]; now?: Date; log?: (message: string) => void; version?: string; seal?: Seal };
export type BackupOptions = ArchiveOptions & { directory: string; keep: number };

async function privateFolder(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  // Leftovers of a backup that was killed.
  for (const name of await readdir(directory)) {
    if (!name.startsWith('.partial-') && !name.startsWith('.staging-')) continue;
    const leftover = join(directory, name);
    if (Date.now() - (await lstat(leftover)).mtimeMs > 86400_000) await rm(leftover, { recursive: true, force: true });
  }
}

/** Writes, checks and keeps one archive. Older ones are removed only after that succeeded. */
export async function createBackup({ directory, keep, now = new Date(), ...options }: BackupOptions): Promise<{ file: string; manifest: Manifest }> {
  const name = `quotient-backup-${now.toISOString().replace(/[-:.]/g, '')}.tar.gz`;
  const file = join(directory, name);
  const manifest = await writeArchive(file, { ...options, now });
  // Never the one just written, even if the clock went backwards.
  for (const old of (await listBackups(directory)).filter(b => b.name !== name).slice(keep - 1)) await rm(join(directory, old.name), { force: true });
  return { file, manifest };
}

/** Writes one archive and puts it in place once it reads back whole. Its folder becomes private. */
export async function writeArchive(file: string, { volumes, now = new Date(), log = console.log, version, seal }: ArchiveOptions): Promise<Manifest> {
  const directory = dirname(file);
  await privateFolder(directory);
  await unfinishedRestore(volumes);
  const partial = join(directory, `.partial-${randomUUID()}`), staging = join(directory, `.staging-${randomUUID()}`);
  const manifest: Manifest = { format: 1, createdAt: now.toISOString(), version: version ?? appVersion(), volumes: [], databases: {}, warnings: [], entries: [] };
  const warn = (message: string) => { manifest.warnings.push(message); log(`Backup warning: ${message}`); };
  const roots = new Map(volumes.map(volume => [volume.name, resolve(volume.path)]));

  async function* content(path: string, shown: string, size: number, hash: ReturnType<typeof createHash>): AsyncGenerator<Buffer> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      let written = 0;
      if (size <= wholeFile) {
        const data = await handle.readFile();
        const part = data.subarray(0, size);
        written = part.length; hash.update(part); yield part;
      } else {
        for (;;) {
          const chunk = Buffer.alloc(Math.min(1024 * 1024, size - written));
          if (!chunk.length) break;
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, written);
          if (!bytesRead) break;
          const part = chunk.subarray(0, bytesRead);
          written += bytesRead; hash.update(part); yield part;
        }
      }
      // The header is already written, so a file that shrank is filled up to the size it announced.
      if (written < size) {
        warn(`${shown} changed while it was read`);
        const rest = Buffer.alloc(size - written); hash.update(rest); yield rest;
      }
    } finally { await handle.close(); }
  }

  async function* walk(volume: Volume, relative: string): AsyncGenerator<Buffer> {
    const full = relative ? join(volume.path, relative) : volume.path, path = relative ? `${volume.name}/${relative}` : volume.name;
    let info;
    try { info = await lstat(full); }
    catch (error) { if (code(error) === 'ENOENT' && relative) return; throw error; }
    const meta = { mode: info.mode & 0o7777, uid: info.uid, gid: info.gid, mtime: info.mtimeMs / 1000 };
    if (info.isDirectory()) {
      manifest.entries.push({ path, type: 'directory', ...meta });
      yield tarHeader(`${path}/`, '5', 0, meta);
      let children: string[];
      try { children = (await readdir(full)).sort(); }
      catch (error) { if (code(error) === 'ENOENT') return; throw error; }
      const names = new Set(children);
      for (const child of children) {
        const inner = relative ? `${relative}/${child}` : child;
        const excluded = volume.exclude?.some(pattern => {
          const parts = pattern.split('/'), found = inner.split('/');
          return parts.length === found.length && parts.every((part, index) => part === '*' || part === found[index]);
        });
        if (excluded || reserved.has(child)) continue;
        if (volume.only && !volume.only.some(wanted => wanted === inner || wanted.startsWith(`${inner}/`) || inner.startsWith(`${wanted}/`))) continue;
        // SQLite's own side files: the snapshot already holds what is in them.
        const database = /^(.*)-(wal|shm|journal)$/.exec(child)?.[1];
        if (database && names.has(database) && await isDatabase(join(full, database)).catch(() => false)) continue;
        yield* walk(volume, inner);
      }
    } else if (info.isSymbolicLink()) {
      const target = await readlink(full);
      // Links out of the volume (fork-state's link to scratch, for one) are made again by whoever needs them.
      if (!linkStaysInside(roots.get(volume.name)!, relative, target)) { warn(`${path} links outside its volume and is left out`); return; }
      manifest.entries.push({ path, type: 'symlink', target, ...meta });
      yield tarHeader(path, '2', 0, meta, target);
    } else if (info.isFile()) {
      let source = full, size = info.size;
      try {
        if (await isDatabase(full)) {
          try {
            const taken = await snapshot(full, staging);
            source = taken.path; size = (await stat(source)).size;
            manifest.databases[path] = taken.userVersion;
          } catch (error) {
            if (code(error) === 'ENOENT') throw error;
            const primary = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
            // SQLITE_CORRUPT and SQLITE_NOTADB: the file itself is bad, not our way of reading it.
            if (volume.critical || (primary !== 11 && primary !== 26)) throw new Error(`Cannot back up the database ${path}: ${(error as Error).message}`);
            warn(`${path} is damaged and is copied as it is`);
          }
        }
        // A folder swapped for a link while we walk must not lead us into other files.
        if (source === full) {
          const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            if (process.platform === 'linux' && readlinkSync(`/proc/self/fd/${handle.fd}`) !== resolve(full)) { warn(`${path} moved while it was read and is left out`); return; }
          } finally { await handle.close(); }
        }
      } catch (error) { if (code(error) === 'ENOENT') return; throw error; }
      const hash = createHash('sha256');
      let started = false;
      try {
        // Opens before the header goes out, so a file that has just gone is simply left out.
        for await (const part of content(source, path, size, hash)) {
          if (!started) { started = true; yield tarHeader(path, '0', size, meta); }
          yield part;
        }
      } catch (error) { if (code(error) === 'ENOENT' && !started) return; throw error; }
      if (!started) yield tarHeader(path, '0', size, meta);
      yield padding(size);
      manifest.entries.push({ path, type: 'file', size, sha256: hash.digest('hex'), ...meta });
      if (source !== full) await rm(source);
    }
    // Sockets and pipes belong to running programs.
  }

  async function* archive(): AsyncGenerator<Buffer> {
    for (const volume of volumes) {
      if (!await exists(volume.path)) throw new Error(`The ${volume.name} volume is not mounted at ${volume.path}`);
      manifest.volumes.push(volume.name);
      yield* walk({ ...volume, path: await realpath(volume.path) }, '');
    }
    const body = Buffer.from(JSON.stringify(manifest));
    yield tarHeader(manifestName, '0', body.length, { mode: 0o600, uid: 0, gid: 0, mtime: now.getTime() / 1000 });
    yield body; yield padding(body.length); yield Buffer.alloc(1024);
  }

  try {
    await mkdir(staging, { mode: 0o700 });
    const output = createWriteStream(partial, { flags: 'wx', mode: 0o600 });
    if (seal) await pipeline(archive, createGzip(), seal.encrypt(), output);
    else await pipeline(archive, createGzip(), output);
    await chmod(partial, 0o600);
    await verifyArchive(partial, roots, undefined, seal?.decrypt);
    await unfinishedRestore(volumes);
    // Windows only flushes a file that is open for writing.
    const handle = await open(partial, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
    await rm(staging, { recursive: true, force: true });
  }
  return manifest;
}

export async function listBackups(directory: string): Promise<{ name: string; size: number }[]> {
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) { if (code(error) === 'ENOENT') return []; throw error; }
  return Promise.all(names.filter(name => archivePattern.test(name)).sort().reverse().map(async name => ({ name, size: (await stat(join(directory, name))).size })));
}

// --- Verify and restore ------------------------------------------------------------------------------------------

/**
 * Reads the whole archive: safe names, and files that match the manifest. With `write`, each entry is also handed
 * over to be restored.
 */
export async function verifyArchive(file: string, roots: Map<string, string>,
  write?: (header: Header, at: { volume: string; relative: string }, data: AsyncIterable<Buffer>) => Promise<void>,
  decrypt?: () => Transform): Promise<Manifest> {
  const source = createReadStream(file), gunzip = createGunzip(), opened = decrypt?.();
  source.on('error', error => gunzip.destroy(error));
  opened?.on('error', error => gunzip.destroy(error));
  const reader = new Reader((opened ? source.pipe(opened) : source).pipe(gunzip));
  const check = entryChecker(roots), found = new Map<string, string>();
  let manifest: Manifest | undefined;
  try {
    for await (const header of tarEntries(reader)) {
      if (manifest) throw new Error('Unsafe archive: files after the manifest');
      if (header.path === manifestName) {
        if (header.size > 512 * 1024 * 1024) throw new Error('The manifest is too large');
        manifest = JSON.parse((await reader.read(header.size)).toString('utf8')) as Manifest;
        continue;
      }
      const at = check(header), hash = createHash('sha256');
      const data = (async function* () { for await (const part of reader.take(header.size)) { hash.update(part); yield part; } })();
      if (write) await write(header, at, data);
      else for await (const _ of data) { /* only hashed */ }
      found.set(header.type === '5' ? header.path.replace(/\/$/, '') : header.path,
        header.type === '0' ? `file ${header.size} ${hash.digest('hex')}` : header.type === '2' ? `symlink ${header.target}` : 'directory');
    }
    await reader.drain();
  } catch (error) {
    if ((code(error) ?? '').startsWith('Z_')) throw new Error(`The archive is damaged: ${(error as Error).message}`);
    throw error;
  } finally { source.destroy(); opened?.destroy(); gunzip.destroy(); }
  if (manifest?.format !== 1 || !Array.isArray(manifest.entries)) throw new Error('The archive has no manifest this version can read');
  if (manifest.entries.length !== found.size || manifest.entries.some(entry => found.get(entry.path)
    !== (entry.type === 'file' ? `file ${entry.size} ${entry.sha256}` : entry.type === 'symlink' ? `symlink ${entry.target}` : 'directory'))) {
    throw new Error('The archive does not match its manifest');
  }
  return manifest;
}

/** Owner and mode as recorded. Set-user-ID is dropped, and set-group-ID only means something on folders here. */
async function own(path: string, header: { uid: number; gid: number; mode: number; mtime: number; type: string }): Promise<void> {
  const info = await lstat(path);
  if (header.type === '2') {
    if (info.uid !== header.uid || info.gid !== header.gid) await lchown(path, header.uid, header.gid);
    await lutimes(path, header.mtime, header.mtime);
    return;
  }
  if (info.uid !== header.uid || info.gid !== header.gid) await chown(path, header.uid, header.gid);
  await chmod(path, header.mode & (header.type === '5' ? 0o3777 : 0o1777));
  await utimes(path, header.mtime, header.mtime);
}

/** Removes a tree, including folders that do not allow removing what is in them. */
async function removeTree(path: string): Promise<void> {
  const info = await lstat(path).catch(error => { if (code(error) === 'ENOENT') return undefined; throw error; });
  if (!info) return;
  if (info.isDirectory()) {
    if ((info.mode & 0o700) !== 0o700) await chmod(path, 0o700);
    for (const child of await readdir(path)) await removeTree(join(path, child));
  }
  await rm(path, { recursive: info.isDirectory(), force: true });
}

async function moveEntry(from: string, to: string): Promise<void> {
  const info = await lstat(from);
  // Moving a folder into another one needs write access to it.
  const locked = info.isDirectory() && !(info.mode & 0o200);
  if (locked) await chmod(from, (info.mode & 0o7777) | 0o200);
  await rename(from, to);
  if (locked) await chmod(to, info.mode & 0o7777);
}

const contents = async (path: string) => (await readdir(path)).filter(name => !reserved.has(name));

/** Puts a volume back as it was before a restore that stopped halfway. */
async function rollBack(root: string): Promise<void> {
  const aside = join(root, previous), partly = join(root, moving);
  if (await exists(aside)) {
    // Everything outside the folder set aside came from the archive.
    for (const name of await contents(root)) await removeTree(join(root, name));
    await rename(aside, partly);
  }
  if (await exists(partly)) {
    for (const name of await readdir(partly)) await moveEntry(join(partly, name), join(root, name));
    await rm(partly, { recursive: true });
  }
  await removeTree(join(root, done));
}

async function runningServices(volumes: Volume[], directory: string): Promise<string[]> {
  const fresh = async (folder: string) => stat(join(folder, heartbeatName)).then(info => Date.now() - info.mtimeMs < 120_000, () => false);
  const running: string[] = [];
  for (const volume of [...volumes, { name: 'backup', path: directory }]) {
    // The server's data folder may be one level down (/data/quotient).
    const folders = [volume.path, ...(await readdir(volume.path, { withFileTypes: true }).catch(() => [])).filter(e => e.isDirectory()).map(e => join(volume.path, e.name))];
    for (const folder of folders) if (await fresh(folder)) { running.push(volume.name); break; }
  }
  return running;
}

export type RestoreOptions = { file: string; directory: string; volumes: Volume[]; confirmed: boolean; log?: (message: string) => void };

export async function restoreBackup({ file, directory, volumes, confirmed, log = console.log }: RestoreOptions): Promise<Manifest> {
  // A bare name is looked up where the backups are.
  const path = basename(file) === file ? join(directory, file) : resolve(file);
  const running = await runningServices(volumes, directory);
  if (running.length) {
    throw new Error(`Quotient still seems to be running (${running.join(', ')}). Stop every service first (docker compose stop). After a crash, wait two minutes.`);
  }
  const roots = new Map(volumes.map(volume => [volume.name, resolve(volume.path)]));
  for (const name of apart) roots.set(name, `/${name}`);
  // The whole archive is checked before anything is touched.
  const manifest = await verifyArchive(path, roots);
  if (!confirmed) {
    throw new Error(`The archive of ${manifest.createdAt} is intact. Restoring replaces everything in ${manifest.volumes.join(', ')}; add --yes to do it.`);
  }
  const restored = manifest.volumes.filter(name => !apart.includes(name)).map(name => {
    const root = roots.get(name);
    if (!root) throw new Error(`The archive holds "${name}", which this server does not mount. For projects, set QUOTIENT_BACKUP_INCLUDE_PROJECTS=true.`);
    return { name, root };
  });
  const folders: { path: string; header: Header }[] = [];
  try {
    for (const { root } of restored) {
      await rollBack(root);
      await mkdir(join(root, moving), { mode: 0o700 });
      for (const name of await contents(root)) await moveEntry(join(root, name), join(root, moving, name));
      await rename(join(root, moving), join(root, previous));
    }
    await verifyArchive(path, roots, async (header, at, data) => {
      if (apart.includes(at.volume)) { for await (const _ of data) { /* stays in the archive */ } return; }
      const target = join(roots.get(at.volume)!, at.relative);
      if (header.type === '5') {
        if (at.relative) await mkdir(target, { mode: 0o700 });
        // Modes come last: a folder may be read-only.
        folders.push({ path: target, header });
      } else if (header.type === '2') {
        await symlink(header.target, target);
        await own(target, header);
      } else {
        await writeFile(target, data, { flag: 'wx', mode: 0o600 });
        await own(target, header);
      }
    });
    for (const folder of folders.reverse()) await own(folder.path, folder.header);
  } catch (error) {
    log('Restore failed; putting the previous state back.');
    for (const { name, root } of restored) await rollBack(root).catch(failure => log(`Could not put ${name} back: ${(failure as Error).message}. It is in ${join(root, previous)}.`));
    throw error;
  }
  // Renamed first, so a removal that is interrupted is never taken for an unfinished restore.
  for (const { root } of restored) await rename(join(root, previous), join(root, done));
  for (const { root } of restored) await removeTree(join(root, done));
  if (manifest.volumes.includes('android-keys')) log('The Android signing key stays in the archive. Unpack it with: tar -xzf <archive> android-keys');
  return manifest;
}

// --- Service -----------------------------------------------------------------------------------------------------

/** Says "still running" to a restore, which shares only the volumes with us. */
export function heartbeat(folder: string, every = 10_000): () => Promise<void> {
  const file = join(folder, heartbeatName);
  let stopped = false, last: Promise<unknown> = Promise.resolve();
  const beat = () => { last = writeFile(file, `${new Date().toISOString()}\n`, { mode: 0o600 }).catch(error => console.error(`Cannot write ${file}: ${error.message}`)); };
  beat();
  const timer = setInterval(beat, every);
  timer.unref();
  return async () => {
    if (stopped) return;
    stopped = true; clearInterval(timer); await last;
    await rm(file, { force: true });
  };
}

export type Settings = { enabled: boolean; directory: string; intervalHours: number; keep: number };
export function backupSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  return {
    enabled: flag(env.QUOTIENT_BACKUP_ENABLED, true),
    // A folder of its own, so a host folder given for backups keeps its permissions.
    directory: env.QUOTIENT_BACKUP_DIR || '/backups/quotient',
    intervalHours: count(env.QUOTIENT_BACKUP_INTERVAL_HOURS, 24, 'QUOTIENT_BACKUP_INTERVAL_HOURS'),
    keep: count(env.QUOTIENT_BACKUP_KEEP, 7, 'QUOTIENT_BACKUP_KEEP'),
  };
}

export type Status = { lastAttempt?: string; lastSuccess?: string; error?: string; size?: number; lastFailure?: { at: string; error: string } };
export const readStatus = async (directory: string): Promise<Status> => {
  try { return JSON.parse(await readFile(join(directory, 'status.json'), 'utf8')) as Status; }
  catch { return {}; }
};

/** One backup, with its result recorded for the healthcheck. */
export async function runBackup(settings: Settings, volumes: Volume[], log: (message: string) => void = console.log, version?: string): Promise<boolean> {
  const status = await readStatus(settings.directory);
  status.lastAttempt = new Date().toISOString();
  let ok = false;
  try {
    const { file, manifest } = await createBackup({ directory: settings.directory, volumes, keep: settings.keep, log, ...(version ? { version } : {}) });
    status.size = (await stat(file)).size;
    log(`Backup written: ${file} (${manifest.entries.length} entries${manifest.warnings.length ? `, ${manifest.warnings.length} warnings` : ''})`);
    status.lastSuccess = status.lastAttempt;
    delete status.error;
    ok = true;
  } catch (error) {
    status.error = (error as Error).message;
    status.lastFailure = { at: status.lastAttempt, error: status.error };
    log(`BACKUP FAILED: ${status.error}. Older backups are kept.`);
  }
  // A full disk must not hide the failure: the healthcheck also notices that no success is recent.
  await writeFile(join(settings.directory, 'status.json'), JSON.stringify(status), { mode: 0o600 }).catch(error => log(`Cannot record the backup status: ${error.message}`));
  return ok;
}

/** Why the backup service is unhealthy, or undefined. */
export async function backupProblem(settings: Settings, now = Date.now()): Promise<string | undefined> {
  if (!settings.enabled) return undefined;
  const status = await readStatus(settings.directory);
  if (status.error) return `The last backup failed: ${status.error}`;
  if (!status.lastSuccess) return 'No backup has succeeded yet';
  if (now - Date.parse(status.lastSuccess) > 2 * settings.intervalHours * 3600_000) return `No backup since ${status.lastSuccess}`;
  return undefined;
}

/** When the next backup is wanted; a failure is tried again within the hour. */
export function backupDue(status: Status, settings: Settings): number {
  const interval = settings.intervalHours * 3600_000;
  const due = status.error ? Date.parse(status.lastAttempt ?? '') + Math.min(interval, 3600_000) : Date.parse(status.lastSuccess ?? '') + interval;
  return Number.isFinite(due) ? due : 0;
}

export type ServiceHooks = {
  /** When a person last asked for a backup now, in milliseconds. */
  requested?: () => Promise<number | undefined>;
  /** Called on every step of the loop. */
  tick?: (running: boolean) => Promise<void>;
  /** Called after every backup. */
  after?: (ok: boolean) => Promise<void>;
};

export async function backupService(settings: Settings, volumes: Volume[], hooks: ServiceHooks = {}): Promise<void> {
  await mkdir(settings.directory, { recursive: true, mode: 0o700 });
  const stop = heartbeat(settings.directory);
  const shutdown = () => { void stop().finally(() => process.exit(0)); };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  // Without automatic backups it stays up, for the ones asked for in the app.
  console.log(settings.enabled ? `Backing up every ${settings.intervalHours} h, keeping ${settings.keep}, in ${settings.directory}` : 'Automatic backups are off (QUOTIENT_BACKUP_ENABLED).');
  // Also held here: a status that cannot be written must not answer one request over and over.
  let answered = 0;
  for (;;) {
    const status = await readStatus(settings.directory);
    const asked = await hooks.requested?.();
    const wanted = asked !== undefined && asked !== answered && !(Date.parse(status.lastAttempt ?? '') >= asked);
    // A restart does not take another backup before one is due.
    const wait = wanted ? 0 : settings.enabled ? backupDue(status, settings) - Date.now() : Infinity;
    await hooks.tick?.(wait <= 0);
    // Short steps, so a changed clock does not put a backup off for days, and a request is seen soon.
    if (wait > 0) { await new Promise(done => setTimeout(done, Math.min(wait, 5000))); continue; }
    if (asked !== undefined) answered = asked;
    const ok = await runBackup(settings, volumes);
    await hooks.after?.(ok);
  }
}

export async function backupCommand(command: 'backup' | 'restore', [action, ...rest]: string[], confirmed: boolean, hooks: ServiceHooks = {}): Promise<void> {
  const settings = backupSettings(), volumes = stateVolumes();
  if (command === 'backup') {
    if (!action) return backupService(settings, volumes, hooks);
    if (action === 'now') {
      const ok = await runBackup(settings, volumes);
      if (!ok) process.exitCode = 1;
      await hooks.after?.(ok);
      return;
    }
    if (action === 'health') {
      const problem = await backupProblem(settings);
      if (problem) throw new Error(problem);
      return;
    }
    throw new Error('Use: backup [now|health]');
  }
  if (!action || rest.length) throw new Error('Use: restore list, or restore <file> --yes');
  if (action === 'list') {
    const backups = await listBackups(settings.directory);
    console.log(backups.length ? backups.map(b => `${b.name}  ${(b.size / 1024 / 1024).toFixed(1)} MB`).join('\n') : `No backups in ${settings.directory}`);
    return;
  }
  // Projects in an archive are restored when the volume is mounted, whatever the setting is now.
  const all = stateVolumes({ QUOTIENT_BACKUP_INCLUDE_PROJECTS: 'true' });
  const mounted = [];
  for (const volume of all) if (await exists(volume.path)) mounted.push(volume);
  const manifest = await restoreBackup({ file: action, directory: settings.directory, volumes: mounted, confirmed });
  console.log(`Restored ${manifest.volumes.join(', ')} from ${manifest.createdAt}. Start Quotient again (docker compose up --detach).`);
}
