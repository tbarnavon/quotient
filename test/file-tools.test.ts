import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { configSchema } from '../src/config.js';
import { HttpError } from '../src/http.js';
import { unifiedDiff } from '../src/line-diff.js';
import { Orchestrator } from '../src/orchestrator.js';
import { claudeArgs } from '../src/providers.js';
import { ReadMemory, readTextChars, type ReadResult } from '../src/read-memory.js';
import { apiServer } from '../src/server.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import type { TokenFeatures } from '../src/token-features.js';
import { emptyUsage, orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

type Script = (engine: Orchestrator, r: RunRequest) => AsyncIterable<ProviderEvent>;
const ok = { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false };
function setup(t: TestContext, script: Script, features: Partial<TokenFeatures> = {}, exec: Sandbox['exec'] = async () => ok, mode = 'full-access') {
  const root = mkdtempSync(join(tmpdir(), 'quotient-files-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: mode }, token_features: features });
  let engine: Orchestrator;
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    run: r => script(engine, r), auth: async () => ({ loggedIn: true, detail: 'test' }) };
  engine = new Orchestrator(config, store, { claude: provider }, { create: async () => {}, stop: async () => {}, exec }, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { engine, store, chat: store.createChat(dir, orchestratorSelection) };
}
const waits = (engine: Orchestrator) => (engine as unknown as { dispatcher: { waits: { lost: number } } }).dispatcher.waits;
const done: ProviderEvent = { type: 'done' };
const before = (engine: Orchestrator, r: RunRequest, id: string, name = 'Read', path = 'a.txt') => engine.nativeTool(r.mcpToken, { phase: 'before', id, name, path });
const after = (engine: Orchestrator, r: RunRequest, id: string, name = 'Read', path = 'a.txt', more: object = {}) => engine.nativeTool(r.mcpToken, { phase: 'after', id, name, path, ...more }) as Promise<{ note?: string; content?: string }>;

const numbered = (count: number, change: (i: number) => string = i => `line ${i}`) => Array.from({ length: count }, (_, i) => change(i)).join('\n');
const result = (text: string, start = 1): ReadResult => ({ start, lines: text.split('\n').length, total: 5000, hash: createHash('sha256').update(text).digest('hex'), text });
/** What a reader of the diff ends up with. */
function apply(text: string, diff: string, start: number): string {
  const lines = text.split('\n'), out: string[] = []; let at = 0;
  for (const line of diff.split('\n')) {
    const header = /^@@ -(\d+),\d+ \+(\d+),\d+ @@$/.exec(line);
    if (header) { while (at < Number(header[1]) - start) out.push(lines[at++]!); assert.equal(out.length, Number(header[2]) - start); continue; }
    if (line[0] !== '+') assert.equal(lines[at++], line.slice(1));
    if (line[0] !== '-') out.push(line.slice(1));
  }
  return [...out, ...lines.slice(at)].join('\n');
}

test('the diff of a changed file leads from the old text to the new one', () => {
  let seed = 7; const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  let compared = 0;
  for (let round = 0; round < 300; round++) {
    // Few distinct lines, so that the shortest edit is ambiguous.
    const old = Array.from({ length: 40 + random(60) }, () => `x${random(6)}`), next = [...old], start = 1 + random(500);
    for (let i = 0; i <= random(6); i++) next.splice(random(next.length), random(3), ...Array.from({ length: random(3) }, () => `y${random(4)}`));
    const diff = unifiedDiff(old.join('\n'), next.join('\n'), start, 0.3);
    if (diff === undefined) continue;
    compared++; assert.equal(apply(old.join('\n'), diff, start), next.join('\n'));
  }
  assert.ok(compared > 200);
  assert.equal(unifiedDiff('a\nb', 'a\nb', 1, 1), undefined);
  assert.equal(unifiedDiff(numbered(100), numbered(100, i => i < 31 ? 'new' : `line ${i}`), 1, 0.3), undefined);
  assert.ok(unifiedDiff(numbered(100), numbered(100, i => i < 30 ? 'new' : `line ${i}`), 1, 0.3));
});

test('a repeated read is shortened only while the session surely holds the earlier one', () => {
  const memory = new ReadMemory(), text = numbered(100), see = (value: string, now?: number, role = 'worker', session = 's', range = 'all') => memory.see(role, session, '/p/a.ts', range, result(value), now);
  assert.equal(see(text), undefined);
  assert.match(see(text)!, /\/p\/a\.ts is unchanged/);
  assert.equal(see(text), undefined, 'asked again right away: the full text');
  assert.match(see(text)!, /unchanged/);
  // Another session, role or range has not seen it.
  assert.equal(see(text, undefined, 'worker', 'other'), undefined);
  assert.equal(see(text, undefined, 'orchestrator'), undefined);
  assert.equal(see(text, undefined, 'worker', 's', 'part'), undefined);

  const edited = numbered(100, i => i === 50 ? 'edited' : `line ${i}`), diff = see(edited)!;
  assert.match(diff, /unified diff/); assert.equal(apply(text, diff.slice(diff.indexOf('@@ -')), 1), edited);
  assert.equal(see(edited), undefined, 'the full text after a diff');
  assert.equal(see(numbered(100, i => `other ${i}`)), undefined, 'too much changed');

  memory.forget('worker', 's'); assert.equal(see(text), undefined);
  // Claude drops old results by itself: after an hour, or when the context shrinks.
  assert.equal(see(text, Date.now() + 56 * 60_000), undefined);
  memory.forget('worker', 's'); memory.request('worker', 's', 90_000); see(text); memory.request('worker', 's', 95_000);
  assert.match(see(text)!, /unchanged/); see(text);
  memory.request('worker', 's', 60_000); assert.equal(see(text), undefined);

  const short = numbered(39); see(short, undefined, 'worker', 'short'); assert.equal(see(short, undefined, 'worker', 'short'), undefined);
  const tiny = numbered(60, () => ''); see(tiny, undefined, 'worker', 'tiny'); assert.equal(see(tiny, undefined, 'worker', 'tiny'), undefined, 'the note would be longer');
});

test('a shortened answer does not renew the age of the read it leans on', () => {
  const memory = new ReadMemory(), minute = 60_000, now = Date.now();
  const at = (value: string, minutes: number) => memory.see('worker', 's', 'a', 'all', result(value), now + minutes * minute);
  const versions = [0, 1, 2].map(n => numbered(100, i => i === 5 ? `version ${n}` : `line ${i}`));
  assert.equal(at(versions[0]!, 0), undefined); assert.match(at(versions[1]!, 40)!, /diff/);
  assert.equal(at(versions[2]!, 60), undefined);
});

test('the read memory stays bounded and compares by hash once a text is dropped', () => {
  const memory = new ReadMemory(), big = (n: number, tail = '') => numbered(1000, i => `${n}:${i}:${'x'.repeat(100)}${tail}`);
  for (let n = 0; n < 20; n++) memory.see('worker', 's', `f${n}`, 'all', result(big(n)));
  const session = [...(memory as any).sessions.values()][0];
  assert.ok(session.chars <= 512 * 1024); assert.equal(session.chars, [...session.reads.values()].reduce((sum: number, seen: any) => sum + (seen.text?.length ?? 0), 0));
  assert.match(memory.see('worker', 's', 'f0', 'all', result(big(0)))!, /unchanged/);
  assert.equal(memory.see('worker', 's', 'f1', 'all', result(big(1).replace('1:5:', 'new:'))), undefined);
  // Too large to send: only its hash is known. An unrecognised result drops what was known.
  const { text: _, ...large } = result('x'.repeat(readTextChars * 2)); large.lines = 3000;
  memory.see('worker', 's', 'huge', 'all', large); assert.match(memory.see('worker', 's', 'huge', 'all', large)!, /unchanged/);
  memory.see('worker', 's', 'huge', 'all'); assert.equal(memory.see('worker', 's', 'huge', 'all', large), undefined);
  for (let n = 0; n < 600; n++) memory.see('worker', 's', `g${n}`, 'all', result('a'));
  for (let n = 0; n < 80; n++) memory.see('worker', `s${n}`, 'a', 'all', result('a'));
  assert.ok(session.reads.size <= 500); assert.equal((memory as any).sessions.size, 50);
});

test('reads overlap each other, and a write or command waits for them', async t => {
  const order: string[] = [];
  const s = setup(t, async function* (engine, r) {
    await Promise.all([before(engine, r, '1'), before(engine, r, '2', 'Grep'), before(engine, r, '3', 'Glob')]);
    const write = before(engine, r, 'w', 'Write').then(() => order.push('write'));
    await delay(50); order.push('read 1'); await after(engine, r, '1');
    await after(engine, r, '3', 'Glob'); await delay(50); order.push('read 2'); await after(engine, r, '2', 'Grep');
    await write;
    // A read waits for a write, however long it takes.
    const read = before(engine, r, '5').then(() => order.push('read 4'));
    await delay(700); order.push('write done'); await after(engine, r, 'w', 'Write'); await read;
    const command = engine.tool(r.mcpToken, 'exec', { command: 'ls' }).then(() => order.push('exec'));
    await delay(50); order.push('read 5'); await after(engine, r, '5'); await command;
    await assert.rejects(after(engine, r, '5'), /does not match/);
    yield done;
  });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  assert.deepEqual(order, ['read 1', 'read 2', 'write', 'write done', 'read 4', 'read 5', 'exec']);
});

test('calls sent together run one at a time, in the order they came', async t => {
  const order: string[] = []; let running = 0;
  const exec: Sandbox['exec'] = async (_id, command) => {
    assert.equal(++running, 1); order.push(command); await delay(30); running--;
    if (command === 'two') throw new Error('broken');
    return ok;
  };
  const s = setup(t, async function* (engine, r) {
    await before(engine, r, '1');
    const run = (command: string) => engine.tool(r.mcpToken, 'exec', { command });
    const write = async (id: string) => { await before(engine, r, id, 'Write'); assert.equal(++running, 1); order.push(id); await delay(30); running--; await after(engine, r, id, 'Write'); };
    // One that fails, or is refused before it runs, does not stop those behind it.
    const all = Promise.allSettled([write('a'), run('one'), run('two'), before(engine, r, 'bad', 'Write', ''), write('b'), run('three')]);
    await delay(30); assert.deepEqual(order, []); await after(engine, r, '1');
    assert.deepEqual((await all).map(item => item.status), ['fulfilled', 'fulfilled', 'rejected', 'rejected', 'fulfilled', 'fulfilled']);
    yield done;
  }, {}, exec);
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  assert.deepEqual(order, ['a', 'one', 'two', 'b', 'three']);
});

test('stopping the turn drops the calls that wait', async t => {
  const ran: string[] = []; let started!: () => void; const running = new Promise<void>(resolve => { started = resolve; });
  const exec: Sandbox['exec'] = async (_id, command) => { ran.push(command); started(); await delay(100); return ok; };
  let calls: PromiseSettledResult<unknown>[] = [];
  const s = setup(t, async function* (engine, r) {
    calls = await Promise.allSettled(['one', 'two', 'three'].map(command => engine.tool(r.mcpToken, 'exec', { command })));
    yield done;
  }, {}, exec);
  const turn = s.engine.turn(s.chat.id, 'go', () => {});
  await running; s.engine.stop(s.chat.id); await turn; await delay(150);
  assert.deepEqual(ran, ['one']);
  for (const call of calls.slice(1)) assert.match(String((call as PromiseRejectedResult).reason), /Not run: this turn or worker is being stopped/);
});

test('a write that never reports its end is named, and does not hold the others forever', async t => {
  const s = setup(t, async function* (engine, r) {
    waits(engine).lost = 100;
    await before(engine, r, 'w', 'Write');
    await assert.rejects(engine.tool(r.mcpToken, 'exec', { command: 'ls' }), /never reported that it finished/);
    await after(engine, r, 'w', 'Write'); await engine.tool(r.mcpToken, 'exec', { command: 'ls' }); yield done;
  });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
});

test('a read that never reports its end does not block the session', async t => {
  const s = setup(t, async function* (engine, r) {
    waits(engine).lost = 100;
    await before(engine, r, 'lost');
    await engine.tool(r.mcpToken, 'exec', { command: 'ls' });
    await after(engine, r, 'lost');
    await before(engine, r, 'lost too'); yield done;
  });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
});

test('with parallel reads off, one native call at a time as before', async t => {
  const s = setup(t, async function* (engine, r) {
    let second = false;
    await before(engine, r, '1');
    const read = before(engine, r, '2').then(() => { second = true; });
    await delay(50); assert.equal(second, false);
    await after(engine, r, '1'); await read; await after(engine, r, '2'); yield done;
  }, { parallel_reads: false });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
});

/** The refusal as the server would send it: the model sees a reason only with a 4xx status. */
const refusedWith = (status: number, reason: RegExp) => (error: unknown) => {
  assert.ok(error instanceof HttpError, String(error)); assert.equal(error.status, status); assert.match(error.message, reason); return true;
};
test('a call that cannot be checked is refused with a reason, and releases its place', async t => {
  const s = setup(t, async function* (engine, r) {
    writeFileSync(join(s.chat.workspace, 'a.txt'), 'x');
    await assert.rejects(before(engine, r, '1', 'Read', 'a.txt/b'), refusedWith(400, /a part of this path is a file/));
    await assert.rejects(before(engine, r, '2', 'Edit', 'x'.repeat(300)), refusedWith(400, /path is too long/));
    await assert.rejects(before(engine, r, '3', 'Read', 'a\0b'), refusedWith(400, /character that is not allowed/));
    await assert.rejects(before(engine, r, '4', 'Grep', ''), refusedWith(400, /^Not run: this call has an invalid path\./));
    // A batch of ordinary reads still runs together, and nothing above holds a write back.
    await Promise.all(['5', '6', '7'].map(id => before(engine, r, id)));
    for (const id of ['5', '6', '7']) await after(engine, r, id);
    await before(engine, r, 'w', 'Write'); await after(engine, r, 'w', 'Write');
    yield done;
  });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
});

test('a denied approval and a new message are named in the refusal', async t => {
  let asked = '';
  const s = setup(t, async function* (engine, r) {
    if (asked) { yield done; return; }
    const write = before(engine, r, 'w', 'Edit');
    const denied = assert.rejects(write, refusedWith(403, /^Not run: the user denied this Edit\./));
    while (!asked) await delay(5);
    engine.approve(s.chat.id, asked, false); await denied;
    // Calls of one batch: the first hands over to the new message, the others find the session interrupted.
    engine.steer(s.chat.id, 'now this');
    for (const id of ['1', '2']) await assert.rejects(before(engine, r, id), refusedWith(409, /^Not run: the user sent a new message$/));
    yield done;
  }, {}, undefined, 'supervised');
  assert.equal(await s.engine.turn(s.chat.id, 'go', event => { if (event.type === 'approval_required') asked = String(event.id); }), 'ok');
});

const seen = (text: string, session = 'cli') => ({ chars: text.length, session, range: '[null,null,null]', read: result(text) });
test('a session keeps its reads over turns, until it is compacted or stopped', async t => {
  const text = numbered(100); let step: Script;
  const s = setup(t, (engine, r) => step(engine, r));
  const read = async (engine: Orchestrator, r: RunRequest) => { await before(engine, r, 'x'); return (await after(engine, r, 'x', 'Read', 'a.txt', seen(text))).content; };
  const turn = async (events: ProviderEvent[] = [], end: ProviderEvent = done) => {
    let content: string | undefined;
    step = async function* (engine, r) { assert.equal(r.repeatReads, true); yield { type: 'session', id: 'cli' }; yield* events; content = await read(engine, r); yield end; };
    await s.engine.turn(s.chat.id, 'go', () => {}); return content;
  };
  assert.equal(await turn(), undefined); assert.match((await turn())!, /unchanged/);
  assert.equal(await turn(), undefined); assert.match((await turn([{ type: 'text', text: 'hi' }]))!, /unchanged/);
  await turn(); assert.equal(await turn([{ type: 'compacted' }]), undefined);
  // The hook reports a compaction even before the stream does.
  step = async function* (engine, r) { yield { type: 'session', id: 'cli' }; await engine.nativeTool(r.mcpToken, { phase: 'compact', session: 'cli' }); assert.equal(await read(engine, r), undefined); yield done; };
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  const usage = (input: number): ProviderEvent => ({ type: 'usage', usage: { ...emptyUsage(), input }, scope: 'request' });
  assert.match((await turn([usage(50_000)]))!, /unchanged/); await turn([usage(51_000)]); assert.equal(await turn([usage(30_000)]), undefined);
  // A failed call may never have saved its results.
  await turn([], { type: 'error', message: 'crashed' }); assert.equal(await turn(), undefined);

  const sizes = s.store.db.prepare("SELECT raw_chars,returned_chars FROM tool_results WHERE tool='Read' ORDER BY id LIMIT 2").all();
  assert.equal(sizes[0]!.raw_chars, text.length); assert.equal(sizes[0]!.returned_chars, text.length);
  assert.equal(sizes[1]!.raw_chars, text.length); assert.ok(Number(sizes[1]!.returned_chars) < 400);
});

test('with repeated reads off, nothing is asked of the hook and nothing shortened', async t => {
  const text = numbered(100);
  const s = setup(t, async function* (engine, r) {
    assert.equal(r.repeatReads, undefined);
    for (const id of ['1', '2']) { await before(engine, r, id); assert.deepEqual(await after(engine, r, id, 'Read', 'a.txt', seen(text)), { recorded: true }); }
    yield done;
  }, { repeat_reads: false });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  const base: RunRequest = { model: 'opus', prompt: '', instructions: '', cwd: '/', isolatedHome: '/h', mcpUrl: 'http://localhost/tools', mcpToken: 'x', role: 'worker', signal: new AbortController().signal };
  const hooks = (r: RunRequest) => { const args = claudeArgs(r); return JSON.parse(args[args.indexOf('--settings') + 1]!).hooks; };
  assert.deepEqual(Object.keys(hooks(base)), ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
  const on = hooks({ ...base, repeatReads: true });
  assert.match(on.PreCompact[0].hooks[0].command, /'compact'$/); assert.equal(on.PreCompact[0].matcher, undefined); assert.deepEqual(on.PostCompact, on.PreCompact);
});

test('the second identical failure warns, and the third still stops', async t => {
  for (const warning of [true, false]) {
    const notices: (string | undefined)[] = [], notes: (string | undefined)[] = [], statuses: string[] = [];
    const s = setup(t, async function* (engine, r) {
      if (r.role === 'worker') {
        for (let i = 0; i < 3; i++) notices.push((await engine.tool(r.mcpToken, 'exec', { command: 'x' }) as { notice?: string }).notice);
        r.signal.throwIfAborted();
      } else {
        const { id } = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'x', context: '' }) as { id: string };
        statuses.push((await engine.tool(r.mcpToken, 'wait_worker', { id }) as { status: string }).status);
        for (let i = 0; i < 3; i++) { await before(engine, r, `${i}`, 'Edit'); notes.push((await after(engine, r, `${i}`, 'Edit', 'a.txt', { failed: true })).note); }
        r.signal.throwIfAborted();
      }
      yield done;
    }, { failure_warning: warning }, async () => ({ ...ok, stdout: '', stderr: 'no such module', exitCode: 1 }));
    assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'error');
    assert.deepEqual(statuses, ['escalated:blocked']);
    assert.equal(notices[0], undefined); assert.equal(notices[2], undefined); assert.equal(notes[0], undefined);
    if (warning) { assert.match(notices[1]!, /next identical one stops you.*escalate/); assert.match(notes[1]!, /Edit failed on a\.txt.*stops this turn/); }
    else { assert.equal(notices[1], undefined); assert.equal(notes[1], undefined); }
  }
});

test('reads that fail in one batch count as one failure', async t => {
  const s = setup(t, async function* (engine, r) {
    for (const round of ['a', 'b']) {
      await Promise.all([1, 2, 3].map(i => before(engine, r, `${round}${i}`, 'Grep')));
      const notes = []; for (const i of [1, 2, 3]) notes.push((await after(engine, r, `${round}${i}`, 'Grep', 'a.txt', { failed: true })).note);
      assert.deepEqual(notes.map(Boolean), [round === 'b', false, false]);
    }
    r.signal.throwIfAborted(); yield done;
  });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
});

function hook(connection: object, phase: string, input: unknown): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/native-hook.js', import.meta.url)), Buffer.from(JSON.stringify(connection)).toString('base64'), phase]);
    let out = '', err = ''; child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => resolve({ out, err, code })); child.stdin.on('error', () => {}); child.stdin.end(JSON.stringify(input));
  });
}

test('the hook replaces a repeated read in the shape Claude gave, through the real server', async t => {
  const text = numbered(200, i => `é ${i}`);
  let failure: unknown;
  const s = setup(t, async function* (engine, r) {
    try {
      const connection = { url: new URL('/native-tools', engine.toolUrl).href, token: r.mcpToken, reads: true };
      const call = async (tool_name: string, tool_input: object, tool_response: unknown) => {
        const input = { session_id: 'cli', tool_use_id: 'x', tool_name, tool_input };
        assert.deepEqual(await hook(connection, 'before', { ...input, hook_event_name: 'PreToolUse' }), { out: '{}\n', err: '', code: 0 });
        const output = JSON.parse((await hook(connection, 'after', { ...input, hook_event_name: 'PostToolUse', tool_response })).out).hookSpecificOutput;
        // A delegation reminder may come along after a while.
        return output?.updatedToolOutput && output;
      };
      const read = (content: string, extra: object = {}) => ({ type: 'text', file: { filePath: 'a.txt', content, numLines: content.split('\n').length, startLine: 1, totalLines: 200, ...extra } });
      const path = { file_path: 'a.txt' };
      assert.equal(await call('Read', path, read(text)), undefined);
      const again = await call('Read', path, read(text, { future: 1 }));
      assert.equal(again.hookEventName, 'PostToolUse');
      assert.match(again.updatedToolOutput.file.content, /unchanged/);
      assert.deepEqual({ ...again.updatedToolOutput, file: { ...again.updatedToolOutput.file, content: text } }, read(text, { future: 1 }));
      assert.equal(await call('Read', { ...path, offset: 1 }, read(text)), undefined);
      assert.match((await call('Read', path, read(text.replace('é 9\n', 'new\n'))) ?? { updatedToolOutput: { file: { content: '' } } }).updatedToolOutput.file.content, /\n-é 9\n\+new\n/);
      // A result far over the old input limit still releases its call; so do an image and an unknown shape.
      const huge = numbered(60_000, i => `${i} ${'z'.repeat(40)}`);
      assert.equal(await call('Read', { file_path: 'huge' }, read(huge)), undefined);
      assert.match((await call('Read', { file_path: 'huge' }, read(huge))).updatedToolOutput.file.content, /unchanged/);
      for (const other of [{ type: 'image', file: { base64: 'x'.repeat(2_000_000) } }, { type: 'file_unchanged', file: { filePath: 'b' } }, 'text', { type: 'text', file: { content: text } }]) {
        for (let i = 0; i < 2; i++) assert.equal(await call('Read', { file_path: 'b' }, other), undefined);
      }
      assert.equal(await call('Grep', { pattern: 'x' }, { filenames: ['ab', 'c'], numFiles: 2 }), undefined);
      await call('Write', path, { filePath: 'a.txt', type: 'update', content: huge, originalFile: huge });

      assert.deepEqual(await hook(connection, 'compact', { hook_event_name: 'PreCompact', session_id: 'cli', trigger: 'auto' }), { out: '', err: '', code: 0 });
      assert.equal(await call('Read', { file_path: 'huge' }, read(huge)), undefined);
      // A refusal gives its reason.
      const outside = await hook(connection, 'before', { tool_use_id: 'y', tool_name: 'Read', tool_input: { file_path: '../../x' }, hook_event_name: 'PreToolUse' });
      assert.equal(outside.code, 2); assert.match(outside.err, /^Native path is outside the workspace\n$/);
      assert.deepEqual(JSON.parse(outside.out).hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Native path is outside the workspace' });
    } catch (error) { failure = error; }
    yield done;
  });
  const server = apiServer(s.engine, 'server-token'); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  s.engine.toolUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tools`;
  const status = await s.engine.turn(s.chat.id, 'go', () => {});
  assert.ifError(failure); assert.equal(status, 'ok');
  const sizes = (tool: string) => Object.values(s.store.db.prepare('SELECT raw_chars,returned_chars FROM tool_results WHERE tool=?').get(tool)!);
  assert.deepEqual(sizes('Grep'), [4, 4]); assert.ok(Number(sizes('Write')[0]) < 100);
});

test('the hook denies on every error before a call, hides the connection, and leaves a finished result alone', async t => {
  let status = 409, reply = '';
  const server = createServer((req, res) => { req.resume(); res.writeHead(status).end(reply); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const connection = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, token: 'secret-token' };
  const input = { tool_use_id: 'a', tool_name: 'Read', tool_input: { file_path: 'a' }, hook_event_name: 'PreToolUse' };
  const denied = async (target: object = connection, value: unknown = input) => {
    const { out, err, code } = await hook(target, 'before', value), decision = JSON.parse(out).hookSpecificOutput;
    assert.equal(code, 2); assert.equal(decision.permissionDecision, 'deny'); assert.equal(err, `${decision.permissionDecisionReason}\n`);
    return decision.permissionDecisionReason as string;
  };
  reply = JSON.stringify({ error: 'Call update_tasks first' }); assert.equal(await denied(), 'Call update_tasks first');
  reply = JSON.stringify({ error: 'No secret-token at http://127.0.0.1:1/x now' }); assert.equal(await denied(), 'No [hidden] at [address] now');
  reply = JSON.stringify({ error: '[{"code":"invalid"}]' }); assert.match(await denied(), /refused this call \(HTTP 409\) without a readable reason/);
  reply = 'not json'; assert.match(await denied(), /HTTP 409\) without a readable reason/);
  status = 500; reply = JSON.stringify({ error: 'ENOENT /data/x secret-token' });
  const internal = await denied(); assert.match(internal, /internal error \(HTTP 500\).*Try once more/); assert.doesNotMatch(internal, /data|secret/);
  const unreachable = await denied({ url: 'http://127.0.0.1:1/', token: 'x' });
  assert.match(unreachable, /lost its connection to Quotient \(ECONNREFUSED\)/); assert.doesNotMatch(unreachable, /127\.0\.0\.1/);
  assert.match(await denied(connection, { ...input, tool_input: { content: 'x'.repeat(1024 * 1024) } }), /over 1 MiB.*smaller/);
  status = 200; reply = 'not json'; assert.match(await denied(), /file hook failed before Quotient could allow/);
  assert.deepEqual(await hook(connection, 'after', { ...input, hook_event_name: 'PostToolUse', tool_response: 'x' }), { out: '{}\n', err: '', code: 0 });
  assert.deepEqual(await hook(connection, 'compact', { session_id: 'cli' }), { out: '', err: '', code: 1 });
});
