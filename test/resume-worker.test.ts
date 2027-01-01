import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { holdsSession } from '../src/sessions.js';
import { orchestratorSelection, type Event, type Provider, type ProviderEvent, type RunRequest, type SessionRef } from '../src/types.js';
import type { Sandbox } from '../src/spawner.js';

type Script = (engine: Orchestrator, r: RunRequest) => AsyncIterable<ProviderEvent>;
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { resolve, promise }; }
const hang = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

/** The orchestrator and its workers are the same fake provider; `scripts` is replaced from turn to turn. */
function setup(t: TestContext, options: { budget?: object; maxWorkers?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-resume-')), dir = join(root, 'project'); mkdirSync(dir);
  const config = configSchema.parse({ workspace_roots: [dir], budget: options.budget ?? {}, permissions: { default_mode: 'full-access', approval_timeout_ms: 1000 },
    ...(options.maxWorkers ? { orchestrator: { model: 'claude-opus', parallelism: { enabled: true, max_workers: options.maxWorkers, native_subagents: false } } } : {}) });
  const scripts: { main: Script; worker: Script } = { main: async function* () {}, worker: async function* () {} };
  const sessions = { present: true, loggedIn: true, asked: [] as SessionRef[] };
  const stopped: string[] = [], stores: Store[] = [], engines: Orchestrator[] = [];
  const sandbox: Sandbox = { create: async () => {}, stop: async id => { stopped.push(id); }, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }) };
  const open = () => {
    const store = new Store(join(root, 'state'));
    let engine: Orchestrator;
    const provider: Provider = {
      capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
      auth: async () => ({ loggedIn: sessions.loggedIn, detail: 'test' }),
      hasSession: async session => { sessions.asked.push(session); return sessions.present; },
      run: r => scripts[r.role === 'worker' ? 'worker' : 'main'](engine, r),
    };
    engine = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools');
    engine.taskListRequired = false; stores.push(store); engines.push(engine);
    return { engine, store };
  };
  const first = open();
  t.after(async () => {
    for (const engine of engines) await engine.close();
    for (const store of stores) store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { ...first, open, scripts, sessions, stopped, dir, chat: first.store.createChat(dir, orchestratorSelection) };
}

const start = (engine: Orchestrator, r: RunRequest, extra: object = {}) => engine.tool(r.mcpToken, 'start_worker', {
  model: 'claude-haiku', title: 'Fix the parser', task: 'BRIEF-TASK', context: 'BRIEF-CONTEXT', effort: 'low', ...extra }) as Promise<{ id: string }>;

/** A first prompt whose worker is under way when the user stops it. */
async function cutOff(s: ReturnType<typeof setup>, { output = true } = {}) {
  const ready = deferred(); const worker: { id: string; token: string; request?: RunRequest } = { id: '', token: '' };
  s.scripts.main = async function* (engine, r) {
    yield { type: 'session', id: 'orchestrator-session' };
    worker.id = (await start(engine, r)).id;
    await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
  };
  s.scripts.worker = async function* (engine, r) {
    worker.request = r; worker.token = r.mcpToken;
    yield { type: 'session', id: 'worker-session' };
    if (output) {
      yield { type: 'text', text: 'Reading the parser' };
      await engine.tool(r.mcpToken, 'report_progress', { step: 'editing', done: 'found the bug', next: 'patch it' });
    }
    ready.resolve();
    await hang(r.signal);
  };
  const turn = s.engine.turn(s.chat.id, 'FIRST-REQUEST', () => {});
  await ready.promise;
  s.engine.stop(s.chat.id);
  assert.equal(await turn, 'cancelled');
  return worker;
}

/** Runs one prompt whose orchestrator does `act`, and returns what it was sent. */
async function next(s: ReturnType<typeof setup>, text: string, act: (engine: Orchestrator, r: RunRequest) => Promise<void> = async () => {}, engine = s.engine, on: (event: Event) => void = () => {}) {
  let prompt = ''; const events: Event[] = [];
  s.scripts.main = async function* (engine, r) {
    prompt = r.prompt;
    yield { type: 'session', id: 'orchestrator-session' };
    await act(engine, r);
    yield { type: 'text', text: 'ok' };
  };
  const status = await engine.turn(s.chat.id, text, event => { events.push(event); on(event); });
  return { prompt, events, status };
}

test('after a user stop, the next ordinary message resumes the worker in its own session', async t => {
  const s = setup(t);
  const worker = await cutOff(s);
  assert.equal(s.store.workerRecord(worker.id)!.sessionId, 'worker-session');
  assert.equal(s.store.workerRecord(worker.id)!.status, 'cancelled');

  let resumed!: RunRequest, report: any;
  s.scripts.worker = async function* (engine, r) {
    resumed = r;
    assert.throws(() => engine.providerToolNames(worker.token, 'claude'), /Expired/);
    yield { type: 'text', text: 'FINAL REPORT' };
  };
  const second = await next(s, 'Also update the readme', async (engine, r) => {
    await assert.rejects(engine.tool(r.mcpToken, 'wait_worker', { id: worker.id }), /not part of this prompt/);
    const started = await engine.tool(r.mcpToken, 'resume_worker', { id: worker.id, instruction: 'KEEP-GOING' }) as any;
    assert.equal(started.id, worker.id);
    report = await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
  });
  assert.equal(second.status, 'ok');
  for (const part of [worker.id, 'Fix the parser', 'claude-haiku', 'cancelled', 'found the bug', 'patch it', 'resume_worker']) assert.ok(second.prompt.includes(part), part);

  assert.equal(resumed.sessionId, 'worker-session');
  assert.equal(resumed.identity, worker.request!.identity);
  assert.equal(resumed.model, worker.request!.model);
  assert.equal(resumed.effort, 'low');
  assert.notEqual(resumed.mcpToken, worker.token);
  assert.match(resumed.prompt, /cut off/);
  assert.match(resumed.prompt, /may or may not have taken effect/);
  assert.match(resumed.prompt, /KEEP-GOING/);
  assert.match(resumed.prompt, /Also update the readme/);
  // The session holds the brief, so it is not sent again.
  assert.doesNotMatch(resumed.prompt, /BRIEF-TASK|FIRST-REQUEST/);
  assert.equal(s.sessions.asked.at(-1)!.sessionId, 'worker-session');
  assert.equal(report.status, 'ok');
  assert.equal(report.summary, 'FINAL REPORT');
  assert.ok(s.stopped.includes(worker.id));

  const started = second.events.find(event => event.type === 'worker_started')!;
  assert.deepEqual([started.id, started.title, started.resumed], [worker.id, 'Fix the parser', 1]);
  // Nothing says for certain why it was cut off.
  assert.deepEqual(started.resume, { card: worker.id, instruction: 'KEEP-GOING' });
  assert.ok(second.events.some(event => event.type === 'worker_done' && event.id === worker.id && event.status === 'ok'));
  assert.equal(second.events.find(event => event.type === 'done')!.delegations, 1);
  assert.equal(s.store.orchestratorRuns(s.chat.id).at(-1)!.workers[0].status, 'ok');
  // The routing record counts both runs, and both are in the usage records under the worker's prompt.
  const calls = s.store.db.prepare("SELECT SUM(c.input_tokens+c.output_tokens) n FROM calls c JOIN conversations v ON v.id=c.conversation_id WHERE v.role='worker'").get()!;
  assert.equal(s.store.db.prepare('SELECT tokens FROM delegation_briefs WHERE worker_id=?').get(worker.id)!.tokens, calls.n);

  const third = await next(s, 'Thanks', async (engine, r) => {
    await assert.rejects(engine.tool(r.mcpToken, 'resume_worker', { id: worker.id }), /finished normally[\s\S]*BRIEF-TASK[\s\S]*FINAL REPORT/);
  });
  assert.doesNotMatch(third.prompt, /resume_worker/);
});

test('the note is shown once, and a worker cut off again is listed again', async t => {
  const s = setup(t);
  const worker = await cutOff(s);
  assert.match((await next(s, 'What happened?')).prompt, new RegExp(worker.id));
  assert.doesNotMatch((await next(s, 'And now?')).prompt, /resume_worker/);
  s.scripts.worker = async function* (_engine, r) { await hang(r.signal); };
  // Still resumable after the note. Ending the prompt without waiting cuts it off again.
  await next(s, 'Carry on', async (engine, r) => { await engine.tool(r.mcpToken, 'resume_worker', { id: worker.id }); });
  assert.match((await next(s, 'And then?')).prompt, new RegExp(worker.id));
});

test('a new process resumes a worker that was running when the old one died', async t => {
  const s = setup(t);
  const ready = deferred(); let id = '';
  s.scripts.main = async function* (engine, r) {
    yield { type: 'session', id: 'orchestrator-session' };
    id = (await start(engine, r)).id;
    await engine.tool(r.mcpToken, 'wait_worker', { id });
  };
  // Killed before the model answered: only the session id is known.
  s.scripts.worker = async function* (_engine, r) { yield { type: 'session', id: 'worker-session' }; ready.resolve(); await hang(r.signal); };
  const lost = s.engine.turn(s.chat.id, 'FIRST-REQUEST', () => {});
  await ready.promise;
  // The first process never gets to its end; a second one opens the same data.
  const restarted = s.open();
  let resumed!: RunRequest;
  s.scripts.worker = async function* (_engine, r) { resumed = r; yield { type: 'text', text: 'done' }; };
  const second = await next(s, 'Go on', async (engine, r) => {
    await engine.tool(r.mcpToken, 'resume_worker', { id });
    await engine.tool(r.mcpToken, 'wait_worker', { id });
  }, restarted.engine);
  assert.equal(second.status, 'ok');
  assert.match(second.prompt, /"status":"interrupted"/);
  assert.deepEqual(second.events.find(event => event.type === 'worker_started')!.resume, { card: id, reason: 'restart' });
  assert.equal(resumed.sessionId, 'worker-session');
  assert.match(resumed.prompt, /may or may not have taken effect/);
  // The session may not hold the brief yet, so it goes again.
  assert.match(resumed.prompt, /BRIEF-TASK/);
  assert.match(resumed.prompt, /FIRST-REQUEST/);
  s.engine.stop(s.chat.id); await lost;
});

test('a resume names the thread the worker was in last, and a restart when the server closed', async t => {
  const s = setup(t);
  const ready = deferred(); let id = '';
  const resumeOf = (events: Event[]) => events.find(event => event.type === 'worker_started')!.resume;
  s.scripts.worker = async function* (_engine, r) {
    yield { type: 'session', id: 'worker-session' };
    yield { type: 'text', text: 'working' };
    if (/FOLLOW-UP/.test(r.prompt)) { ready.resolve(); await hang(r.signal); }
  };
  s.scripts.main = async function* (engine, r) {
    yield { type: 'session', id: 'orchestrator-session' };
    id = (await start(engine, r)).id;
    await engine.tool(r.mcpToken, 'wait_worker', { id });
    // Work after the report has a card and a thread of its own.
    await engine.tool(r.mcpToken, 'redirect_worker', { id, instruction: 'FOLLOW-UP' });
    await engine.tool(r.mcpToken, 'wait_worker', { id });
  };
  const turn = s.engine.turn(s.chat.id, 'FIRST-REQUEST', () => {});
  await ready.promise;
  await s.engine.close();
  await turn;

  const again = s.open();
  const halt = async (engine: Orchestrator, r: RunRequest) => {
    await engine.tool(r.mcpToken, 'resume_worker', { id });
    await engine.tool(r.mcpToken, 'stop_worker', { id });
  };
  s.scripts.worker = async function* (_engine, r) { await hang(r.signal); };
  assert.deepEqual(resumeOf((await next(s, 'Second', halt, again.engine)).events), { card: `${id}:2`, reason: 'restart' });
  assert.deepEqual(resumeOf((await next(s, 'Third', halt, again.engine)).events), { card: `${id}:2` });
  again.store.saveWorkerRecord({ ...again.store.workerRecord(id)!, status: 'quota_hit' });
  assert.deepEqual(resumeOf((await next(s, 'Fourth', halt, again.engine)).events), { card: `${id}:2`, reason: 'quota' });
});

test('what cannot be resumed is refused with what a new worker needs', async t => {
  const s = setup(t);
  const worker = await cutOff(s);
  const saved = s.store.workerRecord(worker.id)!;
  const other = s.store.createChat(s.dir, orchestratorSelection);
  const variant = (change: object) => { const id = crypto.randomUUID(); s.store.saveWorkerRecord({ ...saved, id, noted: 'orchestrator-session', ...change }); return id; };
  let workerRuns = 0;
  s.scripts.worker = async function* () { workerRuns++; };
  await next(s, 'Continue', async (engine, r) => {
    const refused = (id: string, pattern: RegExp) => assert.rejects(engine.tool(r.mcpToken, 'resume_worker', { id }), pattern);
    await refused(crypto.randomUUID(), /Unknown worker/);
    for (const change of [{ chatId: other.id }, { workspace: `${s.dir}-elsewhere` }]) {
      await assert.rejects(engine.tool(r.mcpToken, 'resume_worker', { id: variant(change) }), (error: Error) => /another chat or workspace/.test(error.message) && !error.message.includes('BRIEF-TASK'));
    }
    await refused(variant({ status: 'ok' }), /finished normally/);
    await refused(variant({ status: 'escalated:blocked' }), /escalation report[\s\S]*BRIEF-TASK/);
    await refused(variant({ status: 'provider_broken' }), /another provider[\s\S]*BRIEF-TASK/);
    await refused(variant({ sessionId: undefined }), /never reported a session[\s\S]*BRIEF-TASK[\s\S]*found the bug/);
    await refused(variant({ remote: 'Laptop' }), /ran on Laptop[\s\S]*BRIEF-TASK/);
    await refused(variant({ modelId: 'retired-model' }), /no longer available[\s\S]*BRIEF-TASK/);
    await refused(variant({ account: 'second' }), /no longer configured[\s\S]*BRIEF-TASK/);
    s.sessions.loggedIn = false;
    await refused(worker.id, /not logged in[\s\S]*BRIEF-TASK/);
    s.sessions.loggedIn = true; s.sessions.present = false;
    await refused(worker.id, /session no longer exist[\s\S]*BRIEF-TASK/);
    s.sessions.present = true;
    s.store.quota({ subscription: 'claude', window: 'unknown', percent: null, resetsAt: Date.now() + 60_000, limited: true, source: 'cli_error' });
    await refused(worker.id, /rate-limited; resume it later \(after [\s\S]*BRIEF-TASK/);
  });
  assert.equal(workerRuns, 0);
});

test('two resumes at once give one run, and a running worker cannot be resumed', async t => {
  const s = setup(t, { maxWorkers: 2 });
  const worker = await cutOff(s);
  let runs = 0; const release = deferred();
  s.scripts.worker = async function* () { runs++; await release.promise; yield { type: 'text', text: 'done' }; };
  await next(s, 'Continue', async (engine, r) => {
    const results = await Promise.allSettled([1, 2].map(() => engine.tool(r.mcpToken, 'resume_worker', { id: worker.id })));
    assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);
    await assert.rejects(engine.tool(r.mcpToken, 'resume_worker', { id: worker.id }), /still running/);
    release.resolve();
    await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
  });
  assert.equal(runs, 1);
});

test('the worker cap and the delegation budget hold for a resume', async t => {
  const s = setup(t, { maxWorkers: 2, budget: { max_delegations: 2 } });
  const worker = await cutOff(s);
  const release = deferred();
  s.scripts.worker = async function* () { await release.promise; yield { type: 'text', text: 'done' }; };
  const asked: string[] = [];
  const turn = await next(s, 'Continue', async (engine, r) => {
    const a = await start(engine, r), b = await start(engine, r);
    await assert.rejects(engine.tool(r.mcpToken, 'resume_worker', { id: worker.id }), /worker limit/);
    release.resolve();
    for (const { id } of [a, b]) await engine.tool(r.mcpToken, 'wait_worker', { id });
    // Both delegations are used, so the resume needs the user's approval, which they refuse.
    await assert.rejects(engine.tool(r.mcpToken, 'resume_worker', { id: worker.id }));
  }, s.engine, event => {
    if (event.type !== 'approval_required') return;
    asked.push(String(event.kind));
    queueMicrotask(() => s.engine.approve(s.chat.id, String(event.id), false));
  });
  assert.deepEqual(asked, ['budget']);
  assert.equal(turn.status, 'budget_exhausted');
  assert.equal(s.store.workerRecord(worker.id)!.resumes, 0);
});

test('a worker the orchestrator stopped is not listed, but can be resumed in the same prompt', async t => {
  const s = setup(t);
  const running = deferred(); let id = ''; const sent: RunRequest[] = [];
  s.scripts.worker = async function* (_engine, r) {
    sent.push(r);
    yield { type: 'session', id: 'worker-session' };
    yield { type: 'text', text: 'working' };
    if (!r.prompt.includes('AGAIN')) { running.resolve(); await hang(r.signal); }
  };
  await next(s, 'First', async (engine, r) => {
    id = (await start(engine, r)).id;
    await running.promise;
    await engine.tool(r.mcpToken, 'stop_worker', { id });
  });
  assert.doesNotMatch((await next(s, 'Second')).prompt, /resume_worker/);
  await next(s, 'Third', async (engine, r) => {
    await engine.tool(r.mcpToken, 'resume_worker', { id });
    await engine.tool(r.mcpToken, 'stop_worker', { id });
    await engine.tool(r.mcpToken, 'resume_worker', { id, instruction: 'AGAIN' });
    assert.equal((await engine.tool(r.mcpToken, 'wait_worker', { id }) as any).status, 'ok');
  });
  assert.match(sent.at(-1)!.prompt, /AGAIN/);
  assert.equal(sent.at(-1)!.sessionId, 'worker-session');
});

test('only an orchestrator of an ordinary prompt is offered resume_worker', async t => {
  const s = setup(t);
  let names: string[] = [];
  await next(s, 'Hello', async (engine, r) => { names = engine.providerToolNames(r.mcpToken, 'claude'); });
  assert.ok(names.includes('resume_worker'));
  s.scripts.main = async function* (engine, r) { names = engine.providerToolNames(r.mcpToken, 'claude'); };
  await s.engine.turn(s.chat.id, 'Evaluate', () => {}, undefined, 'general', undefined, { mode: 'orchestrated', workerModel: 'claude-haiku', maxTokens: 100_000 });
  assert.ok(names.includes('start_worker'));
  assert.ok(!names.includes('resume_worker'));
});

test('a session is looked for in the store of its CLI', async t => {
  const home = mkdtempSync(join(tmpdir(), 'quotient-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = '01a2b989-8ec0-74f1-85b9-92a85e5c2433';
  const stores = { claude: `.claude/projects/-work/${id}.jsonl`, codex: `.codex/sessions/2026/12/27/rollout-2026-12-27T00-00-00-${id}.jsonl`,
    kimi: `.kimi-code/sessions/wd_work/session_${id}/state.json`, qoder: `.qoder/projects/-work/${id}.jsonl` };
  for (const [provider, path] of Object.entries(stores)) {
    const session = provider === 'kimi' ? `session_${id}` : id;
    assert.equal(await holdsSession(home, provider, session), false, provider);
    mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), '');
    assert.equal(await holdsSession(home, provider, session), true, provider);
  }
});

const workerSummary = `SUMMARY of the work on BRIEF-TASK: the parser bug is in the tokenizer, BRIEF-TASK still needs the patch. ${'Detail of what was found. '.repeat(20)}`;
const asksSummary = (r: RunRequest) => /asks only for the summary/.test(r.prompt);
const requestOf = (input: number): ProviderEvent => ({ type: 'usage', scope: 'request', usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, estimated: false } });

test('a resume with compact goes on in a new session that starts from the summary', async t => {
  const s = setup(t);
  const worker = await cutOff(s);
  const sent: RunRequest[] = []; let report: any, toolError = '';
  s.scripts.worker = async function* (engine, r) {
    sent.push(r);
    if (asksSummary(r)) {
      yield { type: 'session', id: 'worker-session' };
      await engine.tool(r.mcpToken, 'report_progress', { step: 'x', done: 'x', next: 'x' }).catch(error => { toolError = String(error); });
      yield { type: 'text', text: workerSummary };
    } else {
      yield { type: 'session', id: 'compacted-session' };
      yield requestOf(9_000);
      yield { type: 'text', text: 'FINAL REPORT' };
    }
  };
  const turn = await next(s, 'Continue', async (engine, r) => {
    await engine.tool(r.mcpToken, 'resume_worker', { id: worker.id, instruction: 'KEEP-GOING', compact: true });
    report = await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
  });
  assert.deepEqual(sent.map(r => r.sessionId), ['worker-session', undefined]);
  assert.match(toolError, /disabled/);
  for (const part of ['BRIEF-TASK', 'BRIEF-CONTEXT', 'FIRST-REQUEST', 'SUMMARY of the work', 'KEEP-GOING', 'cut off']) assert.ok(sent[1]!.prompt.includes(part), part);
  assert.deepEqual([report.status, report.summary, report.compaction, report.contextTokens], ['ok', 'FINAL REPORT', 'done', 9_000]);
  assert.equal(s.store.workerRecord(worker.id)!.sessionId, 'compacted-session');
  assert.ok(turn.events.some(event => event.type === 'cache_notice' && /compacted the worker “Fix the parser”/.test(String(event.text))));
});

test('a worker whose summary fails goes on in its old session', async t => {
  for (const answer of [{ type: 'text', text: 'Sorry, no.' }, { type: 'error', message: 'overloaded' }] as ProviderEvent[]) {
    const s = setup(t);
    const worker = await cutOff(s);
    const sent: RunRequest[] = []; let report: any;
    s.scripts.worker = async function* (_engine, r) { sent.push(r); yield asksSummary(r) ? answer : { type: 'text', text: 'FINAL REPORT' }; };
    await next(s, 'Continue', async (engine, r) => {
      await engine.tool(r.mcpToken, 'resume_worker', { id: worker.id, compact: true });
      report = await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
    });
    assert.deepEqual(sent.map(r => r.sessionId), ['worker-session', 'worker-session']);
    assert.doesNotMatch(sent[1]!.prompt, /BRIEF-TASK/);
    assert.deepEqual([report.status, report.summary], ['ok', 'FINAL REPORT']);
    assert.match(report.compaction, /^not compacted: /);
  }
});

test('a quota limit during or right after the summary leaves the old session to resume', async t => {
  for (const during of [true, false]) {
    const s = setup(t);
    const worker = await cutOff(s);
    let runs = 0;
    s.scripts.worker = async function* (_engine, r) {
      runs++;
      if (asksSummary(r) && !during) { yield { type: 'text', text: workerSummary }; return; }
      if (!asksSummary(r)) yield { type: 'session', id: 'empty-session' };
      yield { type: 'error', message: 'limit', rateLimited: true, resetAt: Date.now() + 60_000 };
    };
    await next(s, 'Continue', async (engine, r) => {
      await engine.tool(r.mcpToken, 'resume_worker', { id: worker.id, compact: true });
      assert.equal((await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id }) as any).status, 'quota_hit');
    });
    assert.equal(runs, during ? 1 : 2);
    const saved = s.store.workerRecord(worker.id)!;
    assert.deepEqual([saved.sessionId, saved.held, saved.status], ['worker-session', true, 'quota_hit']);
  }
});

test('a redirect can compact a finished worker, but not one with a small context', async t => {
  for (const size of [180_000, 20_000]) {
    const s = setup(t, { budget: { max_tokens: 5_000_000 } });
    const sent: RunRequest[] = []; let first: any, last: any;
    s.scripts.worker = async function* (_engine, r) {
      sent.push(r);
      yield { type: 'session', id: r.sessionId ?? `session-${sent.length}` };
      yield requestOf(size);
      yield { type: 'text', text: asksSummary(r) ? workerSummary : 'REPORT' };
    };
    await next(s, 'First', async (engine, r) => {
      const { id } = await start(engine, r);
      first = await engine.tool(r.mcpToken, 'wait_worker', { id });
      await engine.tool(r.mcpToken, 'redirect_worker', { id, instruction: 'AND-THE-DOCS', compact: true });
      last = await engine.tool(r.mcpToken, 'wait_worker', { id });
    });
    assert.equal(first.contextTokens, size);
    assert.equal(last.status, 'ok');
    assert.match(sent.at(-1)!.prompt, /AND-THE-DOCS/);
    assert.deepEqual(sent.map(r => r.sessionId), size > 50_000 ? [undefined, 'session-1', undefined] : [undefined, 'session-1']);
    assert.match(last.compaction, size > 50_000 ? /^done$/ : /only about 20k tokens/);
  }
});
