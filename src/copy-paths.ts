import { posix } from 'node:path';

/** One file of a project copy. A symbolic link is a file whose content is its target. */
export type CopyEntry = { path: string; hash: string; size: number; kind: 'file' | 'exec' | 'link' };
/** The state of a project at one moment. `git` is false for a folder without git, where more files are left out. */
export type Manifest = { git: boolean; files: CopyEntry[] };
export class CopyProblem extends Error {}

/** Limits of one copy, in both directions. */
export const copyLimits = { files: 50_000, bytes: 1024 ** 3, fileBytes: 200 * 1024 ** 2, pathBytes: 1024, manifestBytes: 72 * 1024 ** 2 };

const size = (text: string) => Buffer.byteLength(text);
/** Characters that some file systems ignore in names, so `.git` could be written in disguise. */
const ignorable = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const isGit = (name: string): boolean => /^(?:\.git|git~\d+)$/i.test(name.replace(ignorable, '').normalize('NFKC').replace(/[. ]+$/, ''));
const device = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
const badCharacters = /[\x00-\x1f\x7f-\x9f\\:\ufffd]|\p{Surrogate}/u;
/** The form in which two names are the same file on a file system that ignores case. */
export const folded = (path: string): string => path.normalize('NFC').toLowerCase().normalize('NFC');

/** Why this path may not be in a copy or a diff; undefined when it may. */
export function pathProblem(path: string): string | undefined {
  if (!path || badCharacters.test(path)) return 'has a character that is not allowed';
  if (size(path) > copyLimits.pathBytes) return 'is too long';
  for (const name of path.split('/')) {
    if (!name || name === '.' || name === '..') return 'is not a plain relative path';
    if (size(name) > 255) return 'is too long';
    if (isGit(name)) return 'is inside .git';
    if (device.test(name)) return 'is a reserved name on Windows';
  }
  return undefined;
}
/** Why a link at `path` may not point to `target`. Going up is allowed only at the start, so no other link can turn it outside. */
export function linkProblem(path: string, target: string): string | undefined {
  if (!target || size(target) > copyLimits.pathBytes || badCharacters.test(target)) return 'has a target that is not allowed';
  if (target.startsWith('/')) return 'points to an absolute path';
  let down = false;
  for (const name of target.split('/')) {
    if (name === '..') { if (down) return 'has a target that is not plain'; }
    else if (name && name !== '.') { down = true; if (isGit(name)) return 'points into .git'; }
  }
  const inside = posix.join(posix.dirname(path), target);
  return inside === '..' || inside.startsWith('../') ? 'points outside the project' : undefined;
}

const shown = (path: string) => JSON.stringify(path.slice(0, 200));
/** Checks a whole state: every path, no two that are or could be the same file, no file that is also a folder, and the limits. */
export function checkFiles(files: readonly CopyEntry[]): void {
  if (files.length > copyLimits.files) throw new CopyProblem(`The copy has more than ${copyLimits.files} files`);
  const seen = new Set<string>(); let bytes = 0;
  for (const file of files) {
    const problem = pathProblem(file.path);
    if (problem) throw new CopyProblem(`The path ${shown(file.path)} ${problem}`);
    const name = folded(file.path);
    if (seen.has(name)) throw new CopyProblem(`Two files have the name ${shown(file.path)}, or differ only in case`);
    seen.add(name); bytes += file.size;
    if (file.size > copyLimits.fileBytes) throw new CopyProblem(`The file ${shown(file.path)} is larger than ${copyLimits.fileBytes / 1024 ** 2} MiB`);
    if (file.kind === 'link' && file.size > copyLimits.pathBytes) throw new CopyProblem(`The link ${shown(file.path)} has a target that is too long`);
  }
  if (bytes > copyLimits.bytes) throw new CopyProblem(`The copy is larger than ${copyLimits.bytes / 1024 ** 3} GiB`);
  for (const name of seen) for (let end = name.lastIndexOf('/'); end > 0; end = name.lastIndexOf('/', end - 1)) {
    if (seen.has(name.slice(0, end))) throw new CopyProblem(`${shown(name.slice(0, end))} is both a file and a folder`);
  }
}

const kinds = { f: 'file', x: 'exec', l: 'link' } as const, letters = { file: 'f', exec: 'x', link: 'l' } as const;
/** One header line, then one line per file, sorted, so that equal states have equal bytes. */
export function writeManifest(manifest: Manifest): Buffer {
  const files = [...manifest.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return Buffer.from([`quotient-copy 1 ${manifest.git ? 'git' : 'plain'}`, ...files.map(f => `${letters[f.kind]} ${f.hash} ${f.size} ${f.path}`), ''].join('\n'));
}
/** Reads and checks a state, which may come from another computer. */
export function readManifest(data: Buffer): Manifest {
  const lines = data.toString('utf8').split('\n'), head = /^quotient-copy 1 (git|plain)$/.exec(lines.shift() ?? '');
  if (!head || lines.pop() !== '') throw new CopyProblem('The list of files is not readable');
  if (lines.length > copyLimits.files) throw new CopyProblem(`The copy has more than ${copyLimits.files} files`);
  const files = lines.map((line): CopyEntry => {
    const match = /^([fxl]) ([0-9a-f]{64}) (0|[1-9]\d{0,11}) (.+)$/s.exec(line);
    if (!match) throw new CopyProblem('The list of files is not readable');
    return { kind: kinds[match[1] as keyof typeof kinds], hash: match[2]!, size: Number(match[3]), path: match[4]! };
  });
  checkFiles(files);
  const sizes = new Map<string, number>();
  for (const file of files) { if ((sizes.get(file.hash) ?? file.size) !== file.size) throw new CopyProblem('The list of files contradicts itself'); sizes.set(file.hash, file.size); }
  return { git: head[1] === 'git', files };
}
export const sameFile = (a: CopyEntry | undefined, b: CopyEntry | undefined): boolean => a === b || a !== undefined && b !== undefined && a.hash === b.hash && a.kind === b.kind;

const templates = /\.(?:example|sample|template|dist|defaults?)$/i;
const dependencyFolders = new Set(['node_modules', 'bower_components', 'jspm_packages', '.venv', 'venv', '__pycache__', '.tox', '.gradle', '.m2', '.cargo']);
/** Folders that hold installed packages and never belong to a copy of a folder without git. */
export const isDependencyFolder = (path: string): boolean => path.split('/').some(name => dependencyFolders.has(name)) || /(?:^|\/)vendor\/bundle(?:\/|$)/.test(path);
/** Files that are left out in a folder without git, whatever its .gitignore files say. */
export const leftOutWithoutGit = (path: string): boolean => {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return (name === '.env' || name.startsWith('.env.') && !templates.test(name)) || isDependencyFolder(path);
};
