import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, chown, copyFile, lchown, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute } from 'node:path';
import type { BlobStore } from './blob-store.js';
import { CopyProblem, checkFiles, copyLimits, folded, isDependencyFolder, leftOutWithoutGit, linkProblem, pathProblem, type CopyEntry, type Manifest } from './copy-paths.js';
import { ignoreUnsupported } from './attached-files.js';

/** Runs `work` for every item, a few at a time. */
export async function eachOf<T>(items: readonly T[], work: (item: T, index: number) => Promise<void>, width = 8): Promise<void> {
  let next = 0, failed = false;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length && !failed) { const index = next++; try { await work(items[index]!, index); } catch (error) { failed = true; throw error; } }
  }));
}

/** Nothing of the machine's or a repository's settings may reach these git calls: they only see the files they are given. */
const gitEnv = (directory: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, LC_ALL: 'C', HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent', GIT_DIR: directory, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', ...extra,
});
const ownConfig = (bare: boolean, sha256: boolean) => `[core]\n\trepositoryformatversion = ${sha256 ? 1 : 0}\n\tbare = ${bare}\n\tfsmonitor = false\n\tuntrackedCache = false\n\thooksPath = /dev/null\n\tattributesFile = /dev/null\n\texcludesFile = /dev/null\n\tquotePath = false\n\tbigFileThreshold = 16m\n\tprecomposeUnicode = false\n[gc]\n\tauto = 0\n[diff]\n\trenameLimit = 2000\n${sha256 ? '[extensions]\n\tobjectFormat = sha256\n' : ''}`;
/** A git folder of our own with a fixed configuration, in the core's private storage. */
export async function ownGit(store: BlobStore, { bare = false, sha256 = false } = {}): Promise<string> {
  const folder = await store.temporary();
  await mkdir(join(folder, 'objects'), { recursive: true, mode: 0o700 }); await mkdir(join(folder, 'refs')); await mkdir(join(folder, 'info'));
  await writeFile(join(folder, 'HEAD'), 'ref: refs/heads/none\n'); await writeFile(join(folder, 'config'), ownConfig(bare, sha256));
  return folder;
}
export type GitRun = { directory: string; cwd?: string; workTree?: string; input?: string | Buffer; maxBytes?: number; allowed?: (code: number) => boolean; onData?: (piece: Buffer) => Promise<boolean | void> };
/** Output and exit code. With `onData` the output goes there instead; `false` from it ends the command early. */
export async function runGit(args: string[], { directory, cwd, workTree, input, maxBytes = 72 * 1024 ** 2, allowed = code => code === 0, onData }: GitRun): Promise<{ output: Buffer; code: number }> {
  const child = spawn('git', args, { cwd: cwd ?? directory, env: gitEnv(directory, workTree ? { GIT_WORK_TREE: workTree } : {}), stdio: ['pipe', 'pipe', 'ignore'], timeout: 180_000, killSignal: 'SIGKILL' });
  const ended = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  ended.catch(() => {});
  child.stdin.on('error', () => {}); child.stdin.end(input);
  const pieces: Buffer[] = []; let size = 0, enough = false, complete = false;
  try {
    for await (const piece of child.stdout as AsyncIterable<Buffer>) {
      if (onData) { if (await onData(piece) === false) { enough = true; break; } continue; }
      size += piece.byteLength; if (size > maxBytes) throw new CopyProblem('The project has too many files for a copy');
      pieces.push(piece);
    }
    complete = !enough;
    // After its last output git still needs a moment to end by itself.
  } finally { if (!complete) child.kill('SIGKILL'); }
  const code = await ended;
  // Its own message could quote file names or contents, so it is not repeated.
  if (!enough && (code === null || !allowed(code))) throw new Error(`git ${args[0]} failed (${code ?? 'stopped'})`);
  return { output: Buffer.concat(pieces), code: code ?? 0 };
}
const records = (output: Buffer): string[] => output.toString('utf8').split('\0').filter(Boolean);

const readOnly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** Opens a file that really is at this path: no folder on the way may be a link an agent planted. */
export async function openInside(path: string, flags = 0): Promise<FileHandle> {
  const file = await open(path, readOnly | flags);
  if (await realpath(`/proc/self/fd/${file.fd}`).catch(() => '') === path) return file;
  await file.close(); throw Object.assign(new Error('The path changed or leads through a link'), { code: 'EAGAIN' });
}
async function smallFile(path: string, maxBytes: number): Promise<Buffer | undefined> {
  const file = await openInside(path).catch(() => undefined);
  if (!file) return undefined;
  try { const info = await file.stat(); return info.isFile() && info.size <= maxBytes ? await file.readFile() : undefined; } finally { await file.close(); }
}
export const within = (root: string, path: string) => { const inside = relative(root, path); return inside === '' || inside !== '..' && !inside.startsWith('../') && !isAbsolute(inside); };

export type LeftOut = { count: number; examples: string[] };
export type Snapshot = { manifest: Manifest; files: number; bytes: number; leftOut: LeftOut };
type Listing = { git: boolean; paths: string[] };

/** Takes and restores states of a project. Reads the project without running anything of it. */
export class ProjectFiles {
  /** `roots`: a linked worktree may keep its git data elsewhere, but only inside these folders. */
  constructor(private store: BlobStore, private roots: () => readonly string[], private gid: number) {}

  /** Where the git data of this folder is, for its index and its own list of ignored files. */
  private async gitFolder(root: string): Promise<{ git: boolean; data?: string; shared?: string }> {
    const path = join(root, '.git'), info = await lstat(path).catch(() => undefined);
    if (!info) return { git: false };
    if (info.isDirectory()) return { git: true, data: path, shared: path };
    const target = info.isFile() ? /^gitdir: ([^\n\0]+)\n?$/.exec((await smallFile(path, 8192))?.toString('utf8') ?? '')?.[1] : undefined;
    const data = target && await realpath(isAbsolute(target) ? target : join(root, target)).catch(() => undefined);
    const roots = await Promise.all(this.roots().map(folder => realpath(folder).catch(() => undefined)));
    if (!data || !roots.some(folder => folder && within(folder, data))) return { git: true };
    const common = (await smallFile(join(data, 'commondir'), 8192))?.toString('utf8').trim();
    const shared = common ? await realpath(join(data, common)).catch(() => undefined) : data;
    return { git: true, data, ...(shared && roots.some(folder => folder && within(folder, shared)) ? { shared } : {}) };
  }
  /** Our own git folder that knows which files the project tracks and ignores. A copy (`known`) has no git data of its own to trust. */
  private async mirror(root: string, known?: Manifest): Promise<{ directory: string; git: boolean }> {
    const { git, data, shared } = await this.gitFolder(root);
    const config = shared ? (await smallFile(join(shared, 'config'), 1024 ** 2))?.toString('utf8') ?? '' : '';
    const directory = await ownGit(this.store, { sha256: /^\s*objectformat\s*=\s*"?sha256/im.test(config) });
    try {
      const excluded = known?.git ? undefined : git && !known ? shared && await smallFile(join(shared, 'info/exclude'), 1024 ** 2) : Buffer.from('node_modules/\nbower_components/\njspm_packages/\n.venv/\nvenv/\n__pycache__/\n');
      if (excluded) await writeFile(join(directory, 'info/exclude'), excluded);
      if (data && !known) for (const name of ['index', ...(await readdir(data).catch(() => [])).filter(name => /^sharedindex\.[0-9a-f]{40,64}$/.test(name)).slice(0, 4)]) {
        const index = await smallFile(join(data, name), 200 * 1024 ** 2);
        if (index) await writeFile(join(directory, name), index);
      }
      return { directory, git };
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  }
  /** The files that are tracked or not ignored, with those of repositories inside this one. */
  private async list(root: string, known?: Manifest, prefix = '', depth = 0): Promise<Listing> {
    const here = join(root, prefix), { directory, git } = await this.mirror(here, known);
    try {
      const run = (args: string[]) => runGit(['ls-files', '-z', ...args], { directory, cwd: here, workTree: here });
      // An index git cannot read without the project's objects: the files that are not ignored still count.
      const tracked = git && !known ? await run(['--stage']).then(r => records(r.output), async () => { await rm(join(directory, 'index'), { force: true }); return []; }) : [];
      const paths = new Set<string>(), nested = new Set<string>();
      for (const line of tracked) { const path = line.slice(line.indexOf('\t') + 1); (line.startsWith('160000') ? nested : paths).add(path); }
      for (const path of records((await run(['--others', '--exclude-standard'])).output)) path.endsWith('/') ? nested.add(path.slice(0, -1)) : paths.add(path);
      const found = [...paths].map(path => prefix + path);
      if (depth < 8) for (const path of nested) {
        const inner = `${prefix}${path}/`;
        if (!await realpath(join(root, inner)).then(real => real === join(root, prefix, path), () => false)) continue;
        for (const file of (await this.list(root, undefined, inner, depth + 1)).paths) found.push(file);
        if (found.length > 4 * copyLimits.files) throw new CopyProblem('The project has too many files for a copy');
      }
      return { git, paths: found };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  /** One file as it is now, kept in the store; a text says why it cannot be in a copy; undefined: there is no file. */
  async entry(root: string, path: string): Promise<CopyEntry | string | undefined> {
    const full = join(root, path);
    for (let attempt = 1; ; attempt++) {
      const info = await lstat(full).catch((error: NodeJS.ErrnoException) => { if (['ENOENT', 'ENOTDIR'].includes(error.code ?? '')) return undefined; throw error; });
      if (!info || info.isDirectory()) return undefined;
      if (!info.isSymbolicLink() && !info.isFile()) return 'is not a normal file';
      try {
        if (info.isSymbolicLink()) {
          if (await realpath(dirname(full)) !== dirname(full)) return 'is behind a link';
          const target = await readlink(full), problem = linkProblem(path, target);
          return problem ?? { path, kind: 'link', ...await this.store.put(Buffer.from(target)) };
        }
        const file = await openInside(full);
        try {
          const now = await file.stat();
          if (!now.isFile()) return 'is not a normal file';
          if (now.size > copyLimits.fileBytes) throw new CopyProblem(`${JSON.stringify(path)} is larger than ${copyLimits.fileBytes / 1024 ** 2} MiB. Have git ignore it, or leave it out of the project`);
          return { path, kind: now.mode & 0o100 ? 'exec' : 'file', ...await this.store.putFile(file, now.size, copyLimits.fileBytes) };
        } finally { await file.close(); }
      } catch (error) {
        // An editor that saves by replacing the file, just now. A folder that is a link stays one.
        if (!['EAGAIN', 'ENOENT', 'ELOOP', 'EINVAL', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        if (attempt >= 4) return await realpath(dirname(full)).catch(() => '') === dirname(full) ? Promise.reject(new CopyProblem(`${JSON.stringify(path)} keeps changing`)) : 'is behind a link';
        await new Promise(resolve => setTimeout(resolve, 20 * attempt));
      }
    }
  }
  /** The project as it is now. With `known`, the state of a copy that started from it: a file it had counts even when it is ignored now. */
  async snapshot(root: string, known?: Manifest): Promise<Snapshot> {
    if (await realpath(root) !== root) throw new CopyProblem('The folder has moved');
    const listing = await this.list(root, known), git = known ? known.git : listing.git, leftOut: LeftOut = { count: 0, examples: [] };
    const skip = (path: string, problem: string) => { leftOut.count++; if (leftOut.examples.length < 5) leftOut.examples.push(`${JSON.stringify(path.slice(0, 200))} ${problem}`); };
    const had = new Set(known?.files.map(file => file.path)), paths: string[] = [], names = new Map<string, string>();
    for (const path of new Set([...had, ...listing.paths.sort()])) {
      if (/^\.quotient-(?:apply|mount)-/.test(path) || !had.has(path) && !git && leftOutWithoutGit(path)) continue;
      const problem = pathProblem(path);
      if (problem) skip(path, problem); else paths.push(path);
    }
    if (paths.length > 2 * copyLimits.files) throw new CopyProblem(`The project has more than ${copyLimits.files} files. Have git ignore what does not belong in a copy`);
    const found: (CopyEntry | undefined)[] = new Array(paths.length); let bytes = 0;
    await eachOf(paths, async (path, index) => {
      const entry = await this.entry(root, path);
      if (typeof entry === 'string') skip(path, entry);
      else if (entry) { bytes += entry.size; if (bytes > copyLimits.bytes) throw new CopyProblem(`The project is larger than ${copyLimits.bytes / 1024 ** 3} GiB. Have git ignore what does not belong in a copy`); found[index] = entry; }
    });
    const files = found.filter((entry): entry is CopyEntry => {
      if (!entry) return false;
      const other = names.get(folded(entry.path)); if (other !== undefined) { skip(entry.path, 'differs only in case from another file'); return false; }
      names.set(folded(entry.path), entry.path); return true;
    });
    if (files.length > copyLimits.files) throw new CopyProblem(`The project has more than ${copyLimits.files} files. Have git ignore what does not belong in a copy`);
    checkFiles(files);
    return { manifest: { git, files }, files: files.length, bytes, leftOut };
  }
  /** Writes a state into a new, empty folder that nobody else uses yet. */
  async restore(files: readonly CopyEntry[], folder: string, uid = 0): Promise<void> {
    const root = process.getuid?.() === 0, folders = new Set<string>();
    for (const file of files) for (let name = dirname(file.path); name !== '.' && !folders.has(name); name = dirname(name)) folders.add(name);
    for (const name of [...folders].sort((a, b) => a.length - b.length)) {
      const path = join(folder, name); await mkdir(path);
      if (root) await chown(path, uid, this.gid);
      await chmod(path, 0o2775);
    }
    await eachOf(files.filter(file => file.kind !== 'link'), async file => {
      const path = join(folder, file.path);
      await copyFile(this.store.path(file.hash), path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      if (root) await chown(path, uid, this.gid);
      await chmod(path, file.kind === 'exec' ? 0o775 : 0o664);
    }, 16);
    for (const file of files) if (file.kind === 'link') {
      const target = (await this.store.read(file.hash, copyLimits.pathBytes)).toString('utf8'), problem = linkProblem(file.path, target);
      if (problem) throw new CopyProblem(`The link ${JSON.stringify(file.path)} ${problem}`);
      await symlink(target, join(folder, file.path));
      if (root) await lchown(join(folder, file.path), uid, this.gid);
    }
  }
  /** A new folder for one task, with the files of this state. */
  async newFolder(parent: string, files: readonly CopyEntry[], owner: (folder: string) => number): Promise<string> {
    const folder = await mkdtemp(join(parent, 'copy-'));
    try {
      const uid = owner(folder); await chmod(folder, 0o770); if (process.getuid?.() === 0) await chown(folder, uid, this.gid);
      await this.restore(files, folder, uid); return folder;
    } catch (error) { await rm(folder, { recursive: true, force: true }); throw error; }
  }
  /** Which of these paths the project ignores, so that they were never sent and may not come back. */
  async ignored(root: string, paths: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>(), repositories = new Map<string, string | undefined>([['', '']]);
    /** The innermost repository a folder belongs to; undefined when a link is on the way. */
    const repository = async (folder: string): Promise<string | undefined> => {
      if (repositories.has(folder)) return repositories.get(folder);
      const parent = dirname(folder), above = await repository(parent === '.' ? '' : parent);
      const info = above === undefined ? undefined : await lstat(join(root, folder)).catch(() => undefined);
      const own = info?.isDirectory() && await lstat(join(root, folder, '.git')).then(() => true, () => false);
      const result = above === undefined || info?.isSymbolicLink() ? undefined : own ? folder : above;
      repositories.set(folder, result); return result;
    };
    const checks = new Map<string, Map<string, string[]>>();
    const check = (inside: string, path: string, all: string[]) => { const list = checks.get(inside) ?? new Map<string, string[]>(); checks.set(inside, list); list.set(path, [...list.get(path) ?? [], ...all]); };
    for (const path of paths) { const parent = dirname(path), inside = await repository(parent === '.' ? '' : parent); if (inside !== undefined) check(inside, path, [path]); }
    for (let inside: string | undefined; (inside = [...checks.keys()].sort((a, b) => b.length - a.length)[0]) !== undefined;) {
      const list = checks.get(inside)!, here = join(root, inside), { directory, git } = await this.mirror(here); checks.delete(inside);
      try {
        const names = [...list.keys()], { output } = await runGit(['check-ignore', '-z', '--stdin'], { directory, cwd: here, workTree: here, input: names.map(name => `${inside ? relative(inside, name) : name}\0`).join(''), allowed: code => code === 0 || code === 1 });
        for (const name of records(output)) for (const path of list.get(inside ? join(inside, name) : name) ?? []) found.add(path);
        if (!git) for (const name of names) if (leftOutWithoutGit(inside ? relative(inside, name) : name)) for (const path of list.get(name)!) found.add(path);
        if (inside) { const parent = dirname(inside), outer = await repository(parent === '.' ? '' : parent); if (outer !== undefined) check(outer, inside, [...list.values()].flat()); }
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
    return found;
  }
  /** Ignored folders with installed packages that could be shown to a local copy, read-only. */
  async packageFolders(root: string): Promise<string[]> {
    const { directory } = await this.mirror(root);
    try {
      const { output } = await runGit(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { directory, cwd: root, workTree: root });
      const found: string[] = [];
      for (const path of records(output).map(name => name.replace(/\/$/, ''))) {
        if (!/(?:^|\/)node_modules$/.test(path) || isDependencyFolder(dirname(path)) || pathProblem(path) || found.length >= 20) continue;
        if (await realpath(join(root, path)).catch(() => '') === join(root, path) && (await lstat(join(root, path))).isDirectory()) found.push(path);
      }
      return found;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  get lenient(): boolean { return Boolean(process.env.QUOTIENT_BIND_WORKSPACE); }
  /** Gives a file agents use the owner and mode it should have. */
  async share(file: FileHandle, owner: { uid: number; gid: number } | undefined, mode: number): Promise<void> {
    if (process.getuid?.() === 0) await file.chown(owner?.uid ?? 0, owner?.gid ?? this.gid).catch(ignoreUnsupported(this.lenient));
    await file.chmod(mode).catch(ignoreUnsupported(this.lenient));
  }
}
