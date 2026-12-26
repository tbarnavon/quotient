/**
 * The backup container's side of the encrypted copy, and opening one again (docs/19-backup.md).
 *
 * The container has no network. The core writes what the app chose into the data folder, which is read-only here;
 * the container answers through a small shared volume: an encrypted copy in `outbox` and its status.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createReadStream, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { apart, readStatus, verifyArchive, writeArchive, type ServiceHooks, type Settings, type Status, type Volume } from './backup.js';
import { decryptStream, encryptStream, keyFromCode, keyId } from './backup-crypto.js';

/** What the app chose. Holds the key that encrypts the copies, so it is mode 0600. */
export const offsiteSchema = z.object({
  version: z.literal(1), address: z.string().min(1).max(100), name: z.string().max(100),
  key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
}).strict();
export type Offsite = z.infer<typeof offsiteSchema>;
export const offsiteFile = 'offsite.json', requestFile = 'request.json', statusFile = 'status.json', outboxName = 'outbox';
export const sealedPattern = /^offsite-\d{8}T\d{9}Z-([a-f0-9]{8})\.qtbk$/;
/** What the service tells the core. */
export type Published = Status & { seen: number; running: boolean; copyError?: string };

export async function readJson(path: string): Promise<unknown> {
  let text: string;
  try { text = await readFile(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  return JSON.parse(text);
}
export async function writeJson(path: string, value: unknown): Promise<void> {
  const partial = `${path}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
  try { await writeFile(partial, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); await rename(partial, path); }
  finally { await rm(partial, { force: true }); }
}
export async function readOffsite(control: string): Promise<Offsite | undefined> {
  const value = await readJson(join(control, offsiteFile));
  return value === undefined ? undefined : offsiteSchema.parse(value);
}

/** The newest encrypted copy made with this key. */
export async function newestCopy(share: string, id: string): Promise<string | undefined> {
  const names = await readdir(join(share, outboxName)).catch(error => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
  return names.filter(name => sealedPattern.exec(name)?.[1] === id).sort().at(-1);
}

const androidKey = '.git/quotient-android-key';
/**
 * The projects' Android signing keys, for the encrypted copy of a backup that leaves the projects out.
 * Real folders only: a link in an agent-writable checkout must not lead the backup elsewhere.
 */
export async function androidKeys(projects: string): Promise<Volume | undefined> {
  const real = async (path: string) => lstat(path).then(info => info.isDirectory(), () => false);
  const found: string[] = [];
  const names = await readdir(projects).catch(() => [] as string[]);
  for (const name of ['', ...names]) {
    const parts = [...(name ? [name] : []), '.git', 'quotient-android-key'];
    let path = projects, ok = true;
    for (const part of parts) if (ok) ok = await real(path = join(path, part));
    if (ok) found.push(name ? `${name}/${androidKey}` : androidKey);
  }
  return found.length ? { name: apart[0]!, path: projects, only: found } : undefined;
}

export type CopyOptions = { control: string; share: string; volumes: Volume[]; projects: string; log?: (message: string) => void };

/** Removes copies that nobody wants any more: all of them once the feature is off. */
async function prune(share: string, keep?: string): Promise<void> {
  const outbox = join(share, outboxName);
  for (const name of await readdir(outbox).catch(() => [] as string[])) if (name !== keep && sealedPattern.test(name)) await rm(join(outbox, name), { force: true });
}

/** Makes the encrypted copy, when a computer was chosen. Only the newest is kept here. */
export async function makeCopy({ control, share, volumes, projects, log = console.log }: CopyOptions, now = new Date()): Promise<string | undefined> {
  const offsite = await readOffsite(control);
  if (!offsite) { await prune(share); return undefined; }
  const key = Buffer.from(offsite.key, 'base64');
  const name = `offsite-${now.toISOString().replace(/[-:.]/g, '')}-${keyId(key)}.qtbk`;
  const keys = volumes.some(volume => volume.name === 'projects') ? undefined : await androidKeys(projects);
  await mkdir(join(share, outboxName), { recursive: true, mode: 0o700 });
  await writeArchive(join(share, outboxName, name), { volumes: [...volumes, ...(keys ? [keys] : [])], now, log,
    seal: { encrypt: () => encryptStream(key), decrypt: () => decryptStream(key) } });
  await prune(share, name);
  return name;
}

/** What the service does besides the schedule: answers "back up now", makes the encrypted copy and says how it goes. */
export function serviceHooks(settings: Settings, options: CopyOptions, every = 30_000): ServiceHooks & { close(): void } {
  const log = options.log ?? console.log;
  let running = false, copyError: string | undefined, first = true;
  let writing: Promise<void> = Promise.resolve();
  const publish = () => writing = writing.then(async () => {
    const value: Published = { ...await readStatus(settings.directory), seen: Date.now(), running, ...(copyError ? { copyError } : {}) };
    await mkdir(options.share, { recursive: true, mode: 0o700 });
    await writeJson(join(options.share, statusFile), value);
  }).catch(error => log(`Cannot share the backup status: ${(error as Error).message}`));
  // Also while a long backup runs, so the service is not taken for gone.
  const timer = setInterval(publish, every);
  timer.unref();
  return {
    close: () => clearInterval(timer),
    async requested() {
      const value = z.object({ at: z.number() }).safeParse(await readJson(join(options.control, requestFile)).catch(() => undefined));
      return value.success ? value.data.at : undefined;
    },
    async tick(due) {
      running = due;
      // Turning the feature off removes the copy without waiting for the next backup.
      try { if (!await readOffsite(options.control)) { copyError = undefined; await prune(options.share); } }
      catch (error) { copyError = (error as Error).message; }
      if (due || first) await publish();
      first = false;
    },
    async after(ok) {
      if (ok) {
        try { await makeCopy(options); copyError = undefined; }
        catch (error) { copyError = (error as Error).message; log(`ENCRYPTED COPY FAILED: ${copyError}`); }
      }
      running = false;
      await publish();
    },
  };
}

export function copyOptions(volumes: Volume[], env: NodeJS.ProcessEnv = process.env): CopyOptions {
  return { control: env.QUOTIENT_BACKUP_CONTROL || '/data/quotient/backup', share: env.QUOTIENT_BACKUP_SHARE || '/backup-share', volumes, projects: '/projects' };
}

/** Turns an encrypted copy back into an ordinary archive. Needs nothing but the file and the recovery code. */
export async function decryptBackup(file: string, output: string, code: string): Promise<void> {
  const key = keyFromCode(code);
  const target = resolve(output);
  // Never replaces, and the name is only taken once everything has opened.
  await (await open(target, 'wx', 0o600)).close();
  const partial = `${target}.partial`;
  try {
    await pipeline(createReadStream(file), decryptStream(key), createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
    // Every volume is allowed here: where they go is for the restore to say.
    await verifyArchive(partial, new Map(['data', 'claude-home', 'sessions', 'fork-state', 'github', 'projects', ...apart].map(name => [name, `/${name}`])));
    await rename(partial, target);
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  } finally { await rm(partial, { force: true }); }
}

/** The code from QUOTIENT_RECOVERY_CODE or typed in without being shown. Never an argument, which others can read. */
export async function askRecoveryCode(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env.QUOTIENT_RECOVERY_CODE) return env.QUOTIENT_RECOVERY_CODE;
  const terminal = Boolean(process.stdin.isTTY);
  if (terminal) process.stderr.write('Recovery code: ');
  const lines = createInterface({ input: process.stdin, terminal });
  try { for await (const line of lines) return line; return ''; }
  finally { lines.close(); if (terminal) process.stderr.write('\n'); }
}
