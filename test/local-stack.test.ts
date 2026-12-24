import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  // `up --wait` accepts the one-shot service's exit only because another service waits for it to complete.
  assert.equal(stack.services.spawner.depends_on['sandbox-image'].condition, 'service_completed_successfully');
});

const git = spawnSync('git', ['--version']).status === 0;
test('local-stack.mjs copies the tracked build sources with LF endings, and nothing else', { skip: git ? false : 'needs git' }, t => {
  const dir = temporary(t), repo = join(dir, 'repo'), out = join(dir, 'out dir');
  const write = (path: string, text = `${path}\n`) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  const required = ['.dockerignore', 'compose.local.yaml', 'Dockerfile', 'Dockerfile.sandbox', 'LICENSE', 'package.json', 'package-lock.json', 'quotient.example.yaml', 'tsconfig.json',
    't3/.pnpmfile.cjs', 't3/LICENSE', 't3/package.json', 't3/pnpm-lock.yaml', 't3/pnpm-workspace.yaml', 't3/third-party-licenses.config.json', 't3/tsconfig.base.json', 't3/tsconfig.effect.json', 't3/vite.config.ts'];
  const kept = [...required, 'src/cli.ts', 'native/git.c', 't3/apps/server/src/bin.ts', 't3/apps/web/index.html', 't3/apps/desktop/package.json', 't3/apps/mobile/deps/x.tgz', 't3/packages/shared/src/a2ui.ts', 't3/patches/a.patch'];
  const left = ['test/a.test.ts', 'docs/a.md', '.env.example', 't3/apps/server/src/a.test.ts', 't3/apps/server/.env', 't3/apps/desktop/src/main.ts', 't3/apps/mobile/src/app.tsx', 't3/docs/a.md', 't3/apps/web/src/__screenshots__/a.png'];
  [...kept, ...left, 't3/native/lib/LICENSE'].forEach(path => write(path));
  write('t3/third-party-licenses.config.json', '{"customNotices":[{"name":"a","noticeFile":"native/lib/LICENSE"}]}\n');
  mkdirSync(join(repo, 'scripts')); copyFileSync(source('scripts/local-stack.mjs'), join(repo, 'scripts/local-stack.mjs'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  run('init', '--quiet'); run('config', 'core.autocrlf', 'false'); run('add', '-A', '-f');
  // What a checkout with core.autocrlf leaves behind, and files git does not track.
  write('Dockerfile', 'Dockerfile\r\n');
  write('src/untracked.ts'); write('t3/apps/server/node_modules/a/index.js'); write('quotient.yaml');
  const script = (target: string) => spawnSync(process.execPath, [join(repo, 'scripts/local-stack.mjs'), target], { encoding: 'utf8' });
  const list = (root: string): string[] => readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll('\\', '/')).sort();
  const expected = [...kept, 't3/native/lib/LICENSE', 'scripts/local-stack.mjs', '.quotient-local-stack'].sort();
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = script(out);
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(list(out), expected);
    assert.equal(readFileSync(join(out, 'Dockerfile'), 'utf8'), 'Dockerfile\n');
  }
  // A folder someone else filled is never replaced.
  const refused = script(repo);
  assert.equal(refused.status, 1); assert.match(refused.stderr, /not empty/);
  assert.ok(existsSync(join(repo, 'src/cli.ts')));
});
