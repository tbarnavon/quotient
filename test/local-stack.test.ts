import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { loadConfig, workspaceGid } from '../src/config.js';
import { localCredential, ownerScopes } from '../src/t3.js';
import { ignoreUnsupported } from '../src/attached-files.js';

const source = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
function temporary(t: any): string { const dir = mkdtempSync(join(tmpdir(), 'quotient-local-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }
const result = (stdout: string, exitCode = 0, stderr = '') => ({ stdout, stderr, exitCode });

test('local-credential asks the running fork for an owner pairing token and returns only that', async () => {
  const calls: string[][] = [];
  const credential = await localCredential('/fork-state', async (home, args) => {
    assert.equal(home, '/fork-state'); calls.push(args);
    return calls.length === 1 ? result('', 1, 'No running Quotient server found.') : result('Pairing with x.\n\nPairing URL: http://a/pair#token=ABC123\nToken: ABC123\nExpires: soon\n');
  }, 3, 1);
  assert.equal(credential, 'ABC123');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]!.slice(0, 3), ['pair', '--base-dir', '/fork-state']);
  assert.deepEqual(calls[0]!.filter((_, i) => calls[0]![i - 1] === '--scope'), ownerScopes);
  await assert.rejects(localCredential('/fork-state', async () => result('Token: SECRET\n', 1, 'boom'), 3, 1),
    (error: Error) => /boom/.test(error.message) && !/SECRET/.test(error.message));
  await assert.rejects(localCredential('/fork-state', async () => result('unexpected SECRET'), 3, 1), (error: Error) => !/SECRET/.test(error.message));
});

test('the owner scopes are the fork’s administrative scopes', () => {
  const contracts = readFileSync(source('t3/packages/contracts/src/auth.ts'), 'utf8');
  const value = (name: string) => new RegExp(`const ${name} = "([^"]+)"`).exec(contracts)![1]!;
  const list = (name: string) => new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(contracts)![1]!.split(',').map(entry => entry.trim()).filter(Boolean);
  const expand = (entry: string): string[] => entry.startsWith('...') ? list(entry.slice(3)).flatMap(expand) : [value(entry)];
  assert.deepEqual(ownerScopes, list('AuthAdministrativeClientScopes').flatMap(expand));
});

test('the agents’ group follows the user’s own, never a system group', t => {
  assert.equal(workspaceGid(undefined, 1000), 1000);
  assert.equal(workspaceGid('', 1000), 1000);
  assert.equal(workspaceGid('1001', 1000), 1001);
  for (const bad of ['0', '42', '265536', 'staff', '1.5']) assert.equal(workspaceGid(bad, 1000), 1000, bad);
  const path = join(temporary(t), 'quotient.yaml');
  writeFileSync(path, 'workspace_roots: [/projects]\n');
  const before = process.env.QUOTIENT_WORKSPACE_GID;
  t.after(() => { if (before === undefined) delete process.env.QUOTIENT_WORKSPACE_GID; else process.env.QUOTIENT_WORKSPACE_GID = before; });
  process.env.QUOTIENT_WORKSPACE_GID = '1234';
  assert.equal(loadConfig(path).spawner.gid, 1234);
});

test('refused ownership changes are ignored only on a shared host folder', () => {
  const error = Object.assign(new Error('no'), { code: 'EPERM' });
  assert.doesNotThrow(() => ignoreUnsupported(true)(error));
  assert.throws(() => ignoreUnsupported(false)(error));
  assert.throws(() => ignoreUnsupported(true)(Object.assign(new Error('gone'), { code: 'ENOENT' })));
});

test('the local stack publishes one loopback port and never creates the projects folder', () => {
  const stack = parse(readFileSync(source('compose.local.yaml'), 'utf8'), { merge: true });
  assert.deepEqual(Object.keys(stack.services).sort(), ['client', 'gateway', 'orchestrator', 'sandbox-image', 'spawner']);
  for (const [name, service] of Object.entries<any>(stack.services)) {
    if (name === 'client') assert.match(service.ports.join(), /^127\.0\.0\.1:\$\{QUOTIENT_LOCAL_PORT:\?[^}]+\}:4319$/);
    else assert.equal(service.ports, undefined, name);
    for (const volume of service.volumes ?? []) if (volume.type === 'bind') assert.deepEqual([volume.target, volume.bind.create_host_path], ['/projects', false]);
  }
  assert.ok(stack.services.client.healthcheck);
  // Neither is started by `up`: one is only downloaded, the spawner starts the other when a sandbox needs it.
  assert.deepEqual([stack.services['sandbox-image'].profiles, stack.services.gateway.profiles], [['images'], ['downloads']]);
  for (const [name, service] of Object.entries<any>(stack.services)) assert.ok(service.image && !service.build, name);
});

test('local-stack.mjs writes the compose file with LF endings and the pinned images, and nothing else', t => {
  const dir = temporary(t), repo = join(dir, 'repo'), out = join(dir, 'out dir');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  copyFileSync(source('scripts/local-stack.mjs'), join(repo, 'scripts/local-stack.mjs'));
  // What a checkout with core.autocrlf leaves behind.
  writeFileSync(join(repo, 'compose.local.yaml'), 'services: {}\r\n');
  const images = Object.fromEntries(['orchestrator', 'client', 'spawner', 'gateway', 'sandbox'].map((name, i) =>
    [name, `ghcr.io/owner/quotient-${name}${i ? ':1.0.0' : ''}@sha256:${String(i).repeat(64)}`]));
  const script = (value?: string) => {
    const env = { ...process.env };
    if (value === undefined) delete env.QUOTIENT_LOCAL_IMAGES; else env.QUOTIENT_LOCAL_IMAGES = value;
    return spawnSync(process.execPath, [join(repo, 'scripts/local-stack.mjs'), out], { encoding: 'utf8', env });
  };
  const { sandbox, ...four } = images;
  for (const bad of ['{', 'null', JSON.stringify(four), JSON.stringify({ ...images, extra: sandbox }),
    JSON.stringify({ ...images, sandbox: 'ghcr.io/owner/quotient-sandbox:1.0.0' }),
    JSON.stringify({ ...images, sandbox: sandbox!.slice(0, -1) }), JSON.stringify({ ...images, sandbox: 1 })]) {
    const refused = script(bad);
    assert.equal(refused.status, 1, bad); assert.match(refused.stderr, /QUOTIENT_LOCAL_IMAGES/);
    assert.equal(existsSync(out), false);
  }
  const packed = script(JSON.stringify(images));
  assert.equal(packed.status, 0, packed.stderr);
  assert.deepEqual(readdirSync(out).sort(), ['compose.local.yaml', 'images.json']);
  assert.equal(readFileSync(join(out, 'compose.local.yaml'), 'utf8'), 'services: {}\n');
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'images.json'), 'utf8')), images);
  // A developer build has no images, and nothing of an earlier run stays.
  assert.equal(script().status, 0);
  assert.deepEqual(readdirSync(out), ['compose.local.yaml']);
});
