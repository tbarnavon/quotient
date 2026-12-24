#!/usr/bin/env node
// Copies what `docker compose -f compose.local.yaml build` needs into a folder, for the desktop installer:
//   node scripts/local-stack.mjs <output-dir>
// Only git-tracked files, with the line endings git stores, so a Windows checkout gives the same result as any other.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Written into the output, so a later run may safely replace it. */
const marker = '.quotient-local-stack';

const files = new Set(['.dockerignore', 'compose.local.yaml', 'Dockerfile', 'Dockerfile.sandbox', 'LICENSE', 'package.json', 'package-lock.json', 'quotient.example.yaml', 'tsconfig.json',
  't3/.pnpmfile.cjs', 't3/LICENSE', 't3/package.json', 't3/pnpm-lock.yaml', 't3/pnpm-workspace.yaml', 't3/third-party-licenses.config.json', 't3/tsconfig.base.json', 't3/tsconfig.effect.json', 't3/vite.config.ts']);
// The server and web app with their packages are built; `pnpm install --frozen-lockfile` needs only the manifest of the other workspaces.
const folders = ['src/', 'native/', 'knowledge/', 'scripts/', 't3/apps/server/', 't3/apps/web/', 't3/packages/', 't3/scripts/', 't3/patches/', 't3/assets/', 't3/oxlint-plugin-t3code/', 't3/third-party-licenses/'];
const manifests = /^t3\/(?:apps\/[^/]+|evals|scripts|packages\/[^/]+)\/package\.json$|^t3\/apps\/mobile\/(?:deps|modules\/[^/]+)\/(?:[^/]+\.tgz|package\.json)$/;
const unused = /\.(?:test|spec|browser)\.[cm]?[jt]sx?$|(?:^|\/)(?:__screenshots__|__snapshots__|__fixtures__|fixtures)\/|(?:^|\/)\.env(?:\.|$)/;

function wanted(path) {
  if (files.has(path) || manifests.test(path)) return true;
  // The evaluation fixtures are part of the core's build.
  if (path.startsWith('src/')) return true;
  return folders.some(folder => path.startsWith(folder)) && !unused.test(path);
}
/** The licence step of the web and server builds reads notice files anywhere in t3/, as its configuration lists them. */
function notices() {
  const found = new Set();
  const walk = value => {
    if (typeof value === 'string') found.add(`t3/${value}`);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(JSON.parse(readFileSync(join(root, 't3/third-party-licenses.config.json'), 'utf8')));
  return found;
}
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean);

function main(output) {
  const target = resolve(output);
  if (existsSync(target) && readdirSync(target).length) {
    if (!existsSync(join(target, marker))) throw new Error(`${target} is not empty and was not made by this script`);
    rmSync(target, { recursive: true, force: true });
  }
  const modes = new Map(git('ls-files', '-z', '--stage').map(entry => [entry.slice(entry.indexOf('\t') + 1), entry.slice(0, 6)]));
  // "i/lf w/crlf attr/...\tpath": checked out with Windows line endings although git stores LF.
  const converted = new Set(git('ls-files', '-z', '--eol').filter(entry => /^i\/lf\s+w\/crlf/.test(entry)).map(entry => entry.slice(entry.indexOf('\t') + 1)));
  const missing = [...files].filter(path => !modes.has(path));
  if (missing.length) throw new Error(`Not tracked by git: ${missing.join(', ')}`);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, marker), '');
  const licences = notices();
  for (const path of [...modes.keys()].filter(path => wanted(path) || licences.has(path)).sort()) {
    const mode = modes.get(path);
    if (mode !== '100644' && mode !== '100755') throw new Error(`Cannot copy ${path}: links and submodules are not supported`);
    if (!lstatSync(join(root, path)).isFile()) throw new Error(`Cannot copy ${path}: not a file`);
    let data = readFileSync(join(root, path));
    if (converted.has(path)) data = Buffer.from(data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
    const to = join(target, path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, data);
    chmodSync(to, mode === '100755' ? 0o755 : 0o644);
  }
}

if (process.argv.length !== 3) { console.error('Usage: node scripts/local-stack.mjs <output-dir>'); process.exitCode = 2; }
else try { main(process.argv[2]); } catch (error) { console.error(error.message); process.exitCode = 1; }
