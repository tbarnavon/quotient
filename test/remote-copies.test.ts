import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import type { SandboxApprovals } from '../src/sandbox-approvals.js';
import { RemoteEnvironments, type RemoteReport, type RemoteTiming } from '../src/remote.js';
import { orchestratorSelection, type Event, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';
import { projectKey, type Sandbox } from '../src/spawner.js';
import { FakeRelay, quick, sleep, until } from './link-helpers.js';

type Run = (request: RunRequest, machine: Machine) => AsyncIterable<ProviderEvent>;
type Machine = ReturnType<typeof machine>;
type Tool = (name: string, args: object) => Promise<any>;

const put = (root: string, files: Record<string, string | Buffer>) => { for (const [path, data] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), data); } };
const names = (root: string, prefix = ''): string[] => readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => entry.name === '.git' ? [] : entry.isDirectory() ? names(root, `${prefix}${entry.name}/`) : [prefix + entry.name]).sort();

function machine(t: TestContext, relayUrl: string, name: string, run: Run, timing: Partial<RemoteTiming> = {}, workers = 3) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quotient-remote-copy-'))), project = join(root, 'projects', 'app');
  mkdirSync(project, { recursive: true });
  const store = new Store(join(root, 'state')), config = configSchema.parse({ orchestrator: { parallelism: { enabled: true, max_workers: workers, native_subagents: false } }, budget: { max_delegations: workers }, workspace_roots: [join(root, 'projects')], scratch_root: join(root, 'scratch'), permissions: { default_mode: 'auto-edits', approval_timeout_ms: 2000 } });
  const sandboxes: { path: string; owner: Parameters<Sandbox['create']>[2] }[] = [];
  const sandbox: Sandbox = { create: async (_id, path, owner) => { sandboxes.push({ path, owner }); }, exec: async () => ({ stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }), stop: async () => {} };
  const self = { run };
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }), run: request => self.run(request, value),
  };
  const begin = () => { const made = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools'); made.taskListRequired = false; return made; };
  let engine = begin();
  const all = { poll: 100, retry: 30, lost: 4000, abandoned: 8000, request: 1500, describe: 1000, link: quick, ...timing };
  const remote = engine.remote = new RemoteEnvironments(store, join(root, 'state', 'link'), engine, { QUOTIENT_ENVIRONMENT_NAME: name, QUOTIENT_LINK_RELAY_URL: relayUrl }, all);
  t.after(async () => { await engine.close(); engine.remote?.close(); await sleep(20); store.close(); rmSync(root, { recursive: true, force: true }); });
  const value = { self, root, project, store, sandbox, get engine() { return engine; }, /** As after a new start of the core, without its link. */ async restart() { await engine.close(); engine.remote?.close(); engine = begin(); }, remote, sandboxes, config, scratch: join(root, 'scratch'), get address() { return engine.remote!.view().address!; } };
  return value;
}
const open = (one: Machine, other: Machine) => one.remote.view().environments.some(peer => peer.address === other.address && peer.open);
async function pair(fake: FakeRelay, inviter: Machine, other: Machine) {
  await inviter.remote.apply({ action: 'enable', enabled: true });
  const view = await inviter.remote.apply({ action: 'invite' });
  await until(() => fake.clients.get(view.address!)?.invite, 'the invitation to arrive');
  await other.remote.apply({ action: 'accept', link: view.invitation!.link! });
  await until(() => open(inviter, other) && open(other, inviter), 'an open channel');
  await other.remote.apply({ action: 'allow_work', address: inviter.address, allowed: true });
}
async function two(t: TestContext, run: Run, timing: Partial<RemoteTiming> = {}, workers?: number) {
  const fake = await new FakeRelay().listen(); t.after(() => fake.close());
  const a = machine(t, fake.url, 'Alice', async function* () { yield { type: 'done' }; }, timing, workers), b = machine(t, fake.url, 'Bob', run, timing, workers);
  await pair(fake, a, b); return { fake, a, b };
}
/** A turn of the orchestrator on `a`. */
async function orchestrate(a: Machine, work: (tool: Tool) => Promise<void>, chat = a.store.createChat(a.project, orchestratorSelection, 'project'),
  answer?: (event: Event, respond: (allowed: boolean) => void) => void) {
  const events: Event[] = [], prompts: string[] = []; let failure: unknown;
  a.self.run = async function* (request) {
    prompts.push(request.prompt);
    try { await work((name, args) => a.engine.tool(request.mcpToken, name, args)); } catch (error) { failure = error; }
    yield { type: 'done' };
  };
  await a.engine.turn(chat.id, 'please', event => {
    events.push(event);
    if (event.type !== 'approval_required') return;
    const respond = (allowed: boolean) => queueMicrotask(() => a.engine.approve(chat.id, event.id as string, allowed));
    if (event.workerId && answer) answer(event, respond); else respond(true);
  });
  if (failure) throw failure;
  return { chat, events, prompts };
}
/** Counts and shows what goes to another computer. */
function spy(from: Machine, change?: (method: string, params: any) => unknown) {
  const calls: { method: string; params: any }[] = [], request = from.remote.request.bind(from.remote);
  from.remote.request = async (address, method, params, signal, timeout) => { calls.push({ method, params }); await change?.(method, params); return request(address, method, params, signal, timeout); };
  return calls;
}
const args = { environment: 'Bob', project: null, copy_project: true, model: 'claude-sonnet', title: 'Work there', task: 'change it', context: '' };
const edits = (change: (folder: string, request: RunRequest) => void | Promise<void>): Run => async function* (request) {
  yield { type: 'session', id: 'session-1' }; await change(request.cwd, request); for (const call of ['1', '2']) { yield { type: 'tool', name: 'Read', input: {}, call }; yield { type: 'tool_result', error: false, call }; } yield { type: 'text', text: 'done there' }; yield { type: 'done' };
};
const files = { '.gitignore': 'secret.txt\nbuild/\n', 'src/a.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n', 'old name.txt': 'this file moves, and has enough text to be recognised\n', 'gone.txt': 'bye\n', 'run.sh': '#!/bin/sh\n', 'secret.txt': 'TOP SECRET', 'build/out.bin': 'x', 'ünï/ß.txt': 'umlaut\n' };
function prepare(a: Machine) {
  put(a.project, files);
  for (const command of [['init', '-q'], ['add', '-A']]) execFileSync('git', command, { cwd: a.project, env: { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1' } });
  put(a.project, { 'new.txt': 'not committed\n' });
}

test('a project goes to the paired computer and the work comes back as a diff that is merged', async t => {
  const seen: string[][] = [], briefs: string[] = [];
  const { a, b } = await two(t, edits((folder, request) => {
    seen.push(names(folder)); briefs.push(request.prompt);
    put(folder, { 'src/a.txt': 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n', 'picture.bin': Buffer.from([0, 1, 2, 255, 0]), 'ünï/neu ß.txt': 'neu\n', 'secret.txt': 'overwritten' });
    renameSync(join(folder, 'old name.txt'), join(folder, 'new name.txt')); rmSync(join(folder, 'gone.txt')); chmodSync(join(folder, 'run.sh'), 0o755);
  }));
  prepare(a); const calls = spy(a);
  const { events } = await orchestrate(a, async tool => {
    const [peer] = (await tool('list_environments', {})).environments; assert.equal(peer.copies, true);
    await assert.rejects(tool('start_remote_worker', { ...args, project: '/x' }), /either project or copy_project/);
    const started = await tool('start_remote_worker', args); assert.equal(started.copy.files, 7);
    const done = await tool('wait_worker', { id: started.id });
    assert.equal(done.status, 'ok'); assert.ok(done.changes, done.no_changes); assert.equal(done.changes.files, 6, JSON.stringify(done.changes)); assert.equal(done.changes.unfinished, undefined);
    assert.ok(!existsSync(join(a.project, 'picture.bin')), 'nothing is applied before it is accepted');
    const changes = await tool('read_changes', { change_id: done.changes.id });
    assert.deepEqual(changes.changed_files.sort(), ['added "picture.bin" (binary)', 'added "ünï/neu ß.txt" +1 -0', 'deleted "gone.txt" +0 -1', 'modified "run.sh" +0 -0', 'modified "src/a.txt" +1 -1', 'renamed "old name.txt" -> "new name.txt" +0 -0']);
    assert.match((await tool('read_changes', { change_id: done.changes.id, path: 'src/a.txt' })).diff, /^diff --git a\/src\/a.txt b\/src\/a.txt[^]*-one\n\+ONE/);
    // Someone edits another line of the same file meanwhile.
    put(a.project, { 'src/a.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n' });
    const accepted = await tool('accept_changes', { change_id: started.id }); assert.equal(accepted.accepted, true);
    await assert.rejects(tool('accept_changes', { change_id: started.id }), /already accepted/);
    await assert.rejects(tool('deny_changes', { change_id: started.id, reason: 'late' }), /already accepted/);
  });
  assert.equal(readFileSync(join(a.project, 'src/a.txt'), 'utf8'), 'ONE\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n');
  assert.equal(readFileSync(join(a.project, 'secret.txt'), 'utf8'), 'TOP SECRET', 'an ignored file is never touched');
  assert.ok(statSync(join(a.project, 'run.sh')).mode & 0o100); assert.deepEqual(readFileSync(join(a.project, 'picture.bin')), Buffer.from([0, 1, 2, 255, 0]));
  assert.ok(existsSync(join(a.project, 'new name.txt')) && !existsSync(join(a.project, 'old name.txt')) && !existsSync(join(a.project, 'gone.txt')));
  assert.deepEqual(seen, [['.gitignore', 'gone.txt', 'new.txt', 'old name.txt', 'run.sh', 'src/a.txt', 'ünï/ß.txt']], 'neither ignored files nor .git are sent');
  assert.match(briefs[0]!, /YOUR COPY OF THE PROJECT[^]*no \.git folder/);
  assert.ok(!JSON.stringify(calls).includes(deflateRawSync(Buffer.from('TOP SECRET')).toString('base64').slice(0, 12)));
  const asked = events.filter(event => event.type === 'approval_required'); assert.equal(asked.length, 1);
  assert.match(JSON.stringify(asked[0]!.detail), /"project":"A copy of this project","project_files_sent":"7 files, 0\.0 MB"/);
  const order = events.map(event => event.type); assert.ok(order.indexOf('worker_started') < order.indexOf('progress'), 'the worker is announced before it reports that the project is sent');
  assert.equal(events.filter(event => event.type === 'worker_steps').at(-1)?.steps, 2, 'its tool calls are counted');
  assert.ok(order.indexOf('changes_proposed') > 0 && order.indexOf('changes_proposed') < order.indexOf('worker_done'), 'the diff comes before the card is finished');
  assert.equal((events.find(event => event.type === 'changes_decided')!.changes as { decision: string }).decision, 'accepted');
  // Not the other computer's own project either.
  assert.deepEqual(names(b.project), []);
});

test('a second copy sends only what changed, an earlier approval without files does not cover them, and every task has its own folder', async t => {
  const folders: string[] = [];
  const { a } = await two(t, edits(folder => { folders.push(folder); put(folder, { 'made.txt': 'by the worker\n' }); }));
  prepare(a); put(a.project, { 'big.txt': 'x'.repeat(2_000_000) }); const calls = spy(a);
  const { events } = await orchestrate(a, async tool => {
    const plain = await tool('start_remote_worker', { ...args, copy_project: false }); const first = await tool('wait_worker', { id: plain.id });
    assert.equal(first.changes, undefined); assert.equal(first.no_changes, undefined);
    await tool('wait_worker', { id: (await tool('start_remote_worker', args)).id });
    const before = calls.length; put(a.project, { 'src/a.txt': 'changed\n' });
    const again = await tool('start_remote_worker', args); await tool('wait_worker', { id: again.id });
    const sent = calls.slice(before).filter(call => call.method === 'copyFiles'); assert.equal(sent.length, 1);
    assert.equal(Buffer.from(sent[0]!.params.data, 'base64').length < 50, true, 'only the changed file');
  });
  assert.equal(events.filter(event => event.type === 'approval_required').length, 2);
  assert.equal(new Set(folders).size, 3);
});

test('an upload goes on where a lost connection stopped it', async t => {
  const { a } = await two(t, edits(folder => { put(folder, { 'made.txt': 'x' }); }));
  prepare(a); put(a.project, { 'big.bin': Buffer.from(Array.from({ length: 3_000_000 }, (_, i) => (i * 7919) >> 3 & 255)) });
  let failed = false;
  const calls = spy(a, (method, params) => { if (method === 'copyFiles' && params.offset > 1_000_000 && !failed) { failed = true; a.remote.apply({ action: 'reconnect' }); throw new Error('The channel to the other environment closed'); } });
  await orchestrate(a, async tool => {
    const started = await tool('start_remote_worker', args), done = await tool('wait_worker', { id: started.id });
    assert.equal(done.status, 'ok', done.error); assert.equal(done.changes.files, 1);
  });
  assert.ok(failed); const offsets = calls.filter(call => call.method === 'copyFiles').map(call => call.params.offset);
  assert.equal(new Set(offsets).size, offsets.length - 1, 'only the piece that failed is sent again');
});

test('a copy that was sent stays there while the task waits for a place, and is not sent again', async t => {
  const make = edits(folder => { put(folder, { 'made.txt': 'x' }); });
  const { a, b } = await two(t, async function* (request, self) {
    if (request.prompt.includes('YOUR TASK')) return yield* make(request, self);
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
    request.signal.throwIfAborted();
  }, { abandoned: 1000 });
  prepare(a);
  const fillers: string[] = [];
  let filling = false;
  const calls = spy(a, async method => {
    // The other computer fills up between the copy and the start.
    if (method !== 'start' || filling) return;
    filling = true;
    for (let index = 0; index < 10; index++) {
      const task = randomUUID();
      await a.remote.request(b.address, 'start', { task, project: null, model: 'claude-sonnet', title: 'Filler', brief: 'hold' });
      fillers.push(task);
    }
  });
  const sent = () => calls.filter(call => call.method === 'copyList' || call.method === 'copyFiles').length;
  // Asked about, so that they are not taken for abandoned.
  const keep = setInterval(() => { for (const task of fillers) void a.remote.status(b.address, task, 0, AbortSignal.timeout(3000)).catch(() => undefined); }, 200);
  t.after(() => clearInterval(keep));
  await orchestrate(a, async tool => {
    const worker = await tool('start_remote_worker', args);
    await until(() => calls.filter(call => call.method === 'copyMissing').length > 3, 'the copy to be kept', 10_000);
    const before = sent();
    // Longer than a copy is kept unless it is used.
    await sleep(2000);
    await a.remote.request(b.address, 'stop', { task: fillers.pop()! });
    const done = await tool('wait_worker', { id: worker.id });
    assert.equal(done.status, 'ok', done.error); assert.equal(done.changes.files, 1);
    assert.equal(sent(), before, 'nothing of the copy is sent again');
  });
});

test('more copies than are received at once wait for their turn', async t => {
  let round = 0;
  const { a } = await two(t, edits(folder => { put(folder, { 'made.txt': `${++round}\n` }); }), {}, 6);
  prepare(a);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const calls = spy(a, method => method === 'start' ? held : undefined);
  const firsts = () => calls.filter(call => call.method === 'copyList' && call.params.data === '').map(call => call.params.task as string);
  const events = (await orchestrate(a, async tool => {
    const workers: string[] = [];
    for (let index = 0; index < 6; index++) workers.push((await tool('start_remote_worker', args)).id);
    // Four uploads are held until their tasks start, and the other two are refused and asked again.
    await until(() => new Set(firsts()).size === 6 && firsts().length >= 10, 'the others to be refused', 15_000);
    release();
    for (const id of workers) {
      let done = await tool('wait_worker', { id });
      while (done.status === 'running') done = await tool('wait_worker', { id });
      assert.equal(done.status, 'ok', done.error); assert.equal(done.changes.files, 1);
    }
  }, a.store.createChat(a.project, orchestratorSelection, 'project', 'fast'))).events;
  assert.equal(events.filter(event => event.type === 'progress' && event.step === 'Waiting for a free place on Bob').length, 2);
});

test('a stopped or failed worker still offers what it did, marked as unfinished; a denial goes back to a worker that can go on', async t => {
  let round = 0; const prompts: string[] = [];
  const { a } = await two(t, async function* (request) {
    prompts.push(request.prompt); yield { type: 'session', id: 'session-1' };
    if (request.prompt.includes('until stopped')) { put(request.cwd, { 'half.txt': 'half\n' }); await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true })); request.signal.throwIfAborted(); }
    if (request.prompt.includes('break')) { put(request.cwd, { 'broken.txt': 'half\n' }); throw new Error('it broke'); }
    put(request.cwd, { 'made.txt': `round ${++round}\n` }); yield { type: 'text', text: 'ok' }; yield { type: 'done' };
  });
  prepare(a);
  await orchestrate(a, async tool => {
    const slow = await tool('start_remote_worker', { ...args, task: 'until stopped' }); await until(() => prompts.length === 1, 'the worker to start');
    const stopped = await tool('stop_worker', { id: slow.id }); assert.equal(stopped.status, 'cancelled'); assert.equal(stopped.changes.unfinished, true);
    const no = await tool('deny_changes', { change_id: stopped.changes.id, reason: 'not needed', send_to_worker: true }); assert.equal(no.worker_can_continue, false); assert.match(no.next, /cannot continue/);
    const broken = await tool('wait_worker', { id: (await tool('start_remote_worker', { ...args, task: 'break' })).id }); assert.equal(broken.status, 'error'); assert.equal(broken.changes.unfinished, true);

    const good = await tool('start_remote_worker', args), first = await tool('wait_worker', { id: good.id });
    const denied = await tool('deny_changes', { change_id: first.changes.id, reason: 'say round 2', send_to_worker: true }); assert.equal(denied.sent_to_worker, true, denied.next);
    const second = await tool('wait_worker', { id: good.id }); assert.notEqual(second.changes.id, first.changes.id);
    assert.match(prompts.at(-1)!, /say round 2/);
    await assert.rejects(tool('accept_changes', { change_id: first.changes.id }), /were denied: say round 2/);
    assert.equal((await tool('accept_changes', { change_id: second.changes.id })).accepted, true);
    const all = await tool('read_changes', {}); assert.deepEqual(all.changes.map((entry: { decision: string }) => entry.decision), ['accepted', 'denied', 'proposed', 'denied']);
  });
  assert.equal(readFileSync(join(a.project, 'made.txt'), 'utf8'), 'round 2\n');
});

test('an older environment refuses a copy clearly and still takes other work', async t => {
  const { a, b } = await two(t, edits(() => {}));
  prepare(a); const describe = a.remote.describe.bind(a.remote); a.remote.describe = async (...rest) => { const { copies: _, ...old } = await describe(...rest); return old; };
  await orchestrate(a, async tool => {
    await assert.rejects(tool('start_remote_worker', args), /cannot receive a copy of a project/);
    assert.equal((await tool('wait_worker', { id: (await tool('start_remote_worker', { ...args, copy_project: false })).id })).status, 'ok');
  });
  assert.ok(!existsSync(join(b.root, 'state', 'project-copies', 'peers')));
});

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const line = (path: string, data: string, kind = 'f') => `${kind} ${sha(data)} ${Buffer.byteLength(data)} ${path}\n`;
const pack = (data: string | Buffer) => deflateRawSync(data).toString('base64');
const evil: [string, string][] = [
  ['leaving the folder', line('../x', 'x')], ['an absolute path', line('/etc/x', 'x')], ['.git', line('.GiT/hooks/post-commit', 'x')], ['.git further down', line('sub/.git/config', 'x')], ['a Windows name', line('a\\..\\b', 'x')], ['a drive', line('C:x', 'x')],
  ['a control character', line('a\u0007b', 'x')], ['the same name twice', line('a', 'x') + line('a', 'y')], ['names that differ in case only', line('A', 'x') + line('a', 'x')], ['a file that is a folder too', line('a', 'x') + line('a/b', 'x')],
  ['a file below a link', line('l', 'src', 'l') + line('l/b', 'x')], ['too large a file', `f ${sha('x')} 999999999999 a\n`], ['a wrong number', `f ${sha('x')} -1 a\n`],
];

test('an environment that is sent a bad copy refuses it and writes nothing outside its store', async t => {
  const { a, b } = await two(t, edits(() => {})); const before = (path: string) => existsSync(path) ? readdirSync(path).sort() : [];
  const ask = (method: any, params: object) => a.remote.request(b.address, method, params);
  const list = (body: string, task = randomUUID(), over: object = {}) => { const data = `quotient-copy 1 git\n${body}`; return ask('copyList', { task, hash: sha(data), size: Buffer.byteLength(data), offset: 0, data: pack(data), ...over }); };
  const root = before(b.root);
  for (const [name, body] of evil) await assert.rejects(list(body), Error, name);
  await assert.rejects(list('', undefined, { hash: sha('other') }), /announced content/);
  await assert.rejects(list('', undefined, { size: 200 * 1024 ** 2 }), /Invalid request/);
  // Far more than it claims to be once it is unpacked.
  await assert.rejects(list('', undefined, { data: pack(Buffer.alloc(50_000_000)) }), /not readable/);
  const task = randomUUID(), good = `quotient-copy 1 git\n${line('a', 'hello')}`; await list(line('a', 'hello'), task);
  await assert.rejects(ask('copyFiles', { task, offset: 0, data: pack('HELLO') }), /announced content/);
  await assert.rejects(ask('copyFiles', { task, offset: 0, data: pack('hello') }), /not known here/);
  await list(line('a', 'hello'), task); await assert.rejects(ask('copyFiles', { task, offset: 0, data: pack('hello and more') }), /longer than announced/);
  await list(line('a', 'hello'), task); await assert.rejects(ask('start', { task, project: null, copy: sha(good), model: 'claude-sonnet', title: 't', brief: 'b' }), /not arrived completely/);
  await assert.rejects(ask('copyResult', { task }), /Unknown task/);
  // Links that lead outside look like files until their content is there.
  const link = randomUUID(), body = line('l', '../../outside', 'l'), data = `quotient-copy 1 git\n${body}`; await list(body, link); await ask('copyFiles', { task: link, offset: 0, data: pack('../../outside') });
  await assert.rejects(ask('start', { task: link, project: null, copy: sha(data), model: 'claude-sonnet', title: 't', brief: 'b' }), Error);
  await b.remote.apply({ action: 'allow_work', address: a.address, allowed: false });
  await assert.rejects(list(line('a', 'x')), /does not accept work/);
  assert.deepEqual(before(b.root).filter(name => name !== 'scratch'), root); assert.deepEqual(before(b.scratch).flatMap(name => before(join(b.scratch, name))), []); assert.equal(Number(b.store.db.prepare('SELECT COUNT(*) n FROM chats').get()!.n) <= 1, true);
});

test('a task and its upload belong to the environment that started them', async t => {
  const { fake, a, b } = await two(t, edits(folder => { put(folder, { 'made.txt': 'x' }); })); const c = machine(t, fake.url, 'Carol', async function* () { yield { type: 'done' }; }); await pair(fake, c, b);
  prepare(a); let worker = '';
  await orchestrate(a, async tool => { worker = (await tool('start_remote_worker', args)).id; await tool('wait_worker', { id: worker }); });
  const own = await a.remote.request(b.address, 'copyResult', { task: worker }) as { state: string; hash: string }; assert.equal(own.state, 'ready');
  await assert.rejects(c.remote.request(b.address, 'copyResult', { task: worker }), /Unknown task/);
  await assert.rejects(c.remote.request(b.address, 'copyRead', { task: worker, part: 'list', hash: own.hash, offset: 0 }), /Unknown task/);
  const body = `quotient-copy 1 git\n${line('a', 'hello')}`, task = randomUUID();
  await a.remote.request(b.address, 'copyList', { task, hash: sha(body), size: body.length, offset: 0, data: pack(body) });
  await assert.rejects(c.remote.request(b.address, 'copyFiles', { task, offset: 0, data: pack('hello') }), /not known here/);
  // What one environment sent is not found by another one asking for its hash.
  await a.remote.request(b.address, 'copyFiles', { task, offset: 0, data: pack('hello') });
  const other = { task: randomUUID(), hash: sha(body), size: body.length, offset: 0 };
  assert.deepEqual(await c.remote.request(b.address, 'copyList', { ...other, data: '' }), { received: 0 });
});

test('a result that cannot be right is refused and the project stays as it is', async t => {
  const { a } = await two(t, edits(folder => { put(folder, { 'made.txt': 'x' }); })); prepare(a); const before = names(a.project);
  const request = a.remote.request.bind(a.remote); let answer: (method: string, params: any) => unknown = () => undefined;
  a.remote.request = async (address, method, params, signal, timeout) => answer(method, params) ?? await request(address, method, params, signal, timeout);
  const fake = (body: string, contents = 'x') => (method: string, params: any) => { const data = `quotient-copy 1 git\n${body}`;
    return method === 'copyResult' ? { state: 'ready', hash: sha(data), size: Buffer.byteLength(data) } : method === 'copyRead' ? { data: pack((params.part === 'list' ? data : contents).slice(params.offset)) } : undefined; };
  await orchestrate(a, async tool => {
    const run = async (reply: typeof answer) => { answer = reply; const { id } = await tool('start_remote_worker', args); return await tool('wait_worker', { id }); };
    for (const [name, body] of evil) { const done = await run(fake(body)); assert.equal(done.changes, undefined, name); assert.match(done.no_changes, /could not be read/, name); }
    for (const reply of [fake(line('a', 'x'), 'y'), fake(line('a', 'x'), 'xx'), fake(line('a', 'x'), ''), fake(line('l', '/etc/passwd', 'l'), '/etc/passwd'), (method: string) => method === 'copyResult' ? { state: 'ready', hash: 'zz', size: 1 } : undefined,
      (method: string) => method === 'copyResult' ? { state: 'failed', problem: 'gone' } : undefined]) { const done = await run(reply); assert.equal(done.changes, undefined); assert.match(done.no_changes, /could not be read/); }
    // A file the project ignores was not sent, so a result that has it is not applied there.
    const done = await run(fake(line('secret.txt', 'x') + line('ok.txt', 'x'))); assert.equal(done.changes.not_included, 1);
    assert.ok(!(await tool('read_changes', { change_id: done.changes.id })).changed_files.some((file: string) => file.includes('secret')));
  });
  assert.deepEqual(names(a.project), before); assert.equal(readFileSync(join(a.project, 'secret.txt'), 'utf8'), 'TOP SECRET');
});

test('two local workers with copies change the same file, and a clash leaves everything as it is', async t => {
  const fake = await new FakeRelay().listen(); t.after(() => fake.close());
  const a = machine(t, fake.url, 'Alice', async function* () { yield { type: 'done' }; }); prepare(a); put(a.project, { '.gitignore': 'secret.txt\nbuild/\nnode_modules/\n', 'node_modules/dep/index.js': 'x' });
  const chat = a.store.createChat(a.project, orchestratorSelection, 'project'), cwds: string[] = [], events: Event[] = []; let failure: unknown, both = 0, turn: (tool: Tool) => Promise<void>, refusals = 0, prompt = '';
  const run = async () => { await a.engine.turn(chat.id, 'please', event => { events.push(event); if (event.type === 'approval_required') queueMicrotask(() => a.engine.approve(chat.id, event.id as string, true)); }); if (failure) throw failure; };
  a.self.run = async function* (request) {
    if (request.role === 'orchestrator') { prompt = request.prompt; yield { type: 'session', id: 'main' }; try { await turn((name, input) => a.engine.tool(request.mcpToken, name, input)); } catch (error) { failure = error; } yield { type: 'done' }; return; }
    yield { type: 'session', id: randomUUID() }; cwds.push(request.cwd); both++; await until(() => both >= 2, 'both workers to run at once');
    const which = /make (\w+)/.exec(request.prompt)![1]!;
    for (const path of [a.project, cwds.find(cwd => cwd !== request.cwd)!]) await a.engine.nativeTool(request.mcpToken, { phase: 'before', id: randomUUID(), name: 'Write', path: join(path, 'src/a.txt') }).catch((error: Error) => { assert.match(error.message, /outside the workspace/); refusals++; });
    await a.engine.tool(request.mcpToken, 'exec', { command: 'true', timeout_ms: 1000 });
    const file = join(request.cwd, 'src/a.txt'), text = readFileSync(file, 'utf8');
    writeFileSync(file, which === 'first' ? text.replace('one', 'FIRST') : which === 'second' ? text.replace('seven', 'SECOND') : text.replace('FIRST', 'THIRD')); if (which === 'third') put(request.cwd, { 'extra.txt': 'x' });
    yield { type: 'text', text: 'ok' }; yield { type: 'done' };
  };
  const local = { model: 'claude-sonnet', context: '', separate_copy: true }; let third = '';
  turn = async tool => {
    const started = [await tool('start_worker', { ...local, task: 'make first' }), await tool('start_worker', { ...local, task: 'make second' })];
    for (const { id } of started) { let done; do done = await tool('wait_worker', { id }); while (done.status === 'running'); assert.equal(done.status, 'ok', done.error); assert.equal(done.changes.files, 1); }
    assert.equal(readFileSync(join(a.project, 'src/a.txt'), 'utf8'), files['src/a.txt']);
    for (const { id } of started) assert.equal((await tool('accept_changes', { change_id: id })).accepted, true);
    assert.equal(readFileSync(join(a.project, 'src/a.txt'), 'utf8'), 'FIRST\ntwo\nthree\nfour\nfive\nsix\nSECOND\n');
    third = (await tool('start_worker', { ...local, task: 'make third' })).id; await tool('wait_worker', { id: third }); put(a.project, { 'src/a.txt': 'mine\ntwo\nthree\nfour\nfive\nsix\nSECOND\n' });
    await tool('wait_worker', { id: third });
  };
  await run(); assert.equal(refusals, 6); assert.equal(new Set(cwds).size, 3); for (const cwd of cwds) { assert.equal(dirname(cwd), a.scratch); assert.ok(!existsSync(join(cwd, 'node_modules')) && !existsSync(join(cwd, '.git'))); }
  assert.deepEqual(a.sandboxes.map(({ path }) => path).sort(), [...cwds].sort()); for (const { owner } of a.sandboxes) assert.deepEqual([owner.project, owner.packages], [a.project, ['node_modules']]);
  const before = names(a.project);
  // In a later prompt, which is told about it.
  turn = async tool => {
    assert.match(prompt, /still wait for a decision/);
    await assert.doesNotReject(async () => { put(a.project, { 'src/a.txt': 'mine\ntwo\nthree\nfour\nfive\nsix\nSECOND\n' }); });
    const clash = await tool('accept_changes', { change_id: third }); assert.equal(clash.accepted, false); assert.match(clash.conflicts.join(), /src\/a\.txt/); assert.match(clash.next, /Nothing was applied/);
    const denied = await tool('deny_changes', { change_id: third, reason: 'clash' }); assert.equal(denied.worker_can_continue, false);
    await assert.rejects(tool('accept_changes', { change_id: third }), /were denied/);
  };
  await run(); assert.deepEqual(names(a.project), before, 'extra.txt was not applied either'); assert.match(readFileSync(join(a.project, 'src/a.txt'), 'utf8'), /^mine/);
  turn = async () => { assert.doesNotMatch(prompt, /still wait for a decision/); }; await run();
  assert.equal((events.findLast(event => event.type === 'changes_decided')!.changes as { decision: string }).decision, 'denied');
});

test('a cut-off worker goes on in its own copy, and not without it', async t => {
  const fake = await new FakeRelay().listen(); t.after(() => fake.close());
  const a = machine(t, fake.url, 'Alice', async function* () { yield { type: 'done' }; }); prepare(a);
  const chat = a.store.createChat(a.project, orchestratorSelection, 'project'), cwds: string[] = [], events: Event[] = []; let failure: unknown, turn: (tool: Tool) => Promise<void>, working = () => {};
  a.self.run = async function* (request) {
    if (request.role === 'orchestrator') { yield { type: 'session', id: 'main' }; try { await turn((name, input) => a.engine.tool(request.mcpToken, name, input)); } catch (error) { if (!request.signal.aborted) failure = error; } yield { type: 'done' }; return; }
    yield { type: 'session', id: 'worker-session' }; cwds.push(request.cwd);
    writeFileSync(join(request.cwd, `part${cwds.length}.txt`), 'x\n'); working();
    if (cwds.length !== 2) await new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
    yield { type: 'text', text: 'ok' }; yield { type: 'done' };
  };
  const cut = async () => { const started = new Promise<void>(resolve => { working = resolve; }), ended = a.engine.turn(chat.id, 'go', event => { events.push(event); }); await started; a.engine.stop(chat.id); await ended; if (failure) throw failure; };
  const run = async () => { await a.engine.turn(chat.id, 'again', event => { events.push(event); }); if (failure) throw failure; };
  let id = '';
  const begin = async (tool: Tool) => { id = (await tool('start_worker', { model: 'claude-sonnet', context: '', separate_copy: true, task: 'work' })).id; await tool('wait_worker', { id }); };
  turn = begin; await cut();
  turn = async tool => {
    const before = await tool('read_changes', { change_id: id }); assert.equal(before.unfinished, true); assert.equal(before.files, 1);
    await tool('resume_worker', { id }); let done; do done = await tool('wait_worker', { id }); while (done.status === 'running');
    assert.equal(done.status, 'ok', done.error); assert.equal(done.changes.files, 2);
    assert.equal((await tool('read_changes', { change_id: before.id })).decision, 'replaced');
    assert.equal((await tool('accept_changes', { change_id: done.changes.id })).accepted, true);
  };
  await run(); assert.equal(cwds.length, 2); assert.equal(cwds[1], cwds[0]); assert.equal(dirname(cwds[0]!), a.scratch);
  for (const name of ['part1.txt', 'part2.txt']) assert.equal(readFileSync(join(a.project, name), 'utf8'), 'x\n');
  turn = begin; await cut(); rmSync(cwds[2]!, { recursive: true });
  turn = async tool => { await assert.rejects(tool('resume_worker', { id }), /copy of the project is no longer kept/); };
  await run(); assert.equal(cwds.length, 3);
});

test('supervised mode asks before changes are applied and shows the files', async t => {
  const fake = await new FakeRelay().listen(); t.after(() => fake.close());
  const a = machine(t, fake.url, 'Alice', async function* () { yield { type: 'done' }; }); prepare(a);
  const chat = a.store.createChat(a.project, orchestratorSelection, 'project'), asked: any[] = []; let failure: unknown, allow = false;
  a.self.run = async function* (request) {
    if (request.role === 'worker') { yield { type: 'session', id: randomUUID() }; writeFileSync(join(request.cwd, 'new file.txt'), 'x\n'); yield { type: 'text', text: 'ok' }; yield { type: 'done' }; return; }
    yield { type: 'session', id: 'main' };
    const tool: Tool = (name, input) => a.engine.tool(request.mcpToken, name, input) as Promise<any>;
    try {
      const { id } = await tool('start_worker', { model: 'claude-sonnet', context: '', separate_copy: true, task: 'work' }); let done; do done = await tool('wait_worker', { id }); while (done.status === 'running');
      await assert.rejects(tool('accept_changes', { change_id: done.changes.id })); assert.ok(!existsSync(join(a.project, 'new file.txt')));
      assert.equal((await tool('read_changes', { change_id: done.changes.id })).decision, 'proposed', 'a refusal by the user decides nothing');
      allow = true; assert.equal((await tool('accept_changes', { change_id: done.changes.id })).accepted, true);
    } catch (error) { failure = error; }
    yield { type: 'done' };
  };
  a.engine.setMode(chat.id, 'supervised');
  await a.engine.turn(chat.id, 'go', event => { if (event.type === 'approval_required') { asked.push(event); const answer = allow || !JSON.stringify(event).includes('accept_changes'); queueMicrotask(() => a.engine.approve(chat.id, event.id as string, answer)); } });
  if (failure) throw failure;
  const shown = asked.filter(event => JSON.stringify(event).includes('accept_changes')); assert.equal(shown.length, 2); assert.match(JSON.stringify(shown[0]), /new file\.txt/);
  assert.equal(readFileSync(join(a.project, 'new file.txt'), 'utf8'), 'x\n');
});

test('a turn waits until a half-applied diff is taken back, and is told when that fails', async t => {
  const a = machine(t, 'http://localhost:1', 'Alice', async function* () { yield { type: 'done' }; }); prepare(a);
  const chat = a.store.createChat(a.project, orchestratorSelection, 'project'), prompts: string[] = [], file = join(a.project, 'src/a.txt'); let failure: unknown, turn: (tool: Tool) => Promise<void>, id = '';
  a.self.run = async function* (request) {
    if (request.role === 'orchestrator') { prompts.push(request.prompt); yield { type: 'session', id: 'main' }; try { await turn((name, input) => a.engine.tool(request.mcpToken, name, input)); } catch (error) { failure = error; } yield { type: 'done' }; return; }
    yield { type: 'session', id: randomUUID() }; put(request.cwd, { 'src/a.txt': 'changed\n' }); yield { type: 'text', text: 'ok' }; yield { type: 'done' };
  };
  const run = async () => { await a.engine.turn(chat.id, 'please', event => { if (event.type === 'approval_required') queueMicrotask(() => a.engine.approve(chat.id, event.id as string, true)); }); if (failure) throw failure; };
  // The core stops when the files are in place and the decision is not stored yet.
  turn = async tool => {
    ({ id } = await tool('start_worker', { model: 'claude-sonnet', context: '', separate_copy: true, task: 'work' })); while ((await tool('wait_worker', { id })).status === 'running');
    a.store.db.exec("CREATE TRIGGER broken BEFORE UPDATE ON changes WHEN NEW.decision='accepted' BEGIN SELECT RAISE(ABORT,'disk'); END"); (a.engine.copies.changes as unknown as { settle: () => Promise<never> }).settle = async () => { throw new Error('power cut'); };
    await assert.rejects(tool('accept_changes', { change_id: id }), /power cut/); a.store.db.exec('DROP TRIGGER broken');
  };
  await run(); assert.equal(readFileSync(file, 'utf8'), 'changed\n');

  const { link } = fsp; let broken = true, go = () => {}; const gate = new Promise<void>(resolve => { go = resolve; setTimeout(go, 5000).unref(); });
  const works = () => { fsp.link = link; syncBuiltinESMExports(); }; t.after(works);
  fsp.link = async (from, to) => { if (String(from).endsWith('.old')) { await gate; if (broken) throw Object.assign(new Error('EIO'), { code: 'EIO' }); } return link(from, to); }; syncBuiltinESMExports();
  await a.restart(); turn = async tool => { await assert.rejects(tool('accept_changes', { change_id: id }), /Nothing was applied: an earlier, interrupted change/); };
  const waiting = run(); await sleep(300); assert.equal(prompts.length, 1, 'nothing runs in the project yet'); go(); await waiting;
  assert.equal(prompts.length, 2); assert.match(prompts[1]!, /not everything could be put back[^]*src\/a\.txt/);

  broken = false; await a.restart(); turn = async tool => { assert.equal(readFileSync(file, 'utf8'), files['src/a.txt']); assert.equal((await tool('accept_changes', { change_id: id })).accepted, true); };
  await run(); assert.doesNotMatch(prompts[2]!, /could be put back/); assert.equal(readFileSync(file, 'utf8'), 'changed\n'); works();
});

const emptyTask = { ...args, copy_project: false };
const requests = (events: Event[]) => events.filter(event => event.type === 'approval_required' && event.workerId);
function software(b: Machine) {
  const images = new Map<string, string[]>(), installs: string[] = [], policies: Record<string, string[]>[] = [];
  b.sandbox.packages = async path => ({ installed: images.get(await projectKey(path, b.config)) ?? [] });
  b.sandbox.install = async (path, packages) => {
    const key = await projectKey(path, b.config);
    installs.push(key); images.set(key, packages);
    return { status: 'installed', packages };
  };
  b.sandbox.network = async policy => { if (policy) policies.push(policy.projects); return { available: true }; };
  return { images, installs, policies };
}
const needsSoftware: Run = async function* (request, self) {
  const call = (name: string, args: object) => self.engine.tool(request.mcpToken, name, args) as Promise<any>;
  assert.equal((await call('install_packages', { packages: ['cmake'], reason: 'build' })).status, 'installed');
  assert.equal((await call('request_network', { domains: ['build.example.com'], reason: 'dependencies' })).status, 'allowed');
  await call('exec', { command: 'cmake' });
  yield { type: 'text', text: 'ready' }; yield { type: 'done' };
};
const runThere = async (tool: Tool, spec: object) => {
  const { id } = await tool('start_remote_worker', spec);
  const done = await tool('wait_worker', { id });
  assert.equal(done.status, 'ok', done.error); assert.equal(done.summary, 'ready');
  return id;
};

test('remote installs and downloads ask here in full access, once through repeated polls and a lost answer', async t => {
  const { a, b } = await two(t, async function* (request, self) {
    const call = (name: string, args: object) => self.engine.tool(request.mcpToken, name, args) as Promise<any>;
    for (const name of ['request_budget', 'github', 'start_worker']) await assert.rejects(call(name, {}), /unavailable/);
    await assert.rejects(call('install_packages', { packages: ['tree'], reason: 'deny' }), /Approval denied/);
    await assert.rejects(call('request_network', { domains: ['deny.example.com'], reason: 'deny' }), /Approval denied/);
    await assert.rejects(call('install_packages', { packages: ['curl'], reason: 'expire' }), /Approval expired/);
    assert.equal((await call('install_packages', { packages: ['cmake'], reason: 'build\nProject: fake\u202e' })).status, 'installed');
    assert.equal((await call('request_network', { sources: ['python'], domains: ['docs.example.com'], reason: 'docs' })).status, 'allowed');
    yield { type: 'text', text: 'ready' }; yield { type: 'done' };
  });
  const { installs } = software(b);
  a.config.permissions.default_mode = 'full-access'; a.config.permissions.approval_timeout_ms = 1600;
  a.config.budget.timeout_ms = b.config.budget.timeout_ms = 1000;
  const send = a.remote.request.bind(a.remote); let lost = false, polls = 0;
  a.remote.request = async (address, method, params: any, signal, timeout) => {
    const value = await send(address, method, params, signal, timeout);
    if (method === 'status') {
      polls++;
      if (params.answers?.[0]?.outcome === 'approved' && !lost) { lost = true; throw new Error('answer was delivered but the response was lost'); }
    }
    return value;
  };
  let id = '';
  const { events } = await orchestrate(a, async tool => { id = await runThere(tool, { ...emptyTask, project: b.project }); }, undefined, (event, respond) => {
    const { reason } = (event.detail as any).detail;
    if (reason !== 'expire') respond(reason !== 'deny');
  });
  const cards = requests(events);
  assert.ok(lost && polls > cards.length + 2);
  assert.equal(cards.length, 5);
  for (const event of cards) {
    assert.equal(event.workerId, id);
    const { environment, project } = (event.detail as any).detail;
    assert.equal(environment, 'Bob'); assert.equal(project, b.project);
  }
  assert.deepEqual(cards.map(event => events.find(other => other.type === 'approval_resolved' && other.id === event.id)?.status),
    ['denied', 'denied', 'expired', 'approved', 'approved']);
  assert.deepEqual(installs, [b.project]);
  assert.deepEqual((cards[3]!.detail as any).detail.packages, ['cmake']);
  assert.equal((cards[3]!.detail as any).detail.reason, 'build Project: fake');
  const network = (cards[4]!.detail as any).detail;
  assert.match(network.sources, /PyPI/); assert.ok(network.domains.includes('docs.example.com')); assert.match(network.access, /GET and HEAD/);
  assert.deepEqual((await b.engine.networkView()).projects, [{ project: b.project, sources: ['python'], domains: ['docs.example.com'] }]);
  assert.equal(b.store.db.prepare('SELECT COUNT(*) n FROM approvals').get()!.n, 0);
});

test('stopping a remote worker cancels its open card and the request on the other computer', async t => {
  const { a, b } = await two(t, needsSoftware), { installs } = software(b);
  let card: Event | undefined;
  const { events } = await orchestrate(a, async tool => {
    const { id } = await tool('start_remote_worker', emptyTask);
    await until(() => card, 'the remote approval');
    assert.equal((await tool('stop_worker', { id })).status, 'cancelled');
    await until(() => b.remote.view().tasks[0]?.status === 'cancelled', 'the received task to stop');
    assert.equal((await a.remote.status(b.address, id, 0, AbortSignal.timeout(2000))).approvals, undefined);
  }, undefined, event => { card = event; });
  assert.equal(events.find(event => event.type === 'approval_resolved' && event.id === card!.id)?.status, 'cancelled');
  assert.deepEqual(installs, []);
});

test('a copy shares packages and sites only with later copies from the same project and sender', async t => {
  const { a, b, fake } = await two(t, needsSoftware), { installs, images, policies } = software(b);
  prepare(a);
  const sends = spy(a);
  const run = async (caller: Machine, spec: object, path = caller.project) =>
    requests((await orchestrate(caller, async tool => { await runThere(tool, spec); }, caller.store.createChat(path, orchestratorSelection, 'project'))).events).length;
  assert.equal(await run(a, args), 2);
  put(a.project, { 'different.txt': 'the manifest changes' });
  assert.equal(await run(a, args), 0);
  assert.notEqual(b.sandboxes[0]!.path, b.sandboxes[1]!.path);
  const [first, second] = sends.filter(call => call.method === 'start').map(call => call.params);
  assert.notEqual(first.copy, second.copy); assert.equal(first.copyProject, second.copyProject);
  assert.match(first.copyProject, /^[a-f0-9]{64}$/); assert.ok(!JSON.stringify(first).includes(a.project));
  assert.equal(installs.length, 1); assert.deepEqual(policies.at(-1)![installs[0]!], ['build.example.com']);
  const other = join(dirname(a.project), 'other'); put(other, { 'file.txt': 'new' });
  assert.equal(await run(a, args, other), 2);
  const c = machine(t, fake.url, 'Carol', needsSoftware); await pair(fake, c, b); prepare(c);
  spy(c, (method, params) => { if (method === 'start') params.copyProject = first.copyProject; });
  assert.equal(await run(c, args), 2);
  assert.equal(new Set(installs).size, 3);
  assert.equal(images.has('scratch'), false); assert.equal(images.has(b.project), false);
  assert.equal((await b.engine.networkView()).projects.length, 3);
  assert.ok(installs.every(key => key.startsWith('remote-copy-')));
  assert.equal(policies.at(-1)!.scratch, undefined);
  assert.equal(await run(a, { ...emptyTask, project: b.project }), 2);
  assert.equal(installs.at(-1), b.project);
});

test('empty remote tasks get global sites but never grant access to ordinary scratch chats or one another', async t => {
  const { a, b } = await two(t, async function* (request, self) {
    await self.engine.tool(request.mcpToken, 'request_network', { domains: ['global.example.com'], reason: 'global' });
    yield* needsSoftware(request, self);
  });
  const { policies, installs } = software(b);
  await b.engine.updateNetwork({ project: null, sources: [], domains: ['global.example.com'] });
  for (let i = 0; i < 2; i++) {
    const { events } = await orchestrate(a, async tool => { await runThere(tool, emptyTask); });
    assert.equal(requests(events).length, 2);
    assert.equal((requests(events)[1]!.detail as any).detail.kept, 'Only for this task');
    assert.deepEqual((await b.engine.networkView()).projects, []);
    assert.deepEqual(policies.at(-1), {});
  }
  assert.equal(new Set(installs).size, 2);
  for (const key of installs) assert.ok(policies.some(policy => policy[key]?.includes('build.example.com')));
  assert.ok(policies.every(policy => !policy.scratch));
});

test('only the starter can answer, once for a pending id on that task', async t => {
  const { fake, a, b } = await two(t, needsSoftware), { installs } = software(b);
  const c = machine(t, fake.url, 'Carol', needsSoftware); await pair(fake, c, b);
  const task = randomUUID();
  await a.remote.request(b.address, 'start', { task, project: null, model: args.model, title: 'Build', brief: 'build', sandboxApprovals: true });
  const poll = (answers: object[] = []) => a.remote.request(b.address, 'status', { task, since: 0, answers }) as Promise<any>;
  let report = await poll();
  while (!report.approvals && report.status === 'running') report = await a.remote.status(b.address, task, report.revision, AbortSignal.timeout(2000));
  const id = report.approvals.requests[0].id, allow = { id, outcome: 'approved' };
  await assert.rejects(c.remote.request(b.address, 'status', { task, since: 0, answers: [allow] }), /Unknown task/);
  await assert.rejects(poll([{ ...allow, operation: 'exec' }]), /Invalid request/);
  assert.deepEqual((await poll([{ ...allow, id: randomUUID() }])).approvals, report.approvals);
  assert.deepEqual(installs, []);
  report = await poll([allow, allow]);
  while (!report.approvals && report.status === 'running') report = await a.remote.status(b.address, task, report.revision, AbortSignal.timeout(2000));
  assert.notEqual(report.approvals.requests[0].id, id);
  assert.deepEqual((await poll([allow])).approvals, report.approvals);
  assert.equal(installs.length, 1);
  await a.remote.request(b.address, 'stop', { task });
});

test('the starter rejects forged scopes, operations, malformed arguments and requests for a different or finished task', async t => {
  const { a, b } = await two(t, needsSoftware);
  const task = randomUUID(), id = randomUUID(), request = { operation: 'install_packages', args: { packages: ['cmake'], reason: 'build' } };
  const report = { revision: 1, status: 'running', step: '', done: '', next: '', summary: '', tokens: 0, failures: 0, recentTools: [], changedFiles: [] };
  const check = (input: object, other: object = {}, status = 'running') => {
    a.remote.request = async () => ({ ...report, status, approvals: { task, requests: [{ id, request: input }], ...other } });
    return a.remote.status(b.address, task, 0, AbortSignal.timeout(2000));
  };
  for (const bad of [{ ...request, operation: 'request_budget' }, { ...request, environment: 'elsewhere' },
    { ...request, args: { ...request.args, project: 'scratch' } }, { ...request, args: { ...request.args, packages: ['-bad'] } },
    { ...request, args: { ...request.args, reason: 'x'.repeat(501) } }, { operation: 'request_network', args: { domains: ['*.com'], reason: 'x' } },
    { operation: 'request_network', args: { sources: ['fake'], reason: 'x' } }]) await assert.rejects(check(bad), /malformed status/);
  await assert.rejects(check(request, { task: randomUUID() }), /malformed status/);
  await assert.rejects(check(request, {}, 'ok'), /malformed status/);
  await assert.rejects(check(request, { requests: Array(17).fill({ id, request }) }), /malformed status/);
});

test('older starters omit approval support and older runners ignore it', async t => {
  const { a, b } = await two(t, async function* (request, self) {
    for (const name of ['request_network', 'install_packages']) {
      assert.ok(!request.toolNames!.includes(name));
      await assert.rejects(self.engine.tool(request.mcpToken, name, {}), /unavailable/);
    }
    yield { type: 'text', text: 'ready' }; yield { type: 'done' };
  });
  software(b);
  const task = randomUUID();
  await a.remote.request(b.address, 'start', { task, project: null, model: args.model, title: 'Build', brief: 'build' });
  let report = await a.remote.status(b.address, task, 0, AbortSignal.timeout(2000));
  while (report.status === 'running') report = await a.remote.status(b.address, task, report.revision, AbortSignal.timeout(2000));
  assert.equal(report.status, 'ok', report.error); assert.equal(report.summary, 'ready');
  // Simulate the old, non-strict start schema stripping fields it doesn't know.
  let advertised = false;
  spy(a, (method, params) => { if (method === 'start') { advertised = params.sandboxApprovals; delete params.sandboxApprovals; delete params.copyProject; } });
  const { events } = await orchestrate(a, async tool => { await runThere(tool, emptyTask); });
  assert.equal(advertised, true); assert.equal(requests(events).length, 0);
});

test('two simultaneous questions keep separate cards and can be answered in reverse order', async t => {
  // The tool dispatcher normally serializes calls. Exercise the task inbox with both already waiting.
  let inbox!: SandboxApprovals;
  const { a, b } = await two(t, async function* (request) {
    const install = inbox.ask({ operation: 'install_packages', args: { packages: ['cmake'], reason: 'build' } }, request.signal);
    const network = inbox.ask({ operation: 'request_network', args: { sources: ['python'], reason: 'fetch' } }, request.signal);
    await Promise.all([assert.rejects(install, /Approval denied/), network]);
    yield { type: 'text', text: 'ready' }; yield { type: 'done' };
  });
  const run = b.engine.runRemote.bind(b.engine);
  b.engine.runRemote = (spec, changed) => { inbox = spec.approvals!; return run(spec, changed); };
  let deny: ((allowed: boolean) => void) | undefined;
  const { events } = await orchestrate(a, async tool => { await runThere(tool, emptyTask); }, undefined, (event, respond) => {
    if ((event.detail as any).operation === 'install_packages') deny = respond;
    else { respond(true); deny!(false); }
  });
  assert.equal(requests(events).length, 2); assert.equal(inbox.waiting, false);
});

test('permanent loss of contact cancels the card and the abandoned task', async t => {
  const { fake, a, b } = await two(t, needsSoftware);
  const { installs } = software(b);
  a.config.permissions.approval_timeout_ms = 10_000;
  let inbox!: SandboxApprovals;
  const run = b.engine.runRemote.bind(b.engine);
  b.engine.runRemote = (spec, changed) => { inbox = spec.approvals!; return run(spec, changed); };
  const { events } = await orchestrate(a, async tool => {
    const { id } = await tool('start_remote_worker', emptyTask);
    const done = await tool('wait_worker', { id });
    assert.equal(done.status, 'error'); assert.match(done.error, /No contact/);
  }, undefined, () => {
    // Only once the card is there, so that a busy machine does not lose contact before it.
    a.remote.timing.lost = 400; a.remote.timing.request = 200;
    b.remote.timing.abandoned = 500; fake.intercept = () => [];
  });
  const [card] = requests(events);
  assert.equal(events.find(event => event.type === 'approval_resolved' && event.id === card!.id)?.status, 'cancelled');
  await until(() => b.remote.view().tasks[0]?.status === 'cancelled', 'the orphaned task to stop');
  assert.equal(inbox.waiting, false); assert.deepEqual(installs, []);
});

test('remote activity drops the oldest entries during a gap and drains the tail before collecting a copy', async t => {
  const { a, b } = await two(t, async function* () {
    yield { type: 'session', id: 'overflow' };
    for (let i = 0; i < 300; i++) yield { type: 'tool', name: 'Read', input: { file_path: `file-${i}` }, call: String(i) };
    yield { type: 'tool', name: 'mcp__quotient__exec', input: { command: 'print ' + '😀'.repeat(10_000) }, call: 'large' };
    yield { type: 'tool_result', call: '0', error: true, detail: 'result for skipped row' };
    yield { type: 'tool_result', call: 'large', error: false, exec: { output: 'START' + '😀'.repeat(20_000) + 'END', exitCode: 0, failed: false } };
    yield { type: 'text', text: 'All done.' };
    yield { type: 'done' };
  });
  const calls = spy(a, async method => {
    if (method === 'status') await until(() => b.remote.view().tasks[0]?.status === 'ok', 'the copy worker to finish while no pages are read');
  });
  const { events } = await orchestrate(a, async tool => {
    const worker = await tool('start_remote_worker', args);
    const done = await tool('wait_worker', { id: worker.id });
    assert.equal(done.status, 'ok', done.error);
  });
  const activity = events.filter(event => event.remoteActivity === true);
  assert.equal(activity.length, 257);
  assert.equal(activity[0]!.text, '\n\n[48 remote worker steps skipped.]\n\n');
  assert.equal((activity[1]!.input as { file_path: string }).file_path, 'file-48');
  const large = activity.find(event => event.type === 'tool' && event.name === 'mcp__quotient__exec')!;
  assert.match(String(large.input), /print.*shortened/s);
  assert.doesNotMatch(String(large.input), /\p{Surrogate}/u);
  const output = activity.find(event => event.exec)?.exec as { output: string; exitCode: number };
  assert.match(output.output, /^START.*characters not shown.*END$/s);
  assert.ok(output.output.length < 8000);
  assert.doesNotMatch(output.output, /\p{Surrogate}/u);
  assert.equal(output.exitCode, 0);
  const skippedResult = activity.find(event => event.detail === 'result for skipped row')!;
  assert.ok(!activity.some(event => event.type === 'tool' && event.call === skippedResult.call));
  assert.equal(events.findLast(event => event.type === 'worker_steps')?.steps, 301);
  assert.equal(activity.at(-1)?.text, 'All done.');
  assert.ok(events.indexOf(activity.at(-1)!) < events.findIndex(event => event.type === 'worker_done'));
  assert.ok(calls.filter(call => call.method === 'status').length >= 5, 'multiple pages and a final acknowledgement');
  assert.ok(calls.some(call => call.method === 'copyResult'));
});

test('remote activity is optional for both sides of the link', async t => {
  const { a, b } = await two(t, async function* () {
    yield { type: 'tool', name: 'Read', input: { file_path: 'older.txt' }, call: 'read' };
    yield { type: 'tool_result', call: 'read', error: false };
    yield { type: 'text', text: 'Finished on the older protocol.' };
    yield { type: 'done' };
  });
  const task = randomUUID();
  await a.remote.request(b.address, 'start', { task, project: null, model: args.model, title: 'Older caller', brief: 'read' });
  let report = await a.remote.status(b.address, task, 0, AbortSignal.timeout(3000));
  while (report.status === 'running') report = await a.remote.status(b.address, task, report.revision, AbortSignal.timeout(3000));
  assert.equal(report.status, 'ok'); assert.equal(report.steps, 1); assert.equal(report.activity, undefined);
  const request = a.remote.request.bind(a.remote);
  let advertised = false, asked = false;
  a.remote.request = (address, method, params, signal, timeout) => {
    const { activity, after, ...olderParams } = params as { activity?: boolean; after?: number };
    if (method === 'start') advertised = activity === true;
    if (method === 'status') asked ||= after === 0;
    return request(address, method, olderParams, signal, timeout);
  };
  const { events } = await orchestrate(a, async tool => {
    const worker = await tool('start_remote_worker', { ...args, copy_project: false });
    const done = await tool('wait_worker', { id: worker.id });
    assert.equal(done.status, 'ok');
    assert.equal(done.summary, 'Finished on the older protocol.');
  });
  assert.equal(advertised, true); assert.equal(asked, true);
  assert.equal(events.some(event => event.remoteActivity), false);
  assert.equal(events.findLast(event => event.type === 'worker_steps')?.steps, 1);
});

test('remote activity bounds retained bytes and a lost final drain does not hold the turn', async t => {
  const { a, b } = await two(t, async function* () {
    yield { type: 'session', id: 'large-tail' };
    for (let i = 0; i < 80; i++) {
      const call = String(i);
      yield { type: 'tool', name: 'exec', input: { command: `print ${i}` }, call };
      yield { type: 'tool_result', call, error: false, exec: { output: 'x'.repeat(7800), failed: false } };
    }
    yield { type: 'text', text: 'finished' };
    yield { type: 'done' };
  }, { lost: 350 });
  let first: RemoteReport['activity'];
  const request = a.remote.request.bind(a.remote);
  a.remote.request = async (address, method, params, signal, timeout) => {
    if (method !== 'status') return request(address, method, params, signal, timeout);
    if (first) throw new Error('No more status answers');
    await until(() => b.remote.view().tasks[0]?.status === 'ok', 'the bounded activity tail');
    const reply = await request(address, method, params, signal, timeout) as RemoteReport;
    first = reply.activity;
    return reply;
  };
  const { events } = await orchestrate(a, async tool => {
    const worker = await tool('start_remote_worker', { ...args, copy_project: false });
    const done = await tool('wait_worker', { id: worker.id });
    assert.equal(done.status, 'ok', done.error);
  });
  assert.ok(first!.skipped > 0, 'the byte cap evicts old entries below the entry limit');
  assert.equal(first!.last, 161);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 64 * 1024);
  const notices = events.filter(event => event.remoteActivity && event.type === 'text').map(event => String(event.text).trim());
  assert.deepEqual(notices, [
    `[${first!.skipped} remote worker steps skipped.]`,
    `[${first!.last - first!.skipped - first!.entries.length} remote worker steps skipped.]`,
  ]);
  assert.equal(events.findLast(event => event.type === 'worker_steps')?.steps, 80);
});
