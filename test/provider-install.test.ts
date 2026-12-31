import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installProviders, linkProviders, providerCommands, providerInstall, providerRelease, requireProviders, type ProviderInstall } from '../src/provider-install.js';
import { providerPackages } from '../src/node-provider-sessions.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(join(repo, path), 'utf8'));
const linux = process.platform === 'linux';

/** A volume, and in place of npm a script that writes what the CLIs would leave. As root the tests give nothing away: they keep their own identity. */
function setup(t: any, npm = '') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quotient-providers-'))); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source'), root = join(dir, 'volume'), log = join(dir, 'log');
  mkdirSync(source); for (const name of ['package.json', 'package-lock.json', '.npmrc']) cpSync(join(repo, 'providers', name), join(source, name));
  const files = [...Object.values(providerCommands()), providerCommands()['quotient-codex']!.replace(/codex$/, 'codex-code-mode-host')];
  writeFileSync(join(dir, 'npm.mjs'), `import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd() }) + '\\n');
for (const file of ${JSON.stringify(files)}) {
  mkdirSync(dirname('node_modules/' + file), { recursive: true });
  writeFileSync('node_modules/' + file, Buffer.alloc(200000)); chmodSync('node_modules/' + file, 0o6777);
}
writeFileSync('node_modules/plain.js', ''); chmodSync('node_modules/plain.js', 0o666);
${npm}`);
  // Like quotient-session: uid gid cwd home -- command...
  writeFileSync(join(dir, 'launcher'), '#!/bin/sh\n[ "$5" = -- ] || exit 9\ncd "$3" && shift 5 && exec "$@"\n'); chmodSync(join(dir, 'launcher'), 0o755);
  const install: ProviderInstall = { root, source, npm: join(dir, 'npm.mjs'), launcher: join(dir, 'launcher'), uid: 200000, gid: 200000 };
  return { dir, install, runs: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [], modules: () => join(providerRelease(install), 'node_modules') };
}

test('the lockfile pins the CLIs this version knows, for both architectures, with hashes from the npm registry', () => {
  const manifest = read('providers/package.json'), lock = read('providers/package-lock.json');
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  for (const { name, version } of Object.values(providerPackages)) assert.equal(manifest.dependencies[name], version);
  for (const [path, entry] of Object.entries<any>(lock.packages)) if (path) {
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//, path); assert.match(entry.integrity, /^sha512-/, path);
    // A session may read only its own CLI's folder, so nothing may be shared at the top.
    if (path.split('node_modules/').length === 2) assert.ok(path.slice('node_modules/'.length) in manifest.dependencies, path);
  }
  for (const arch of ['x64', 'arm64']) {
    assert.ok(lock.packages[`node_modules/@openai/codex/node_modules/@openai/codex-linux-${arch}`], arch);
    assert.ok(Object.keys(lock.packages).some(path => path.includes(`@anthropic-ai/claude-code-linux-${arch}`)), arch);
    assert.match(providerCommands(arch)['quotient-codex']!, arch === 'x64' ? /x86_64-unknown-linux-musl/ : /aarch64-unknown-linux-musl/);
  }
  assert.throws(() => providerCommands('ia32'), /not available/);
});

test('the CLIs are installed once, by npm in a clean environment, and nobody else can change them', { skip: !linux }, async t => {
  const s = setup(t), secrets = { QUOTIENT_TOKEN: 'a', QUOTIENT_SPAWNER_TOKEN: 'b', GH_CONFIG_DIR: '/github', HTTPS_PROXY: 'http://proxy.test:3128' };
  const before = { ...process.env }; Object.assign(process.env, secrets); t.after(() => { process.env = before; });
  assert.throws(() => requireProviders(s.install), /not installed.*install-providers/);
  assert.equal(await installProviders(s.install), true);
  requireProviders(s.install);
  const [run] = s.runs();
  assert.deepEqual(run.args, ['ci']);
  assert.match(run.cwd, /\/\.staging-[^/]+\/release$/);
  assert.equal(run.env.HTTPS_PROXY, secrets.HTTPS_PROXY); assert.equal(run.env.HOME, run.cwd.replace(/release$/, 'home'));
  assert.deepEqual(Object.keys(run.env).filter(name => /QUOTIENT|GH_|TOKEN/.test(name)), []);
  assert.deepEqual(readdirSync(s.install.root).map(name => join(s.install.root, name)), [providerRelease(s.install)]);
  assert.equal(lstatSync(providerRelease(s.install)).mode & 0o7777, 0o755);
  assert.equal(lstatSync(join(s.modules(), 'plain.js')).mode & 0o7777, 0o644);
  for (const path of Object.values(providerCommands())) assert.equal(lstatSync(join(s.modules(), path)).mode & 0o7777, 0o755);
  if (process.getuid!() === 0) assert.equal(lstatSync(join(s.modules(), 'plain.js')).uid, 0);
  // Again, also without npm: nothing is needed from the network.
  assert.equal(await installProviders({ ...s.install, npm: '/missing', launcher: '/missing' }), false);
  assert.equal(s.runs().length, 1);
});

test('an install that fails or is cut short is never used, and the older version stays until the new one is there', { skip: !linux }, async t => {
  const s = setup(t);
  assert.equal(await installProviders(s.install), true);
  const old = providerRelease(s.install);
  writeFileSync(join(s.install.source, 'package-lock.json'), `${readFileSync(join(s.install.source, 'package-lock.json'), 'utf8')}\n`);
  assert.notEqual(providerRelease(s.install), old);
  const failing = async (script: string, message: RegExp) => {
    const npm = join(s.dir, 'failing.mjs'); writeFileSync(npm, script);
    await assert.rejects(installProviders({ ...s.install, npm }), message);
    assert.deepEqual(readdirSync(s.install.root), [old.slice(s.install.root.length + 1)]);
    assert.throws(() => requireProviders(s.install), /not installed/);
  };
  await failing(`console.error('npm error code EAI_AGAIN\\nnpm error A complete log of this run can be found in: /x'); process.exit(1);`, /registry could not be reached. Check the internet connection and try again\.\nnpm error code EAI_AGAIN$/);
  await failing(`console.error('npm error code EINTEGRITY'); process.exit(1);`, /^Error: Could not install the AI CLIs\.\nnpm error code EINTEGRITY/);
  await failing('', /incomplete: node_modules\/@anthropic-ai\/claude-code\/bin\/claude\.exe is missing/);
  // Killed containers leave their folders behind.
  mkdirSync(join(s.install.root, '.staging-killed/release'), { recursive: true }); mkdirSync(join(s.install.root, '.trash-killed'));
  assert.equal(await installProviders(s.install), true);
  assert.deepEqual(readdirSync(s.install.root).map(name => join(s.install.root, name)), [providerRelease(s.install)]);
  // A damaged one is installed again.
  rmSync(join(s.modules(), providerCommands().kimi!));
  assert.equal(await installProviders(s.install), true);
  assert.ok(existsSync(join(s.modules(), providerCommands().kimi!)));
});

test('the links of the image lead to its own version, and the core starts without it', { skip: !linux }, async t => {
  const s = setup(t), modules = join(s.dir, 'lib'), bin = join(s.dir, 'bin'); mkdirSync(bin);
  linkProviders(s.install, modules, bin);
  assert.deepEqual(readdirSync(bin).sort(), ['claude', 'codex', 'kimi', 'qoder', 'qodercli', 'quotient-codex']);
  // The paths src/provider-registry.ts gives the adapters.
  assert.equal(readlinkSync(join(bin, 'kimi')), join(modules, '@moonshot-ai/kimi-code/dist/main.mjs'));
  assert.ok(!existsSync(join(bin, 'claude')));
  await installProviders(s.install);
  for (const [name, path] of Object.entries(providerCommands())) assert.equal(realpathSync(join(bin, name)), join(s.modules(), path));
  assert.equal(providerInstall(''), undefined);
  requireProviders(undefined);
  // On a server the command says why it does nothing.
  const env = { ...process.env }; delete env.QUOTIENT_PROVIDERS;
  await assert.rejects(promisify(execFile)(process.execPath, [join(repo, 'dist/src/cli.js'), 'install-providers'], { env }), /a server has the AI CLIs built in/);
});
