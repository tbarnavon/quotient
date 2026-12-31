import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { configSchema } from '../src/config.js';
import { GatewayOnDemand } from '../src/gateway-on-demand.js';
import { gatewayControl, startGateway, type Gateway } from '../src/gateway.js';
import { DockerSpawner, shareFolders, spawnerReady, spawnerServer, type CommandResult, type DockerRunner } from '../src/spawner.js';

const ok: CommandResult = { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false };
const container = 'c'.repeat(64);

/** A stack whose `docker start` starts a real gateway. */
function setup(t: any) {
  // The path of a Unix socket must stay short.
  const dir = mkdtempSync('/tmp/qg-'), directory = join(dir, 'g'), project = join(dir, 'project'), scratch = join(dir, 'scratch');
  for (const path of [directory, project, scratch]) mkdirSync(path);
  const s = {
    dir, directory, project, calls: [] as string[][], ids: [container], gateway: undefined as Gateway | undefined, log: '', starts: true, control: undefined as unknown as GatewayOnDemand, spawner: undefined as unknown as DockerSpawner,
    count: (command: string) => s.calls.filter(args => args[0] === command).length,
    create: async (uid: number, workspace = project) => { const id = randomUUID(); await s.spawner.action({ action: 'create', id, chat_id: id, role: 'orchestrator', workspace, uid }); return id; },
    allow: (...domains: string[]) => s.spawner.action({ action: 'network', policy: { global: [], projects: { [project]: domains } } }),
  };
  const run: DockerRunner = async args => {
    s.calls.push(args);
    if (args[0] === 'image') return { ...ok, exitCode: 1, stderr: 'Error response from daemon: No such image: x' };
    if (args[0] === 'ps') return { ...ok, stdout: s.ids.join('\n') };
    if (args[0] === 'logs') return { ...ok, stdout: s.log };
    if (args[0] === 'start') {
      if (!s.starts) return { ...ok, exitCode: 1, stderr: 'no space left on device' };
      // The container is there before the gateway in it listens.
      setTimeout(() => { void startGateway({ directory, log: () => {} }).then(gateway => { s.gateway = gateway; }); }, 100);
    }
    return ok;
  };
  s.control = new GatewayOnDemand(gatewayControl(directory, 5000), directory, 'quotient-local', run, id => `quotient-${id}`, 3000);
  s.spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [project], scratch_root: scratch, gateway: { directory } }), run, 'test', undefined, s.control);
  t.after(async () => { await s.spawner.close(); await s.gateway?.close(); rmSync(dir, { recursive: true, force: true }); });
  return s;
}

/** A sandbox's forwarder on a free port. */
async function forwarder(t: any, folder: string, home: string) {
  const free = createServer(); await new Promise<void>(done => free.listen(0, '127.0.0.1', done));
  const port = (free.address() as AddressInfo).port; await new Promise(done => free.close(done));
  const child = spawn(process.execPath, [join(folder, 'forward.mjs')], { env: { PATH: process.env.PATH, HOME: home, QUOTIENT_PROXY_SOCKET: join(folder, 'proxy.sock'), QUOTIENT_PROXY_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { child.kill('SIGKILL'); });
  let log = ''; child.stdout.on('data', data => { log += data; });
  for (let attempt = 0; !await new Promise<boolean>(done => { const socket = connect(port, '127.0.0.1', () => { socket.destroy(); done(true); }); socket.on('error', () => done(false)); }); attempt++) {
    assert.ok(attempt < 100, 'forwarder did not start'); await delay(50);
  }
  const curl = async (url: string) => (await promisify(execFile)('curl', ['-s', '--noproxy', '', '--proxy', `http://127.0.0.1:${port}`, '--cacert', join(folder, 'bundle.pem'), '-w', '%{http_connect} %{http_code}', url]).catch(error => error as { stdout: string })).stdout;
  return { curl, log: () => log };
}

test('the gateway starts for the first sandbox that may download, and a sandbox made before that can use it', async t => {
  const s = setup(t);
  await s.spawner.recover();
  assert.deepEqual(await s.allow(), { available: true });
  const id = await s.create(200001), folder = join(s.directory, id);
  assert.equal(s.count('start'), 0);
  // The labels of this stack's own service, and one container only.
  assert.deepEqual(s.calls.find(args => args.includes('--no-trunc')), ['ps', '--all', '--quiet', '--no-trunc', '--filter', 'label=com.docker.compose.project=quotient-local', '--filter', 'label=com.docker.compose.service=gateway', '--filter', 'label=com.docker.compose.oneoff=False']);
  assert.equal(s.calls.filter(args => args.includes('--no-trunc')).length, 1);
  const run = s.calls.find(args => args[0] === 'run')!;
  assert.ok(run.includes(`type=bind,src=${folder},dst=/run/quotient,readonly`));
  assert.deepEqual(readdirSync(folder).sort(), ['bundle.pem', 'ca.pem', 'forward.mjs']);
  assert.equal(statSync(folder).mode & 0o777, 0o755); assert.equal(statSync(folder).uid, statSync(s.directory).uid);

  // What it tries is refused at once, and reported like a refusal of the gateway.
  const sandbox = await forwarder(t, folder, join(s.dir, 'home'));
  assert.equal(await sandbox.curl('https://Registry.npmjs.org/x'), '403 000');
  assert.match(await sandbox.curl('http://example.com/'), /plain HTTP is refused.*\n000 403$/);
  s.log = `quotient-refused not a host\n${sandbox.log()}quotient-refused localhost\n`;
  assert.deepEqual((await s.spawner.action({ action: 'exec', id, command: 'curl' }) as CommandResult).blocked_domains, ['registry.npmjs.org']);
  s.log = '';

  // Allowed for another project, nothing of this stack needs it yet.
  await s.spawner.action({ action: 'network', policy: { global: [], projects: { elsewhere: ['example.com'] } } });
  assert.equal(s.count('start'), 0);
  // Allowed while it runs, and asked for by several at once.
  const answers = await Promise.all([s.allow('registry.npmjs.org'), s.allow('registry.npmjs.org'), s.create(200002, s.project)]);
  assert.deepEqual(answers.slice(0, 2), [{ available: true }, { available: true }]);
  assert.deepEqual(s.calls.filter(args => args[0] === 'start'), [['start', container]]);
  assert.ok(existsSync(join(folder, 'proxy.sock'))); assert.match(readFileSync(join(folder, 'ca.pem'), 'utf8'), /BEGIN CERTIFICATE/);
  // The same forwarder process, now through the gateway, which names the domain itself.
  assert.match(await sandbox.curl('https://other.test/'), /other\.test is not allowed.*\n200 403$/);
  const logs = s.count('logs');
  assert.deepEqual((await s.spawner.action({ action: 'exec', id, command: 'curl' }) as CommandResult).blocked_domains, ['other.test']);
  assert.equal(s.count('logs'), logs);
  // It keeps running when nothing is allowed any more.
  assert.deepEqual(await s.allow(), { available: true });
  assert.equal(s.count('start'), 1);
});

test('a gateway that is missing, not its own or does not start leaves downloads unavailable, without trying all the time', async t => {
  const s = setup(t);
  for (const ids of [[], [container, 'd'.repeat(64)], ['gateway']]) { s.ids = ids; assert.deepEqual(await s.allow(), { available: false }); }
  s.ids = [container];
  assert.deepEqual(await s.allow(), { available: true });
  const id = await s.create(200001);
  s.starts = false;
  assert.deepEqual(await s.allow('example.com'), { available: false });
  assert.deepEqual(await s.allow('example.com'), { available: false });
  assert.equal(s.count('start'), 1);
  // One started by hand, or by Docker after a restart of the computer, is used at once.
  s.gateway = await startGateway({ directory: s.directory, log: () => {} });
  assert.deepEqual(await s.allow('example.com'), { available: true });
  assert.ok(existsSync(join(s.directory, id, 'proxy.sock')));
  await s.gateway.close(); s.gateway = undefined; s.starts = true;
  // The folder of a stopped sandbox goes, whether a gateway runs or not.
  await s.allow(); await s.spawner.action({ action: 'stop', id });
  assert.ok(!existsSync(join(s.directory, id)));
  assert.throws(() => new GatewayOnDemand(gatewayControl(s.directory), s.directory, 'a,b', async () => ok, id => id), /Invalid Compose project/);
});

test('the spawner shares the scratch folder, and the projects folder only with a group of the user’s own', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quotient-folders-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projects = join(dir, 'projects'), inside = join(projects, 'mine'), scratch = join(dir, 'scratch'), gid = process.getgid!();
  mkdirSync(inside, { recursive: true }); chmodSync(projects, 0o700); chmodSync(inside, 0o700);
  const config = configSchema.parse({ workspace_roots: [projects], scratch_root: scratch, spawner: { url: 'http://127.0.0.1:4318', gid: gid || 1000 } });
  await shareFolders(config, projects, '');
  assert.equal(statSync(scratch).mode & 0o7777, 0o2775); assert.equal(statSync(scratch).gid, config.spawner.gid);
  assert.equal(statSync(projects).mode & 0o7777, 0o700);
  await shareFolders(config, projects, String(gid));
  assert.equal(statSync(projects).mode & 0o7777, 0o2770); assert.equal(statSync(inside).mode & 0o7777, 0o700);
  // A folder that cannot be shared is only a warning.
  await shareFolders(config, join(dir, 'missing'), String(gid));
});

test('the core waits until the spawner listens', async t => {
  assert.equal(await spawnerReady('http://127.0.0.1:1/', 100), false);
  const server = spawnerServer({} as DockerSpawner, 'x'.repeat(32));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); t.after(() => { server.close(); });
  assert.equal(await spawnerReady(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, 100), true);
});
