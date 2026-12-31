// The AI CLIs of a local stack. Its published image holds none of them: `install-providers` downloads the locked
// versions once into a volume, and the image's links point into the folder of exactly that lockfile.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lchownSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { capture } from './process.js';

export type ProviderInstall = {
  /** The volume. It is below /usr, which the session launcher lets a CLI read and run. */
  root: string;
  /** The folder with package.json and package-lock.json. */
  source: string;
  npm: string;
  launcher: string;
  /** Who npm runs as. Agents start at 200001, so none of them is ever this one. */
  uid: number;
  gid: number;
};
const defaults: Omit<ProviderInstall, 'root'> = {
  source: '/app/providers', npm: '/usr/local/lib/node_modules/npm/bin/npm-cli.js', launcher: '/usr/local/bin/quotient-session', uid: 200000, gid: 200000,
};
/** Only the local stack's image sets QUOTIENT_PROVIDERS; the server's has its CLIs built in. */
export function providerInstall(root = process.env.QUOTIENT_PROVIDERS): ProviderInstall | undefined {
  return root ? { ...defaults, root } : undefined;
}

/** The commands of /usr/local/bin, below node_modules. */
export function providerCommands(arch: string = process.arch): Record<string, string> {
  const triple = { x64: 'x86_64', arm64: 'aarch64' }[arch];
  if (!triple) throw new Error(`The AI CLIs are not available for ${arch}`);
  return {
    claude: '@anthropic-ai/claude-code/bin/claude.exe',
    codex: '@openai/codex/bin/codex.js',
    'quotient-codex': `@openai/codex/node_modules/@openai/codex-linux-${arch}/vendor/${triple}-unknown-linux-musl/bin/codex`,
    qoder: '@qoder-ai/qodercli/bundle/qoder-npm-dispatcher.cjs',
    qodercli: '@qoder-ai/qodercli/bundle/qodercli.js',
    kimi: '@moonshot-ai/kimi-code/dist/main.mjs',
  };
}
const nativeCommands = ['claude', 'quotient-codex'];

/** One folder per lockfile and architecture, so an image never runs CLIs other than its own. */
export function providerRelease({ root, source }: Pick<ProviderInstall, 'root' | 'source'>): string {
  return join(root, `${createHash('sha256').update(readFileSync(join(source, 'package-lock.json'))).digest('hex').slice(0, 16)}-${process.arch}`);
}

/** At image build: the paths of the server's image, as links that lead nowhere until the CLIs are installed. */
export function linkProviders(install: ProviderInstall, modules = '/usr/local/lib/node_modules', bin = '/usr/local/bin'): void {
  const commands = providerCommands(), installed = join(providerRelease(install), 'node_modules');
  mkdirSync(modules, { recursive: true });
  for (const scope of new Set(Object.values(commands).map(path => path.split('/')[0]!))) symlinkSync(join(installed, scope), join(modules, scope));
  for (const [name, path] of Object.entries(commands)) symlinkSync(join(modules, path), join(bin, name));
}

/** What is missing from an installation, if anything. */
function incomplete(folder: string): string | undefined {
  const commands = providerCommands();
  const files = [...Object.values(commands), join(dirname(commands['quotient-codex']!), 'codex-code-mode-host')].map(path => join(folder, 'node_modules', path));
  const native = [...nativeCommands.map(name => join(folder, 'node_modules', commands[name]!)), files.at(-1)];
  return files.find(path => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    // Without its install script Claude's file is a small placeholder.
    return !stat?.isFile() || (native.includes(path) && (!(stat.mode & 0o111) || stat.size < 100_000));
  });
}

/** Throws where a CLI is about to run on a local stack that has none; does nothing on a server. */
export function requireProviders(install = providerInstall()): void {
  if (!install || existsSync(providerRelease(install))) return;
  throw new Error('The AI CLIs are not installed on this computer yet. Switch the local environment on again in the desktop app\'s settings, or run install-providers in the orchestrator container');
}

/** Root owns every file, nobody else can write one, and no mode gives more rights than that. */
function lock(path: string, root: boolean): void {
  const stat = lstatSync(path);
  if (root) lchownSync(path, 0, 0);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory() && !stat.isFile()) throw new Error(`Unexpected file in the installed CLIs: ${path}`);
  chmodSync(path, stat.isDirectory() || stat.mode & 0o111 ? 0o755 : 0o644);
  if (stat.isDirectory()) for (const name of readdirSync(path)) lock(join(path, name), root);
}

/** What an install script left running could still write to files it has open. */
function killAll(uid: number): void {
  for (let found = true; found;) {
    found = false;
    for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
      let status = '';
      try { status = readFileSync(`/proc/${pid}/status`, 'utf8'); } catch { continue; }
      if (!new RegExp(`^Uid:\\s+${uid}\\s`, 'm').test(status) || /^State:\s+[ZX]/m.test(status)) continue;
      found = true;
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* it ended by itself */ }
    }
  }
}

/** Moved away first: whatever still works in a folder, or looks for it, never finds half of it. */
function discard(root: string, names: string[]): void {
  for (const name of names) {
    const trash = name.startsWith('.trash-') ? name : `.trash-${randomUUID()}`;
    try {
      if (trash !== name) renameSync(join(root, name), join(root, trash));
      rmSync(join(root, trash), { recursive: true, force: true });
    } catch (error) { console.error(`Could not remove ${name} from the CLI volume: ${String(error)}`); }
  }
}

/** Nothing of Quotient's own environment, which holds its tokens. A proxy the user gave Docker still applies. */
function npmEnv(home: string): NodeJS.ProcessEnv {
  const passed = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'].filter(name => process.env[name]);
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, TMPDIR: home, LANG: 'C.UTF-8', NO_COLOR: '1',
    npm_config_cache: join(home, '.npm'), npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false',
    ...Object.fromEntries(passed.map(name => [name, process.env[name]])),
  };
}

async function npmInstall(install: ProviderInstall, folder: string, home: string): Promise<void> {
  // The launcher gives up root and hides everything but the system and these two folders: no /data, /sessions or /github.
  const child = spawn(install.launcher, [String(install.uid), String(install.gid), folder, home, '--', process.execPath, install.npm, 'ci'],
    { cwd: folder, env: npmEnv(home), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data: Buffer) => { output = (output + data.toString()).slice(-4000); });
  const code = await new Promise<number | null>((done, fail) => { child.once('error', fail); child.once('close', done); });
  if (code === 0) return;
  // Its log is deleted along with the rest.
  output = output.replace(/^npm error A complete log of this run.*$/m, '').trim();
  const offline = /\b(EAI_AGAIN|ENOTFOUND|ECONN\w+|E\w*TIMEDOUT|ERR_SOCKET_TIMEOUT|E(NET|HOST)UNREACH|UNABLE_TO_\w+)\b/.test(output);
  throw new Error(`${offline ? 'Could not download the AI CLIs: the npm registry could not be reached. Check the internet connection and try again.' : 'Could not install the AI CLIs.'}\n${output || `npm exited with ${code}`}`);
}

/** Resolves to false when this version was there already; that needs no network. */
export async function installProviders(install: ProviderInstall): Promise<boolean> {
  const { root, source, uid, gid } = install, release = providerRelease(install), privileged = process.getuid?.() === 0;
  mkdirSync(root, { recursive: true });
  if (privileged) { lchownSync(root, 0, 0); chmodSync(root, 0o755); }
  const others = () => readdirSync(root).filter(name => join(root, name) !== release);
  if (existsSync(release)) {
    if (!incomplete(release)) { discard(root, others()); return false; }
    discard(root, [release.slice(root.length + 1)]);
  }
  // What interrupted installs left. The installed older version stays until this one is complete.
  discard(root, others().filter(name => name.startsWith('.')));
  const staging = join(root, `.staging-${randomUUID()}`), folder = join(staging, 'release'), home = join(staging, 'home');
  try {
    mkdirSync(staging);
    for (const path of [folder, home]) mkdirSync(path, { mode: 0o700 });
    for (const name of ['package.json', 'package-lock.json', '.npmrc']) copyFileSync(join(source, name), join(folder, name));
    if (privileged) for (const path of [folder, home, ...readdirSync(folder).map(name => join(folder, name))]) lchownSync(path, uid, gid);
    await npmInstall(install, folder, home);
    if (privileged) killAll(uid);
    lock(folder, privileged);
    const missing = incomplete(folder);
    if (missing) throw new Error(`The installed AI CLIs are incomplete: ${missing.slice(folder.length + 1)} is missing`);
    // The name appears only once every byte is on the disk, also after a power cut.
    await capture('sync', ['-f', folder], 300_000);
    renameSync(folder, release);
  } catch (error) {
    // Another run may have finished in the meantime.
    if (!existsSync(release)) throw error;
  } finally { rmSync(staging, { recursive: true, force: true }); }
  discard(root, others());
  return true;
}
