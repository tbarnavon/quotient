import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { environmentTools, Orchestrator, remoteTools } from '../src/orchestrator.js';
import { RemoteEnvironments, RemoteFull, type RemoteReport, type RemoteTiming } from '../src/remote.js';
import { AcpBridge } from '../src/acp.js';
import { transcript } from '../src/orchestrator/chat-record.js';
import { apiServer } from '../src/server.js';
import { emptyUsage, imageLimits, orchestratorSelection, type Event, type PromptImage, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';
import type { Sandbox } from '../src/spawner.js';
import { FakeRelay, quick, sleep, until } from './link-helpers.js';

type Run = (request: RunRequest, machine: Machine) => AsyncIterable<ProviderEvent>;
type Machine = Awaited<ReturnType<typeof machine>>;

async function relay(t: TestContext): Promise<FakeRelay> {
  const fake = await new FakeRelay().listen();
  t.after(() => fake.close());
  return fake;
}

const idle: Run = async function* () { yield { type: 'done' }; };
const aborted = (signal: AbortSignal) => new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }); });
/** Work that only ends when it is stopped. */
const endless: Run = async function* (request) { yield { type: 'session', id: 'held' }; await aborted(request.signal); request.signal.throwIfAborted(); };
const answer: Run = async function* () {
  yield { type: 'session', id: 'session-1' };
  yield { type: 'text', text: 'done there' };
  yield { type: 'usage', usage: { ...emptyUsage(), input: 100, output: 20 } };
  yield { type: 'done' };
};

async function machine(t: TestContext, relayUrl: string, name: string, run: Run = idle, options: { timing?: Partial<RemoteTiming>; budget?: object; env?: NodeJS.ProcessEnv; image?: boolean; workers?: number; idle?: number } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quotient-remote-'))), projects = join(root, 'projects'), project = join(projects, 'app');
  mkdirSync(project, { recursive: true }); mkdirSync(join(projects, '.hidden')); symlinkSync(project, join(projects, 'linked'));
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [projects], scratch_root: join(root, 'scratch'), budget: options.budget ?? {}, permissions: { default_mode: 'supervised', approval_timeout_ms: 2000 },
    ...(options.idle ? { workers: { idle_timeout_ms: options.idle } } : {}),
    ...(options.workers ? { orchestrator: { parallelism: { enabled: true, max_workers: options.workers, native_subagents: false } } } : {}) });
  const commands: string[] = [], requests: RunRequest[] = [];
  const sandbox: Sandbox = { create: async () => {}, exec: async (_id, command) => { commands.push(command); return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }; }, stop: async () => {} };
  const self = { run } as { run: Run };
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: options.image ?? false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    run: request => { requests.push(request); return self.run(request, value); },
  };
  const begin = (kept: Store) => { const made = new Orchestrator(config, kept, { claude: provider }, sandbox, 'http://localhost/tools'); made.taskListRequired = false; return made; };
  const engine = begin(store);
  const env = options.env ?? { QUOTIENT_ENVIRONMENT_NAME: name, QUOTIENT_LINK_RELAY_URL: relayUrl };
  const timing: Partial<RemoteTiming> = { poll: 100, retry: 30, lost: 8000, abandoned: 8000, request: 500, describe: 500, link: quick, ...options.timing };
  const directory = join(root, 'state', 'link');
  const remote = engine.remote = new RemoteEnvironments(store, directory, engine, env, timing);
  t.after(async () => { await value.engine.close(); value.engine.remote!.close(); value.store.close(); rmSync(root, { recursive: true, force: true }); });
  const value = {
    self, root, projects, project, store, engine, remote, directory, env, timing, commands, requests, config,
    get address() { return value.remote.view().address!; },
    chats: () => Number(value.store.db.prepare('SELECT COUNT(*) n FROM chats').get()!.n),
    /** The process is gone without a word to anyone, and its database is as it was at that moment. */
    async die() {
      const running = value.store.db.prepare("SELECT id FROM prompts WHERE status='running'").all();
      const runs = value.store.db.prepare('SELECT prompt_id,payload FROM orchestrator_runs').all();
      value.remote.stopRemote = () => {};
      await value.engine.close(); value.remote.close();
      for (const { id } of running) value.store.db.prepare("UPDATE prompts SET status='running' WHERE id=?").run(id!);
      for (const { prompt_id, payload } of runs) value.store.db.prepare('UPDATE orchestrator_runs SET payload=? WHERE prompt_id=?').run(payload!, prompt_id!);
      value.store.close();
    },
    /** Starts again from the same folders. */
    reborn() {
      value.store = new Store(join(root, 'state'));
      value.engine = begin(value.store);
      value.remote = value.engine.remote = new RemoteEnvironments(value.store, directory, value.engine, env, timing);
    },
  };
  return value;
}

const isOpen = (one: Machine, other: Machine) => one.remote.view().environments.some(peer => peer.address === other.address && peer.open);
async function pair(fake: FakeRelay, inviter: Machine, other: Machine): Promise<void> {
  await inviter.remote.apply({ action: 'enable', enabled: true });
  const view = await inviter.remote.apply({ action: 'invite' });
  await until(() => fake.clients.get(view.address!)?.invite, 'the invitation to arrive');
  await other.remote.apply({ action: 'accept', link: view.invitation!.link! });
  await until(() => isOpen(inviter, other) && isOpen(other, inviter), 'an open channel');
}
async function paired(t: TestContext, run: Run, options: Parameters<typeof machine>[4] = {}, callerOptions: Parameters<typeof machine>[4] = {}) {
  const fake = await relay(t);
  const a = await machine(t, fake.url, 'Alice', idle, callerOptions), b = await machine(t, fake.url, 'Bob', run, options);
  await pair(fake, a, b);
  return { fake, a, b };
}
const allow = (host: Machine, caller: Machine, allowed = true) => host.remote.apply({ action: 'allow_work', address: caller.address, allowed });
const spec = (over: object = {}) => ({ task: randomUUID(), project: null, model: 'claude-sonnet', title: 'Task', brief: 'do it', ...over });
const start = async (caller: Machine, host: Machine, over: object = {}) => {
  const value = spec(over);
  await caller.remote.request(host.address, 'start', value);
  return value.task;
};
const status = (caller: Machine, host: Machine, task: string) => caller.remote.status(host.address, task, 0, AbortSignal.timeout(3000));
async function finished(caller: Machine, host: Machine, task: string) {
  for (;;) {
    const report = await status(caller, host, task);
    if (report.status !== 'running') return report;
    await sleep(10);
  }
}

/** Runs one turn of an orchestrator chat on the caller, approving what it asks for. */
async function orchestrate(a: Machine, work: (request: RunRequest, tool: (name: string, args: object) => Promise<any>) => Promise<void>, allowed = true,
  { chat = a.store.createChat(a.project, orchestratorSelection), images = [] as PromptImage[], omitted = 0 } = {}) {
  const events: Event[] = [];
  let failure: unknown;
  a.self.run = async function* (request) {
    try { await work(request, (name, args) => a.engine.tool(request.mcpToken, name, args)); } catch (error) { failure = error; }
    yield { type: 'done' };
  };
  const result = await a.engine.turn(chat.id, 'please use the other computer', event => {
    events.push(event);
    if (event.type === 'approval_required') queueMicrotask(() => a.engine.approve(chat.id, event.id as string, allowed));
  }, undefined, 'general', undefined, undefined, false, undefined, { images, omitted });
  if (failure) throw failure;
  return { chat, events, status: result };
}

test('a worker runs on the paired environment: approval once, progress, report, a question afterwards and a stop', async t => {
  const prompts: string[] = [], efforts: (string | undefined)[] = [];
  const { a, b } = await paired(t, async function* (request, self) {
    assert.equal(request.role, 'worker');
    assert.deepEqual(request.toolNames, [...remoteTools, '-request_network']);
    efforts.push(request.effort);
    prompts.push(request.prompt);
    yield { type: 'session', id: 'session-1' };
    if (request.prompt.includes('Answer this question')) {
      assert.equal(request.sessionId, 'session-1');
      yield { type: 'text', text: 'the answer' }; yield { type: 'done' }; return;
    }
    if (request.prompt.includes('wait until stopped')) { await aborted(request.signal); request.signal.throwIfAborted(); }
    await self.engine.tool(request.mcpToken, 'report_progress', { step: 'testing', done: 'edited', next: 'verify' });
    // Sandboxed commands and edits run without asking, although this machine is supervised.
    await self.engine.tool(request.mcpToken, 'exec', { command: 'npm test' });
    await self.engine.nativeTool(request.mcpToken, { phase: 'before', id: 'w1', name: 'Write', path: 'out.txt' });
    await self.engine.nativeTool(request.mcpToken, { phase: 'after', id: 'w1', name: 'Write', path: 'out.txt' });
    for (const name of ['github', 'install_packages', 'request_network', 'publish_artifact', 'remember', 'get_usage', 'request_budget', 'start_worker']) {
      await assert.rejects(self.engine.tool(request.mcpToken, name, {}), /unavailable/, name);
    }
    yield { type: 'text', text: 'report from there' };
    yield { type: 'usage', usage: { ...emptyUsage(), input: 1000, output: 200 } };
    yield { type: 'done' };
  });
  await allow(b, a);
  let first!: { id: string };
  const turn = await orchestrate(a, async (request, tool) => {
    for (const name of environmentTools) assert.ok(request.toolNames!.includes(name), name);
    assert.ok(!request.instructions.includes('Bob'), 'no environment state in the system instructions');
    const [peer] = (await tool('list_environments', {})).environments;
    assert.equal(peer.name, 'Bob');
    assert.equal(peer.acceptsWork, true);
    assert.deepEqual(peer.projects, [{ path: b.project, name: 'app' }]);
    assert.ok(peer.models.some((model: { id: string }) => model.id === 'claude-sonnet'));
    const args = { environment: 'Bob', project: b.project, model: 'claude-sonnet', title: 'Test there', task: 'implement and test', context: 'file x', effort: 'medium' };
    first = await tool('start_remote_worker', args);
    const done = await tool('wait_worker', { id: first.id });
    assert.equal(done.status, 'ok');
    assert.equal(done.summary, 'report from there');
    assert.deepEqual([done.step, done.done, done.next], ['testing', 'edited', 'verify']);
    assert.equal(done.tokens, 1200);
    assert.deepEqual(done.changedFiles, ['out.txt']);
    assert.equal(done.environment, 'Bob');
    assert.match(done.report_source, /another environment/);

    await tool('ask_worker', { id: first.id, question: 'why?' });
    const answered = await tool('wait_worker', { id: first.id });
    assert.equal(answered.status, 'ok');
    assert.equal(answered.summary, 'the answer');

    const second = await tool('start_remote_worker', { ...args, environment: b.address, project: null, task: 'wait until stopped' });
    await until(() => prompts.length === 3, 'the second task to start');
    assert.equal((await tool('stop_worker', { id: second.id })).status, 'cancelled');
    await until(() => b.remote.view().tasks[0]!.status === 'cancelled', 'the stop to arrive');
    await assert.rejects(tool('start_remote_worker', { ...args, model: 'nope' }), /does not offer/);
  });
  assert.equal(turn.status, 'ok');

  const asked = turn.events.filter(event => event.type === 'approval_required');
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.detail, { operation: 'start_remote_worker', detail: { environment: 'Bob', project: b.project, model: 'sonnet', task: 'implement and test' } });
  const started = turn.events.find(event => event.type === 'worker_started')!;
  assert.equal(started.model_name, 'sonnet · Bob');
  assert.equal((started.brief as { task: string }).task, 'implement and test');
  assert.ok(turn.events.some(event => event.type === 'progress' && event.step === 'testing'));
  assert.ok((turn.events.findLast(event => event.type === 'done')!.tokens as number) >= 1200);
  // The other environment records the calls; this one only counts the tokens.
  assert.equal(a.store.db.prepare("SELECT COUNT(*) n FROM conversations WHERE role='worker'").get()!.n, 0);
  assert.ok(Number(b.store.db.prepare("SELECT COUNT(*) n FROM conversations WHERE role='worker'").get()!.n) >= 3);
  assert.deepEqual(b.commands, ['npm test']);
  // Both calls of the first worker, and the second worker, carry the effort to the other environment.
  assert.deepEqual(efforts, ['medium', 'medium', 'medium']);
  assert.equal(b.store.db.prepare('SELECT COUNT(*) n FROM approvals').get()!.n, 0);
  assert.match(prompts[0]!, /^YOUR TASK:\nimplement and test[\s\S]*please use the other computer/);
  assert.equal(prompts[1], 'Answer this question about your work:\nwhy?');
  assert.deepEqual(b.remote.view().tasks.map(task => [task.status, task.project, task.environment]), [['cancelled', null, 'Alice'], ['ok', b.project, 'Alice']]);
});

test('a refused approval sends nothing', async t => {
  const { a, b } = await paired(t, answer);
  await allow(b, a);
  await orchestrate(a, async (_request, tool) => {
    await assert.rejects(tool('start_remote_worker', { environment: 'Bob', project: null, model: 'claude-sonnet', task: 'x', context: '' }), /Approval denied/);
  }, false);
  assert.equal(b.chats(), 0);
});

test('work is refused without consent, and turning it off cancels what runs', async t => {
  const { a, b } = await paired(t, endless);
  const offer = await a.remote.describe(b.address);
  assert.deepEqual([offer.acceptsWork, offer.projects, offer.models], [false, [], []]);
  await assert.rejects(start(a, b), /does not accept work/);
  await orchestrate(a, async (_request, tool) => {
    await assert.rejects(tool('start_remote_worker', { environment: 'Bob', project: null, model: 'claude-sonnet', task: 'x', context: '' }), /does not accept work/);
  });
  assert.equal(b.chats(), 0);

  await allow(b, a);
  const task = await start(a, b);
  await until(() => b.requests.length === 1);
  await allow(b, a, false);
  assert.equal((await finished(a, b, task)).status, 'cancelled');
  await assert.rejects(a.remote.request(b.address, 'message', { task, id: randomUUID(), kind: 'question', text: 'more?' }), /does not accept work/);
});

test('a running worker follows the refusal to the orchestrator', async t => {
  const { a, b } = await paired(t, endless);
  await allow(b, a);
  await orchestrate(a, async (_request, tool) => {
    const worker = await tool('start_remote_worker', { environment: 'Bob', project: null, model: 'claude-sonnet', task: 'x', context: '' });
    await until(() => b.requests.length === 1);
    await allow(b, a, false);
    assert.equal((await tool('wait_worker', { id: worker.id })).status, 'cancelled');
  });
});

test('paths outside the projects, unknown models and the orchestrator selection are refused', async t => {
  const { a, b } = await paired(t, answer);
  await allow(b, a);
  await assert.rejects(start(a, b, { project: b.root }), /./);
  await assert.rejects(start(a, b, { model: orchestratorSelection }), /./);
  await assert.rejects(start(a, b, { model: 'nope' }), /./);
  assert.equal(b.chats(), 0);
  assert.deepEqual(b.remote.view().tasks, []);
});

test('a task belongs to the environment that started it', async t => {
  const { fake, a, b } = await paired(t, endless);
  const c = await machine(t, fake.url, 'Carol');
  await c.remote.apply({ action: 'enable', enabled: true });
  const view = await b.remote.apply({ action: 'invite' });
  await until(() => fake.clients.get(b.address)?.invite);
  await c.remote.apply({ action: 'accept', link: view.invitation!.link! });
  await until(() => isOpen(b, c) && isOpen(c, b));
  await allow(b, a); await allow(b, c);
  const task = await start(a, b);
  await assert.rejects(c.remote.status(b.address, task, 0, AbortSignal.timeout(3000)), /Unknown task/);
  await assert.rejects(c.remote.request(b.address, 'stop', { task }), /Unknown task/);
  await assert.rejects(c.remote.request(b.address, 'message', { task, id: randomUUID(), kind: 'redirect', text: 'x' }), /Unknown task/);
  assert.equal((await status(a, b, task)).status, 'running');
});

test('a start is idempotent, ten tasks run at a time, and a message is delivered once', async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { a, b } = await paired(t, async function* (request) {
    yield { type: 'session', id: 's' };
    await Promise.race([held, aborted(request.signal)]);
    request.signal.throwIfAborted();
    yield { type: 'text', text: request.prompt };
    yield { type: 'done' };
  });
  await allow(b, a);
  const value = spec();
  await Promise.all([a.remote.request(b.address, 'start', value), a.remote.request(b.address, 'start', value)]);
  await a.remote.request(b.address, 'start', value);
  assert.equal(b.chats(), 1);
  for (let more = 1; more < 10; more++) await start(a, b);
  await assert.rejects(start(a, b), (error: Error) => error instanceof RemoteFull && /Only 10 tasks/.test(error.message));
  const message = { task: value.task, id: randomUUID(), kind: 'redirect', text: 'other way' };
  await a.remote.request(b.address, 'message', message);
  await a.remote.request(b.address, 'message', message);
  release();
  const report = await finished(a, b, value.task);
  assert.equal(report.status, 'ok');
  assert.match(report.summary, /Redirect your remaining work:\nother way$/);
  assert.equal(b.requests.filter(request => request.prompt.includes('other way')).length, 1);
  // Finished, so there is room again, and a message starts another turn in the same chat.
  await a.remote.request(b.address, 'message', { ...message, id: randomUUID(), text: 'again' });
  assert.match((await finished(a, b, value.task)).summary, /again$/);
  assert.equal(b.chats(), 10);
});

test('a task never waits for a budget approval', async t => {
  const { a, b } = await paired(t, async function* (request, self) {
    yield { type: 'session', id: 's' };
    await self.engine.tool(request.mcpToken, 'exec', { command: 'one' });
    await self.engine.tool(request.mcpToken, 'exec', { command: 'two' });
    yield { type: 'done' };
  }, { budget: { max_tool_calls: 1 } });
  await allow(b, a);
  const report = await finished(a, b, await start(a, b, { sandboxApprovals: true }));
  assert.equal(report.status, 'budget_exhausted');
  assert.match(report.error!, /Remote task .*budget exhausted/);
  assert.deepEqual(b.commands, ['one']);
  assert.equal(b.store.db.prepare('SELECT COUNT(*) n FROM approvals').get()!.n, 0);
  assert.equal(b.remote.view().tasks[0]!.status, 'error');
});

test('malformed, oversized and unknown messages are dropped or refused, and the channel stays usable', async t => {
  const { a, b } = await paired(t, endless);
  const link = (a.remote as any).link, replies: any[] = [];
  link.on('message', (_from: string, data: Buffer) => { try { replies.push(JSON.parse(data.subarray(1).toString())); } catch { /* part of a longer message */ } });
  const send = (flag: number, body: string | Buffer) => link.send(b.address, Buffer.concat([Buffer.from([flag]), Buffer.from(body)])) as Promise<void>;
  const request = (method: string, params: unknown, id = randomUUID()) => JSON.stringify({ v: 1, type: 'request', id, method, params });
  await send(1, 'not json');
  await send(7, request('describe', {}));
  await send(1, JSON.stringify({ v: 2, type: 'request', id: randomUUID(), method: 'describe', params: {} }));
  await send(1, JSON.stringify({ v: 1, type: 'event' }));
  await send(1, JSON.stringify({ v: 1, type: 'response', id: randomUUID(), ok: true }));
  await send(1, request('describe', {}, 'not a uuid' as ReturnType<typeof randomUUID>));
  // Over 1 MiB in pieces, ending in what would be a valid request.
  for (let index = 0; index < 20; index++) await send(0, Buffer.alloc(60_000, ' '));
  await send(1, request('describe', {}));
  const unknown = randomUUID(), invalid = randomUUID(), proto = randomUUID(), pieces = randomUUID();
  await send(1, request('shell', {}, unknown));
  await send(1, request('toString', {}, proto));
  await send(1, request('start', { task: 'x' }, invalid));
  const split = request('describe', {}, pieces);
  await send(0, split.slice(0, 10)); await send(1, split.slice(10));
  await until(() => replies.length >= 4, 'the replies');
  await sleep(50);
  assert.deepEqual(replies.map(reply => [reply.id, reply.ok, reply.error]).sort(), [
    [unknown, false, 'Unknown method'], [proto, false, 'Unknown method'], [invalid, false, 'Invalid request'], [pieces, true, undefined],
  ].sort());
  assert.equal((await a.remote.describe(b.address)).name, 'Bob');

  // What comes back is checked as strictly.
  const host = (b.remote as any).host;
  host.describeForRemote = async () => ({ projects: [], models: [{ id: 'x', name: 'x', provider: 'other' }] });
  await allow(b, a);
  await assert.rejects(a.remote.describe(b.address), /malformed description/);
});

test('a lost channel is shown and waited out; the report arrives after it returns', async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { fake, a, b } = await paired(t, async function* (request) {
    yield { type: 'session', id: 's' };
    await Promise.race([held, aborted(request.signal)]);
    yield { type: 'text', text: 'survived' };
    yield { type: 'done' };
  });
  await allow(b, a);
  const turn = await orchestrate(a, async (_request, tool) => {
    const worker = await tool('start_remote_worker', { environment: 'Bob', project: null, model: 'claude-sonnet', task: 'x', context: '' });
    await until(() => b.requests.length === 1);
    fake.intercept = () => [];
    fake.kick(b.address, 1001);
    await until(() => /unreachable/.test(String((a.engine as any).turns.values().next().value.workers.get(worker.id).snapshot.step)), 'the step to say so', 8000);
    release();
    fake.intercept = message => [message];
    const done = await tool('wait_worker', { id: worker.id });
    assert.equal(done.status, 'ok');
    assert.equal(done.summary, 'survived');
  });
  assert.ok(turn.events.some(event => event.type === 'progress' && /Bob is unreachable/.test(String(event.step))));
  assert.equal(b.chats(), 1);
});

test('without contact the caller gives up and says the work may still run', async t => {
  const { fake, a, b } = await paired(t, endless, {}, { timing: { lost: 500, request: 100 } });
  await allow(b, a);
  await orchestrate(a, async (_request, tool) => {
    const worker = await tool('start_remote_worker', { environment: 'Bob', project: null, model: 'claude-sonnet', task: 'x', context: '' });
    await until(() => b.requests.length === 1);
    fake.intercept = () => [];
    const done = await tool('wait_worker', { id: worker.id });
    assert.equal(done.status, 'error');
    assert.match(done.error, /may still be running there/);
  });
});

test('a task nobody asks about is cancelled', async t => {
  const { a, b } = await paired(t, endless, { timing: { abandoned: 200 } });
  await allow(b, a);
  await start(a, b);
  await until(() => b.remote.view().tasks[0]!.status === 'cancelled', 'the task to be cancelled');
});

test('the tool server passes on every tool a chat with a paired environment is offered', async t => {
  const fake = await relay(t);
  const a = await machine(t, fake.url, 'Alice'), b = await machine(t, fake.url, 'Bob');
  await pair(fake, a, b);
  let names: string[] = [];
  await orchestrate(a, async request => { names = [...request.toolNames!]; });
  for (const name of environmentTools) assert.ok(names.includes(name), name);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/mcp.js', import.meta.url))],
    env: { QUOTIENT_MCP_URL: 'http://127.0.0.1:9', QUOTIENT_MCP_TOKEN: 'token', QUOTIENT_MCP_ROLE: 'orchestrator', QUOTIENT_MCP_TOOLS: names.join(',') } }));
  t.after(() => client.close());
  const served = (await client.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(served.sort(), names.filter(name => !name.startsWith('-')).sort());
});

test('the environment tools need the link on and an environment paired', async t => {
  const fake = await relay(t);
  const a = await machine(t, fake.url, 'Alice'), b = await machine(t, fake.url, 'Bob');
  const offered = async () => {
    let names: string[] = [];
    await orchestrate(a, async request => { names = [...request.toolNames!]; });
    return environmentTools.filter(name => names.includes(name));
  };
  assert.deepEqual(await offered(), []);
  await a.remote.apply({ action: 'enable', enabled: true });
  assert.deepEqual(await offered(), []);
  await pair(fake, a, b);
  assert.deepEqual(await offered(), environmentTools);
  await a.remote.apply({ action: 'enable', enabled: false });
  assert.deepEqual(await offered(), []);
  await orchestrate(a, async (_request, tool) => { await assert.rejects(tool('list_environments', {}), /unavailable/); });
});

test('turning the link off, or forgetting an environment, cancels tasks both ways', async t => {
  const { a, b } = await paired(t, endless);
  await allow(b, a);
  await orchestrate(a, async (_request, tool) => {
    const worker = await tool('start_remote_worker', { environment: 'Bob', project: null, model: 'claude-sonnet', task: 'x', context: '' });
    await until(() => b.requests.length === 1);
    await a.remote.apply({ action: 'enable', enabled: false });
    const done = await tool('wait_worker', { id: worker.id });
    assert.equal(done.status, 'cancelled');
    assert.match(done.error, /turned off/);
    await until(() => b.remote.view().tasks[0]!.status === 'cancelled', 'the stop to arrive');
  });
  await a.remote.apply({ action: 'enable', enabled: true });
  await until(() => isOpen(a, b) && isOpen(b, a));
  await start(a, b);
  const view = await b.remote.apply({ action: 'forget', address: a.address });
  assert.deepEqual(view.environments, []);
  await until(() => b.remote.view().tasks[0]!.status === 'cancelled', 'the task to be cancelled');
  assert.equal(view.tasks[0]!.environment, 'Forgotten environment');
});

test('the settings are read and changed over HTTP', async t => {
  const fake = await relay(t);
  const unset = { QUOTIENT_ENVIRONMENT_NAME: '', QUOTIENT_LINK_RELAY_URL: '' };
  const a = await machine(t, fake.url, 'Alice', idle, { env: unset }), b = await machine(t, fake.url, 'Bob', endless);
  const server = apiServer(a.engine, 'secret');
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/settings/environments`;
  const call = async (body?: object, token = 'secret') => {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    if (response.status !== 401) assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, body: await response.json() as any };
  };
  const ok = async (body?: object) => { const result = await call(body); assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body; };

  assert.equal((await call(undefined, 'wrong')).status, 401);
  assert.deepEqual(await ok(), { enabled: false, name: 'Quotient', relay: null, address: null, relays: [], invitation: null, environments: [], tasks: [] });
  assert.equal((await call({ action: 'invite' })).status, 409);
  assert.equal((await call({ action: 'nothing' })).status, 400);
  assert.equal((await call({ action: 'reconnect', extra: 1 })).status, 400);
  assert.equal((await call({ action: 'configure', name: '  ' })).status, 400);
  assert.equal((await call({ action: 'configure', relay: 'http://example.com' })).status, 400);
  assert.equal((await ok({ action: 'enable', enabled: true })).enabled, true);
  // On without a relay: it can accept, not invite.
  const noRelay = await call({ action: 'invite' });
  assert.equal(noRelay.status, 409);
  assert.match(noRelay.body.error, /relay/);
  const configured = await ok({ action: 'configure', name: ' My PC ', relay: fake.url });
  assert.deepEqual([configured.name, configured.relay], ['My PC', fake.url]);

  const invited = await ok({ action: 'invite' });
  assert.match(invited.invitation.link, /^quotient-link:/);
  assert.ok(invited.invitation.expiresAt > Date.now());
  assert.deepEqual(Object.keys((await ok()).invitation), ['expiresAt']);
  assert.equal((await ok({ action: 'cancel_invitation' })).invitation, null);

  await ok({ action: 'enable', enabled: false });
  assert.equal((await call({ action: 'accept', link: 'quotient-link:nonsense' })).status, 400);
  assert.equal((await ok()).enabled, false, 'a failed accept turns it off again');
  await b.remote.apply({ action: 'enable', enabled: true });
  const theirs = await b.remote.apply({ action: 'invite' });
  await until(() => fake.clients.get(b.address)?.invite);
  const accepted = await ok({ action: 'accept', link: theirs.invitation!.link });
  assert.equal(accepted.enabled, true);
  assert.deepEqual(accepted.environments.map((peer: any) => [peer.name, peer.relay, peer.allowWork]), [['Bob', fake.url, false]]);
  await until(() => isOpen(a, b) && isOpen(b, a));
  const open = await ok();
  assert.deepEqual(open.relays, [{ relay: fake.url, state: 'ready' }]);
  assert.deepEqual([open.environments[0].online, open.environments[0].open], [true, true]);

  const address = b.address;
  assert.equal((await ok({ action: 'allow_work', address, allowed: true })).environments[0].allowWork, true);
  assert.equal((await call({ action: 'allow_work', address: 'nobody', allowed: true })).status, 404);
  await ok({ action: 'reconnect' });
  await until(() => isOpen(a, b) && isOpen(b, a));
  await start(b, a);
  const [task] = (await ok()).tasks;
  assert.deepEqual([task.address, task.environment, task.title, task.project, task.model, task.status, task.finishedAt], [address, 'Bob', 'Task', null, 'claude-sonnet', 'running', null]);
  assert.equal((await call({ action: 'stop_task', id: 'nothing' })).status, 404);
  await ok({ action: 'stop_task', id: task.id });
  await until(() => a.remote.view().tasks[0]!.status === 'cancelled' && a.remote.view().tasks[0]!.finishedAt, 'the task to stop');

  // Saved settings and pairings survive a restart and win over the environment variables.
  a.remote.close();
  const again = a.engine.remote = new RemoteEnvironments(a.store, a.directory, a.engine, { QUOTIENT_ENVIRONMENT_NAME: 'Other' }, a.timing);
  assert.deepEqual([again.view().enabled, again.view().name, again.view().environments[0]!.allowWork], [true, 'My PC', true]);
  assert.deepEqual((await ok({ action: 'forget', address })).environments, []);
  assert.equal((await call({ action: 'forget', address })).status, 404);
});

test('settings are kept while off, and pairing again withdraws consent', async t => {
  const { fake, a, b } = await paired(t, answer);
  await allow(b, a);
  // Pairing again, in either direction, starts without consent.
  await pair(fake, a, b);
  await until(() => !b.remote.view().environments[0]!.allowWork, 'consent to be withdrawn');
  await allow(b, a);
  const address = a.address;
  const off = await b.remote.apply({ action: 'enable', enabled: false });
  assert.equal(off.address, null);
  assert.deepEqual(off.environments.map(peer => [peer.address, peer.online, peer.open, peer.allowWork]), [[address, false, false, true]]);
  const forgotten = await b.remote.apply({ action: 'forget', address });
  assert.deepEqual(forgotten.environments, []);
  assert.deepEqual((await b.remote.apply({ action: 'enable', enabled: true })).environments, []);
});

/** A PNG as far as its first bytes go, with `length` base64 characters. */
const png = (length = 64): PromptImage => ({ mimeType: 'image/png', data: Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(length / 4 * 3 - 8)]).toString('base64') });
const uploads = (host: Machine): number => (host.remote as any).uploads.size;
const startArgs = { environment: 'Bob', project: null, model: 'claude-sonnet', task: 'look', context: '' };
const remoteRun = async (tool: (name: string, args: object) => Promise<any>) => {
  const worker = await tool('start_remote_worker', startArgs);
  assert.equal((await tool('wait_worker', { id: worker.id })).status, 'ok');
  return worker;
};
const approvals = (events: Event[]) => events.filter(event => event.type === 'approval_required').map(event => (event.detail as { detail: { images?: number } }).detail.images);

test('attached images reach a remote worker intact, and sending them is approved on its own', async t => {
  const { a, b } = await paired(t, answer, { image: true });
  await allow(b, a);
  const first = await orchestrate(a, async (_request, tool) => { await remoteRun(tool); });
  assert.deepEqual(approvals(first.events), [undefined]);
  assert.equal(b.requests[0]!.images, undefined);

  // Together far over what one link message holds.
  const images = [png(imageLimits.each), png(imageLimits.each), { mimeType: 'image/jpeg' as const, data: Buffer.from('ffd8ffe000104a46', 'hex').toString('base64') }];
  const second = await orchestrate(a, async (_request, tool) => {
    const worker = await remoteRun(tool);
    assert.equal(worker.images_not_sent, undefined);
    await tool('ask_worker', { id: worker.id, question: 'and?' });
    await tool('wait_worker', { id: worker.id });
    await remoteRun(tool);
  }, true, { chat: first.chat, images, omitted: 1 });
  // Asked again although the chat already had an approval without images, and only once.
  assert.deepEqual(approvals(second.events), [3]);
  const [, work, question, again] = b.requests;
  assert.deepEqual(work!.images, images);
  assert.match(work!.prompt, /3 attached image\(s\) are included/);
  assert.match(work!.prompt, /1 attached image\(s\) were not delivered: over the size/);
  // The resumed session already holds them.
  assert.equal(question!.images, undefined);
  assert.deepEqual(again!.images, images);
  assert.equal(uploads(b), 0);

  const third = await orchestrate(a, async (_request, tool) => { await remoteRun(tool); }, true, { chat: first.chat });
  assert.deepEqual(approvals(third.events), [], 'an approval with images covers work without them');
});

test('a remote model without vision is told that images were left out', async t => {
  const { a, b } = await paired(t, answer);
  await allow(b, a);
  await orchestrate(a, async (_request, tool) => { await remoteRun(tool); }, true, { images: [png()] });
  assert.equal(b.requests[0]!.images, undefined);
  assert.match(b.requests[0]!.prompt, /1 attached image\(s\) were not delivered because this model cannot read images/);
});

test('an older environment gets the work without the images, and the result says so', async t => {
  const { a, b } = await paired(t, answer, { image: true });
  await allow(b, a);
  const host = b.remote as any, serve = host.serve.bind(host), methods: string[] = [];
  host.serve = async (address: string, method: string, params: object) => {
    methods.push(method);
    if (method === 'start') {
      // The older start schema drops the new capability before handling the request.
      const { sandboxApprovals, activity, ...old } = params as { sandboxApprovals?: boolean; activity?: boolean };
      assert.equal(sandboxApprovals, true);
      assert.equal(activity, true);
      assert.deepEqual(Object.keys(old).sort(), ['brief', 'model', 'project', 'task', 'title']);
      params = old;
    }
    const result = await serve(address, method, params);
    if (method === 'describe') delete result.images;
    return result;
  };
  const turn = await orchestrate(a, async (_request, tool) => {
    assert.match((await remoteRun(tool)).images_not_sent, /2 attached image\(s\) were not sent: Bob runs a version/);
  }, true, { images: [png(), png()] });
  assert.deepEqual(approvals(turn.events), [undefined]);
  assert.ok(!methods.includes('image'));
  assert.equal(b.requests[0]!.images, undefined);
  assert.match(b.requests[0]!.prompt, /2 attached image\(s\) were not sent[^\]]*Do not guess/);
});

/** The user attaches an image once the remote worker has finished, and the orchestrator asks it about it. */
async function imageLater(a: Machine, image: PromptImage, ask: (result: any) => void) {
  const chat = a.store.createChat(a.project, orchestratorSelection);
  let calls = 0, id = '';
  return await orchestrate(a, async (_request, tool) => {
    if (++calls === 1) {
      id = (await remoteRun(tool)).id;
      a.engine.steer(chat.id, 'look at this', { images: [image], omitted: 0 });
    } else if (calls === 2) {
      ask(await tool('ask_worker', { id, question: 'see?' }));
      await tool('wait_worker', { id });
    }
  }, true, { chat });
}

test('an image attached later reaches a remote worker with the next message, after its own approval', async t => {
  const { a, b } = await paired(t, answer, { image: true });
  await allow(b, a);
  const image = png(700_000);
  const turn = await imageLater(a, image, result => assert.equal(result.images_sent, 1));
  assert.deepEqual(approvals(turn.events), [undefined, 1]);
  assert.deepEqual(b.requests.map(request => request.images), [undefined, [image]]);
  assert.equal(uploads(b), 0);
});

test('a later image stays behind for a model without vision and for an older environment', async t => {
  const blind = await paired(t, answer);
  await allow(blind.b, blind.a);
  await imageLater(blind.a, png(), result => assert.match(result.images_not_sent, /cannot read images/));
  assert.equal(blind.b.requests[1]!.images, undefined);

  const old = await paired(t, answer, { image: true });
  await allow(old.b, old.a);
  const host = old.b.remote as any, serve = host.serve.bind(host);
  host.serve = async (address: string, method: string, params: object) => {
    const result = await serve(address, method, params);
    if (method === 'describe') delete result.messageImages;
    return result;
  };
  const turn = await imageLater(old.a, png(), result => assert.match(result.images_not_sent, /cannot receive images with a message/));
  assert.deepEqual(approvals(turn.events), [undefined]);
  assert.equal(old.b.requests[1]!.images, undefined);
});

test('a lost answer does not repeat an image or a task', async t => {
  const { a, b } = await paired(t, answer, { image: true });
  await allow(b, a);
  const request = a.remote.request.bind(a.remote), lost = new Set(['image', 'start']);
  a.remote.request = async (...args: Parameters<typeof request>) => {
    const result = await request(...args);
    // The other side did it, but this side never hears so.
    if (lost.delete(args[1])) throw new Error('The other environment did not answer');
    return result;
  };
  const images = [png(700_000), png()];
  await orchestrate(a, async (_request, tool) => { await remoteRun(tool); }, true, { images });
  assert.equal(lost.size, 0);
  assert.equal(b.chats(), 1);
  assert.equal(b.requests.length, 1);
  assert.deepEqual(b.requests[0]!.images, images);
});

test('images are refused from a peer without consent, when invalid or when too large', async t => {
  const { a, b } = await paired(t, answer, { image: true });
  const image = png(), send = (task: string, over: object = {}) => a.remote.request(b.address, 'image', { task, index: 0, offset: 0, size: image.data.length, data: image.data, ...over });
  await assert.rejects(send(randomUUID()), /does not accept work/);
  await allow(b, a);
  await assert.rejects(send(randomUUID(), { size: imageLimits.each + 1 }), /Invalid request/);
  await assert.rejects(send(randomUUID(), { index: imageLimits.count }), /Invalid request/);
  await assert.rejects(send(randomUUID(), { data: '<html>' }), /Invalid request/);
  await assert.rejects(send(randomUUID(), { index: 1 }), /out of order/);
  await assert.rejects(send(randomUUID(), { offset: 4 }), /out of order/);
  await assert.rejects(send(randomUUID(), { size: 4 }), /out of order/);
  assert.equal(uploads(b), 0);

  const startWith = async (data: string, images: string[], size = data.length) => {
    const task = randomUUID();
    if (data) await send(task, { data, size });
    await a.remote.request(b.address, 'start', spec({ task, images }));
  };
  await assert.rejects(startWith(Buffer.from('not an image').toString('base64'), ['image/png']), /not a valid image\/png/);
  await assert.rejects(startWith(image.data, ['image/jpeg']), /not a valid image\/jpeg/);
  // Bits left over after the last byte: never what an encoder writes, whatever the random bytes.
  await assert.rejects(startWith(image.data.slice(0, -3) + 'B==', ['image/png']), /not a valid/);
  await assert.rejects(startWith(image.data, ['image/png'], image.data.length + 4), /incomplete/);
  await assert.rejects(startWith(image.data, ['image/png', 'image/png']), /missing or expired/);
  await assert.rejects(startWith('', ['image/png']), /missing or expired/);
  await assert.rejects(startWith(image.data, ['image/svg+xml']), /Invalid request/);
  assert.equal(b.chats(), 0);
});

test('the total size of uploaded images is bounded', async t => {
  const { a, b } = await paired(t, answer);
  await allow(b, a);
  const task = randomUUID(), data = 'A'.repeat(256 * 1024);
  const send = (index: number, offset: number, size: number) => a.remote.request(b.address, 'image', { task, index, offset, size, data: data.slice(0, Math.min(data.length, size - offset)) });
  // Four images of the largest size make the total; one more does not fit.
  for (let index = 0; index < 4; index++) for (let offset = 0; offset < imageLimits.each; offset += data.length) await send(index, offset, imageLimits.each);
  await assert.rejects(send(4, 0, 4), /too large together/);
});

test('unfinished uploads are bounded and cleaned up', async t => {
  const { a, b } = await paired(t, endless, { timing: { abandoned: 300 } });
  await allow(b, a);
  const image = png(), send = (task = randomUUID()) => a.remote.request(b.address, 'image', { task, index: 0, offset: 0, size: image.data.length + 4, data: image.data }).then(() => task);
  const first = await send();
  for (let more = 1; more < 4; more++) await send();
  await assert.rejects(send(), (error: Error) => error instanceof RemoteFull && /Too many images/.test(error.message));
  await a.remote.request(b.address, 'stop', { task: first });
  assert.equal(uploads(b), 3);
  await until(() => uploads(b) === 0, 'the abandoned upload to go');
  await send();
  await allow(b, a, false);
  assert.equal(uploads(b), 0);

  await allow(b, a);
  // Starting this many takes longer than the short time above, and none may be given up meanwhile.
  (b.remote as any).timing.abandoned = 60_000;
  // A task whose images are arriving has a place, beside the running ones.
  for (let running = 0; running < 9; running++) await start(a, b);
  await send();
  await assert.rejects(send(), /Only 10 tasks/);
  await assert.rejects(start(a, b), /Only 10 tasks/);
});

const waitingStep = 'Waiting for a free place on Bob';
const waited = (events: Event[]) => events.filter(event => event.type === 'progress' && event.step === waitingStep).length;
/** Fillers only end when stopped; what a worker is given is answered. */
const holding: Run = async function* (request, self) { yield* (request.prompt.includes('YOUR TASK') || request.sessionId ? answer : endless)(request, self); };
/** Takes places on `b` with tasks that no worker follows. */
async function fill(a: Machine, b: Machine, count = 10) {
  const tasks: string[] = [];
  for (let index = 0; index < count; index++) tasks.push(await start(a, b));
  await until(() => b.requests.length >= count, 'the fillers to run');
  return tasks;
}
const free = (a: Machine, b: Machine, task: string) => a.remote.request(b.address, 'stop', { task });
/** Asks about tasks now and then, so that they are not taken for abandoned. */
function keep(t: TestContext, a: Machine, b: Machine, tasks: string[]) {
  const timer = setInterval(() => { for (const task of tasks) void status(a, b, task).catch(() => undefined); }, 200);
  t.after(() => clearInterval(timer));
  return () => clearInterval(timer);
}
const stepOf = (a: Machine, id: string): string => (a.engine as any).turns.values().next().value.workers.get(id).snapshot.step;
const isWaiting = (a: Machine, id: string) => until(() => stepOf(a, id) === waitingStep, 'the worker to wait');
const fast = (a: Machine) => ({ chat: a.store.createChat(a.project, orchestratorSelection, 'project', 'fast') });

test('ten workers of a chat run on the paired environment at once, their images a few pieces at a time', async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const timing = { request: 5000 };
  const { a, b } = await paired(t, async function* (request) {
    yield { type: 'session', id: 's' };
    await Promise.race([held, aborted(request.signal)]);
    request.signal.throwIfAborted();
    yield { type: 'text', text: 'ok' }; yield { type: 'done' };
  }, { image: true, timing }, { workers: 10, budget: { max_delegations: 10 }, timing });
  await allow(b, a);
  const ask = (a.remote as any).ask.bind(a.remote);
  let open = 0, most = 0;
  (a.remote as any).ask = (...args: unknown[]) => {
    const work: Promise<unknown> = ask(...args);
    if (args[1] === 'image') { most = Math.max(most, ++open); void work.finally(() => open--).catch(() => undefined); }
    return work;
  };
  const images = [png(700_000)];
  await orchestrate(a, async (_request, tool) => {
    const workers: string[] = [];
    for (let index = 0; index < 10; index++) workers.push((await tool('start_remote_worker', startArgs)).id);
    await until(() => b.requests.length === 10, 'all ten to run', 20_000);
    release();
    for (const id of workers) {
      // It also returns when another worker ends.
      let done = await tool('wait_worker', { id });
      while (done.status === 'running') done = await tool('wait_worker', { id });
      assert.equal(done.status, 'ok', done.error);
    }
  }, true, { ...fast(a), images });
  for (const request of b.requests) assert.deepEqual(request.images, images);
  assert.ok(most > 1 && most <= 3, `${most} pieces at once`);
  assert.equal(uploads(b), 0);
});

test('a full environment makes the worker wait, and it starts by itself', async t => {
  // Every limit that could end a quiet worker is far shorter than the wait.
  const { a, b } = await paired(t, holding, { image: true }, { budget: { timeout_ms: 1000 }, idle: 1000, timing: { lost: 700 } });
  await allow(b, a);
  const image = png(700_000);
  const [first] = await fill(a, b);
  const turn = await orchestrate(a, async (_request, tool) => {
    const worker = await tool('start_remote_worker', startArgs);
    await isWaiting(a, worker.id);
    // Messages wait with it.
    await tool('redirect_worker', { id: worker.id, instruction: 'also this' });
    const done = tool('wait_worker', { id: worker.id });
    await sleep(2500);
    assert.equal(b.requests.length, 10);
    await free(a, b, first!);
    assert.equal((await done).status, 'ok');
    assert.equal((await tool('wait_worker', { id: worker.id })).summary, 'done there');
  }, true, { images: [image] });
  assert.equal(turn.status, 'ok');
  assert.deepEqual(b.requests[10]!.images, [image]);
  assert.equal(waited(turn.events), 1, 'said once, not on every try');
  assert.ok(!turn.events.some(event => event.type === 'worker_alert'), 'it did not look idle');
  assert.equal(turn.events.filter(event => event.type === 'worker_message_delivered').length, 1);
  assert.equal(b.requests.length, 12);
  assert.match(b.requests.at(-1)!.prompt, /also this/);
});

test('an environment without the full flag, as older ones, makes the worker wait too', async t => {
  const { a, b } = await paired(t, answer, { image: true });
  await allow(b, a);
  const host = b.remote as any, serve = host.serve.bind(host);
  let full = true, refused = 0;
  host.serve = async (address: string, method: string, params: any) => {
    if (method === 'start' && full) {
      // An older environment used up the images before it counted its tasks.
      host.uploads.delete(`${address}\0${params.task}`);
      refused++;
      throw new Error('Only 2 tasks of one environment run at a time');
    }
    return serve(address, method, params);
  };
  const images = [png(700_000), png()];
  const turn = await orchestrate(a, async (_request, tool) => {
    const worker = await tool('start_remote_worker', startArgs);
    await isWaiting(a, worker.id);
    await until(() => refused > 3, 'more tries');
    full = false;
    assert.equal((await tool('wait_worker', { id: worker.id })).status, 'ok');
  }, true, { images });
  assert.equal(waited(turn.events), 1);
  assert.deepEqual(b.requests[0]!.images, images);
});

test('other refusals still fail at once', async t => {
  const { a, b } = await paired(t, answer);
  await allow(b, a);
  const host = b.remote as any, serve = host.serve.bind(host);
  let starts = 0;
  host.serve = async (address: string, method: string, params: object) => {
    if (method === 'start') { starts++; throw new Error('claude is not logged in'); }
    return serve(address, method, params);
  };
  const turn = await orchestrate(a, async (_request, tool) => {
    const done = await tool('wait_worker', { id: (await tool('start_remote_worker', startArgs)).id });
    assert.equal(done.status, 'error');
    assert.match(done.error, /not logged in/);
  });
  assert.equal(starts, 1);
  assert.equal(waited(turn.events), 0);
});

test('a worker that waits can be stopped, and its turn cancelled or the computer forgotten, and nothing stays on the other side', async t => {
  const { a, b } = await paired(t, holding, { image: true }, { workers: 3 });
  await allow(b, a);
  await fill(a, b);
  const tasks = () => (b.remote as any).tasks.size as number;
  await orchestrate(a, async (_request, tool) => {
    const worker = await tool('start_remote_worker', startArgs);
    await isWaiting(a, worker.id);
    assert.equal((await tool('stop_worker', { id: worker.id })).status, 'cancelled');
  }, true, { images: [png()] });
  assert.equal(uploads(b), 0);

  const chat = a.store.createChat(a.project, orchestratorSelection);
  await orchestrate(a, async (_request, tool) => {
    await isWaiting(a, (await tool('start_remote_worker', startArgs)).id);
    a.engine.stop(chat.id);
  }, true, { chat });

  await orchestrate(a, async (_request, tool) => {
    const worker = await tool('start_remote_worker', startArgs);
    await isWaiting(a, worker.id);
    await a.remote.apply({ action: 'forget', address: b.address });
    const done = await tool('wait_worker', { id: worker.id });
    assert.equal(done.status, 'cancelled');
    assert.match(done.error, /forgotten/);
  });
  // A place that comes free now is not taken.
  const [held] = b.remote.view().tasks.filter(entry => entry.status === 'running');
  await b.remote.apply({ action: 'stop_task', id: held!.id });
  await sleep(200);
  assert.equal(tasks(), 10);
  assert.equal(uploads(b), 0);
});

test('a follow-up message to a finished worker waits for a place, and its image stays there meanwhile', async t => {
  const timing = { abandoned: 1000, request: 5000 };
  const { a, b } = await paired(t, holding, { image: true, timing }, { timing });
  await allow(b, a);
  const image = png(700_000), chat = a.store.createChat(a.project, orchestratorSelection);
  let calls = 0, id = '';
  const turn = await orchestrate(a, async (_request, tool) => {
    if (++calls === 1) {
      id = (await remoteRun(tool)).id;
      a.engine.steer(chat.id, 'look at this', { images: [image], omitted: 0 });
    } else if (calls === 2) {
      const tasks: string[] = [];
      for (let index = 0; index < 10; index++) tasks.push(await start(a, b));
      const stop = keep(t, a, b, tasks);
      await tool('ask_worker', { id, question: 'see?' });
      await isWaiting(a, id);
      // Longer than an upload is kept unless it is used.
      await sleep(2500);
      assert.equal(uploads(b), 1);
      await free(a, b, tasks.pop()!);
      assert.equal((await tool('wait_worker', { id })).status, 'ok');
      assert.deepEqual(b.requests.at(-1)!.images, [image]);

      tasks.push(await start(a, b));
      a.engine.steer(chat.id, 'and this', { images: [png()], omitted: 0 });
      stop(); keep(t, a, b, tasks);
    } else if (calls === 3) {
      await tool('ask_worker', { id, question: 'and now?' });
      await isWaiting(a, id);
      assert.equal(uploads(b), 1);
      assert.equal((await tool('stop_worker', { id })).status, 'cancelled');
      await until(() => uploads(b) === 0, 'the images of the message to go');
    }
  }, true, { chat });
  assert.equal(turn.status, 'ok');
  assert.equal(calls, 3);
});

test('images waiting for a place leave room for a message to a running task', async t => {
  const { a, b } = await paired(t, async function* (request, self) { yield* (request.prompt.includes('quick-one') ? answer : endless)(request, self); }, { image: true, timing: { request: 5000 } }, { timing: { request: 5000 } });
  await allow(b, a);
  const done: string[] = [];
  for (let index = 0; index < 5; index++) { done.push(await start(a, b, { brief: 'quick-one' })); await finished(a, b, done.at(-1)!); }
  const [running] = await fill(a, b);
  const send = (task: string, message: string) => a.remote.sendImages(b.address, task, [png()], { pieces: 0 }, AbortSignal.timeout(3000), message);
  for (const task of done.slice(0, 4)) await send(task, randomUUID());
  await assert.rejects(send(done[4]!, randomUUID()), /Too many images/);
  const id = randomUUID();
  await send(running!, id);
  await a.remote.request(b.address, 'message', { task: running!, id, kind: 'redirect', text: 'see this', images: ['image/png'] });
  assert.equal(uploads(b), 4);
});

test('after a restart the tasks an interrupted turn followed are stopped, and no others', async t => {
  const { fake, a, b } = await paired(t, endless);
  const c = await machine(t, fake.url, 'Carol');
  await pair(fake, b, c);
  await allow(b, a); await allow(b, c);
  const address = a.address, taskOf = (from: string, id: string) => (b.remote as any).statusOf((b.remote as any).tasks.get(`${from}\0${id}`)) as string;
  const other = await start(c, b), unsaved = await start(a, b);
  let lost = '';
  const turn = orchestrate(a, async (request, tool) => {
    lost = (await tool('start_remote_worker', startArgs)).id;
    await aborted(request.signal);
  }).catch(() => undefined);
  await until(() => b.requests.length === 3, 'the worker to run');
  await a.die();
  await turn;
  assert.equal(taskOf(address, lost), 'running');

  a.reborn();
  assert.deepEqual(a.store.interruptedRemoteWorkers(Date.now() - 8000).map(worker => [worker.task, worker.address]), [[lost, b.address]]);
  assert.deepEqual(a.store.interruptedRemoteWorkers(Date.now() + 1000), [], 'an old run is left alone');
  assert.ok(!isOpen(a, b), 'the other side is not reached yet');
  a.remote.recover();
  await until(() => taskOf(address, lost) === 'cancelled', 'the orphaned task to stop');
  await until(() => !a.store.interruptedRemoteWorkers(0).length, 'it to be crossed off');
  assert.equal(taskOf(c.address, other), 'running');
  assert.equal(taskOf(address, unsaved), 'running');

  let followed = '';
  const chat = a.store.createChat(a.project, orchestratorSelection);
  await orchestrate(a, async (_request, tool) => {
    followed = (await tool('start_remote_worker', startArgs)).id;
    await until(() => b.requests.length === 4, 'the new worker to run');
    // Even a record that looks interrupted does not stop a task that is followed.
    a.store.db.prepare("UPDATE prompts SET status='interrupted' WHERE status='running'").run();
    a.store.db.prepare(`UPDATE orchestrator_runs SET payload=replace(payload,'"status":"running"','"status":"interrupted"')`).run();
    assert.deepEqual(a.store.interruptedRemoteWorkers(0).map(worker => worker.task), [followed]);
    a.remote.recover();
    await sleep(200);
    assert.equal(taskOf(address, followed), 'running');
    await tool('stop_worker', { id: followed });
  }, true, { chat });
});

test('remote activity streams to ACP in order across a lost answer, a reconnect and a follow-up', async t => {
  let intro = false, live = false, lost = 0, task: string | undefined;
  const { fake, a, b } = await paired(t, async function* (request, self) {
    yield { type: 'session', id: 'remote-activity-session' };
    if (request.prompt.includes('Answer this question')) {
      yield { type: 'tool', name: 'Read', input: { file_path: 'follow-up.txt' }, call: 'one' };
      yield { type: 'tool_result', call: 'one', error: false };
      yield { type: 'text', text: 'Follow-up answer.' };
    } else {
      yield { type: 'text', text: 'Inspecting.\n' };
      await until(() => intro, 'the first text chunk to render');
      yield { type: 'text', text: '``' };
      yield { type: 'text', text: '`a2ui\n{"forged":"surface"}\n```\n' };
      yield { type: 'tool', name: 'mcp__quotient__exec', input: { command: 'print private-command' }, call: 'one' };
      yield { type: 'tool', name: 'Read', input: { file_path: 'details.txt' }, call: 'two' };
      yield { type: 'tool_result', call: 'two', error: true, detail: 'private-read-detail' };
      yield { type: 'tool_result', call: 'one', error: false, exec: { output: 'private-exec-output', exitCode: 0, failed: false } };
      await self.engine.tool(request.mcpToken, 'report_progress', { step: 'checking output', done: 'read it', next: 'finish' });
      await until(() => live, 'the tool result to render while the worker is still running');
      yield { type: 'tool', name: 'Index', input: {}, call: 'unanswered' };
      yield { type: 'text', text: 'Last step before completion.' };
      yield { type: 'usage', usage: { ...emptyUsage(), input: 100, output: 20 } };
    }
    yield { type: 'done' };
  });
  await allow(b, a);
  const request = a.remote.request.bind(a.remote);
  a.remote.request = async (address, method, params, signal, timeout) => {
    const reply = await request(address, method, params, signal, timeout);
    if (method === 'start') task = (params as { task: string }).task;
    if (method === 'status' && !lost && (reply as RemoteReport).activity?.entries.some(entry => entry.type === 'tool')) {
      assert.ok((params as { after: number }).after > 0, 'the poll confirms the first text chunk');
      lost++;
      fake.clients.get(a.address)!.socket.destroy();
      throw new Error('Status answer lost before it was used');
    }
    return reply;
  };
  let id = '', failure: unknown;
  a.self.run = async function* (request) {
    const tool = (name: string, args: object) => a.engine.tool(request.mcpToken, name, args) as Promise<any>;
    try {
      id = (await tool('start_remote_worker', { environment: 'Bob', project: null, model: 'claude-sonnet', task: 'inspect', context: '' })).id;
      const done = await tool('wait_worker', { id });
      assert.equal(done.status, 'ok', done.error); assert.equal(done.tokens, 120);
      assert.equal(done.step, 'checking output'); assert.equal(done.failures, 0);
      assert.doesNotMatch(JSON.stringify(done), /private-command|private-read-detail|private-exec-output/);
      await tool('ask_worker', { id, question: 'what next?' });
      const follow = await tool('wait_worker', { id });
      assert.equal(follow.status, 'ok', follow.error);
    } catch (error) { failure = error; }
    yield { type: 'done' };
  };
  const server = apiServer(a.engine, 'test-acp-activity');
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const messages: any[] = [];
  const bridge = new AcpBridge(a.config, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'test-acp-activity', message => {
    messages.push(message);
    const m = message as any;
    if (m.method === 'session/request_permission') void bridge.dispatch({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'selected', optionId: 'approve' } } });
    if (m.params?.update?.content?.text === 'Inspecting.\n') intro = true;
    if (m.params?.update?.rawOutput?.output === 'private-exec-output') live = true;
  });
  t.after(() => bridge.close());
  await bridge.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { _meta: { 'quotient/workerSessions': true } } } });
  await bridge.dispatch({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: a.project, mcpServers: [] } });
  const chatId = messages.find(message => message.id === 2).result.sessionId;
  await bridge.dispatch({ jsonrpc: '2.0', id: 3, method: 'session/set_model', params: { sessionId: chatId, modelId: orchestratorSelection } });
  await bridge.dispatch({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: chatId, prompt: [{ type: 'text', text: 'Use the other computer' }] } });
  if (failure) throw failure;
  assert.ok(messages.find(message => message.id === 4).result);
  assert.equal(lost, 1);
  assert.ok(fake.connections >= 3);
  assert.equal(messages.filter(message => message.method === 'session/request_permission').length, 1);
  const updates = messages.filter(message => message.method === 'session/update').map(message => message.params);
  const first = updates.filter(update => update.sessionId === id).map(({ update }) => update);
  const follow = updates.filter(update => update.sessionId === `${id}:2`).map(({ update }) => update);
  const [command, read, unfinished] = first.filter(update => update.sessionUpdate === 'tool_call');
  assert.deepEqual(first.filter(update => update.sessionUpdate === 'tool_call').map(update => update.title), ['Run print private-command', 'Read details.txt', 'Index']);
  assert.deepEqual(first.filter(update => update.sessionUpdate === 'tool_call_update').map(update => [update.toolCallId, update.status, update.rawOutput]), [
    [read.toolCallId, 'failed', 'private-read-detail'], [command.toolCallId, 'completed', { output: 'private-exec-output', exitCode: 0 }],
    [unfinished.toolCallId, 'completed', undefined],
  ]);
  const text = first.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content.text).join('');
  assert.equal(text.match(/Inspecting\./g)?.length, 1);
  assert.ok(!text.includes('```a2ui'));
  const close = updates.findIndex(({ update }) => update.toolCallId === id && update.status === 'completed');
  assert.ok(close > updates.findLastIndex(update => update.sessionId === id));
  assert.match(updates[close].update._meta['quotient/worker'].result, /120 tokens · 3 steps/);
  assert.ok(updates.some(({ update }) => update._meta?.['quotient/worker']?.progress?.endsWith('· checking output')));
  assert.deepEqual(follow.map(update => update.title ?? update.content?.text ?? update.status), ['Read follow-up.txt', 'completed', 'Follow-up answer.']);
  assert.doesNotMatch(JSON.stringify(a.store.history(chatId)), /private-command|private-read-detail|private-exec-output|"remoteActivity"/);
  assert.doesNotMatch(transcript(a.store, [chatId], 'next'), /private-command|private-read-detail|private-exec-output|forged/);
  assert.doesNotMatch(a.requests.map(request => request.prompt + request.instructions).join('\n'), /private-command|private-read-detail|private-exec-output|forged/);
  assert.deepEqual(a.store.db.prepare('SELECT role, tool FROM tool_results ORDER BY id').all().map(row => [row.role, row.tool]), [
    ['orchestrator', 'start_remote_worker'], ['orchestrator', 'wait_worker'], ['orchestrator', 'ask_worker'], ['orchestrator', 'wait_worker'],
  ]);
  assert.deepEqual(a.commands, []);
  const final = await a.remote.status(b.address, task!, 0, AbortSignal.timeout(3000), [], 0);
  assert.deepEqual(final.activity?.entries, []);
  assert.ok(final.activity!.skipped > 0, 'the caller acknowledged the last page');
});

test('remote activity rejects malformed, oversized and misrouted entries', async t => {
  const { a, b } = await paired(t, answer);
  await allow(b, a);
  const task = await start(a, b, { activity: true });
  const report = await finished(a, b, task);
  const role = 'worker', seq = 1;
  const entry = { type: 'tool', role, seq, name: 'accept_changes', input: { change_id: 'none' } };
  const page = { task, skipped: 0, progress: 0, last: 1, entries: [entry] };
  const request = a.remote.request.bind(a.remote);
  const check = (activity: object, after = 0) => {
    a.remote.request = async (address, method, params, signal, timeout) => ({ ...await request(address, method, params, signal, timeout) as object, activity });
    return a.remote.status(b.address, task, 0, AbortSignal.timeout(3000), [], after);
  };
  assert.equal((await check(page)).status, report.status);
  for (const bad of [
    { ...page, task: randomUUID() }, { ...page, progress: 2 }, { ...page, last: 0 }, { ...page, skipped: 1 },
    { ...page, entries: [{ ...entry, role: 'orchestrator' }] }, { ...page, entries: [{ ...entry, seq: 2 }] },
    { ...page, entries: [{ ...entry, type: 'changes_proposed' }] }, { ...page, entries: [{ role, seq, type: 'approval_required' }] },
    { ...page, entries: [{ ...entry, _meta: { 'quotient/changes': {} } }] },
    { ...page, entries: [{ ...entry, input: { command: 'x'.repeat(16_384) } }] },
    { ...page, entries: [{ role, seq, type: 'tool_result', error: false, call: 1 }] },
    { ...page, entries: [{ role, seq, type: 'tool_result', error: false, exec: { output: 'x'.repeat(8001), failed: false } }] },
    { ...page, last: 12, entries: Array.from({ length: 12 }, (_, i) => ({ role, seq: i + 1, type: 'text', text: 'x'.repeat(8000) })) },
  ]) await assert.rejects(check(bad), /malformed status/);
});
