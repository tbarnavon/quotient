import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { ModelCheatSheet, cheatSheetLimits } from '../src/cheat-sheet.js';
import { apiServer } from '../src/server.js';
import { orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';
import type { Sandbox } from '../src/spawner.js';

function setup(t: any, run: (r: RunRequest) => AsyncIterable<ProviderEvent>, webSearch = true) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-cheatsheet-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [dir], scratch_root: join(root, 'scratch'), permissions: { default_mode: 'full-access', approval_timeout_ms: 1000 } });
  const sandbox: Sandbox = { create: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }), stop: async () => {} };
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch }, run, auth: async () => ({ loggedIn: true, detail: 'test' }) };
  const engine = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { engine, store, dir, root, config, sandbox, provider, chat: store.createChat(dir, orchestratorSelection) };
}
const sonnet = { provider: 'claude', model: 'sonnet' };

test('orchestrator notes stay pending until approved, and project notes reach only their project', async t => {
  const prompts: string[] = [];
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    prompts.push(r.instructions);
    if (r.role === 'worker') {
      await assert.rejects(s.engine.tool(r.mcpToken, 'record_model_note', { model: 'claude-sonnet', kind: 'failure', text: 'x' }), /unavailable/);
      yield { type: 'done' }; return;
    }
    if (prompts.length === 1) {
      await s.engine.tool(r.mcpToken, 'record_model_note', { model: 'claude-sonnet', kind: 'failure', text: 'Breaks this repo build scripts', scope: 'project' });
      await s.engine.tool(r.mcpToken, 'record_model_note', { model: 'claude-sonnet', kind: 'strength', text: 'Fast and reliable on small refactors' });
      const again = await s.engine.tool(r.mcpToken, 'record_model_note', { model: 'claude-sonnet', kind: 'strength', text: 'Fast and reliable on small refactors' }) as { recorded: boolean };
      assert.equal(again.recorded, false);
      await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'look', context: '' }).then(worker => s.engine.tool(r.mcpToken, 'wait_worker', { id: (worker as { id: string }).id }));
    }
    yield { type: 'done' };
  });
  assert.equal(await s.engine.turn(s.chat.id, 'first', () => {}), 'ok');
  const view = await s.engine.cheatSheetView();
  const card = view.models.find(model => model.provider === 'claude' && model.model === 'sonnet')!;
  assert.equal(view.pendingCount, 2);
  assert.deepEqual(card.notes.map(note => [note.status, note.author, note.scope]).sort(), [['pending', 'orchestrator', null], ['pending', 'orchestrator', s.dir]]);
  assert.doesNotMatch(prompts[0], /"cheat_sheet"/);

  for (const note of card.notes) await s.engine.applyCheatSheetAction({ action: 'note.update', id: note.id, status: 'approved' });
  assert.equal(await s.engine.turn(s.chat.id, 'second', () => {}), 'ok');
  assert.match(prompts.at(-1)!, /Breaks this repo build scripts/);
  assert.match(prompts.at(-1)!, /Fast and reliable on small refactors/);

  const scratch = await s.engine.createChat(undefined, orchestratorSelection);
  assert.equal(await s.engine.turn(scratch.id, 'elsewhere', () => {}), 'ok');
  assert.doesNotMatch(prompts.at(-1)!, /Breaks this repo build scripts/);
  assert.match(prompts.at(-1)!, /Fast and reliable on small refactors/);

  const direct = s.store.createChat(s.dir, 'claude-opus');
  assert.equal(await s.engine.turn(direct.id, 'direct', () => {}), 'ok');
  assert.doesNotMatch(prompts.at(-1)!, /"cheat_sheet"/);
});

test('proposal limits, single-value supersession, copies and the prompt size cap', t => {
  const root = mkdtempSync(join(tmpdir(), 'quotient-cheatsheet-store-'));
  const store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const sheet = new ModelCheatSheet(store);
  const base = { ...sonnet, kind: 'quirk' as const, scope: null, source_chat: null, source_prompt: null, cli_version: '1.0.0' };
  for (let i = 0; i < cheatSheetLimits.proposalsPerPrompt; i++) sheet.proposeNote({ ...base, text: `note ${i}` }, i);
  assert.throws(() => sheet.proposeNote({ ...base, text: 'one too many' }, cheatSheetLimits.proposalsPerPrompt), /At most/);
  assert.equal(sheet.promptContext([sonnet], null).size, 0);

  const first = sheet.createItem({ ...sonnet, kind: 'vision', text: 'yes', source_url: null, label: 'provisional', author: 'user', status: 'approved', source_prompt: null });
  sheet.createItem({ ...sonnet, kind: 'vision', text: 'NO', source_url: null, label: 'provisional', author: 'user', status: 'approved', source_prompt: null });
  assert.equal(sheet.item(first.id).status, 'dismissed');
  assert.equal(sheet.promptContext([sonnet], null).get('claude\u0000sonnet')?.vision, false);
  assert.throws(() => sheet.createItem({ ...sonnet, kind: 'context_tokens', text: 'lots', source_url: null, label: 'provisional', author: 'user', status: 'approved', source_prompt: null }), /positive number/);

  const long = 'x'.repeat(450);
  for (let i = 0; i < 12; i++) sheet.createNote({ ...base, text: `${i}${long}`, author: 'user', status: 'approved' });
  const context = sheet.promptContext([sonnet], null).get('claude\u0000sonnet')!;
  assert.equal(context.notes?.length, cheatSheetLimits.notesPerModel);

  const copied = sheet.copy(sonnet, { provider: 'claude', model: 'claude-sonnet-5-6' });
  assert.ok(copied.notes > 0 && copied.items > 0);
  assert.ok(sheet.notes().filter(note => note.model === 'claude-sonnet-5-6').every(note => note.status === 'pending'));
  assert.equal(sheet.promptContext([{ provider: 'claude', model: 'claude-sonnet-5-6' }], null).size, 0);
});

test('model research runs only with web search, proposes pending findings and has no workspace tools', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    if (r.prompt.includes('Research what these models')) {
      await assert.rejects(s.engine.tool(r.mcpToken, 'exec', { command: 'pwd' }), /unavailable/);
      await assert.rejects(s.engine.tool(r.mcpToken, 'record_model_note', { model: 'claude-opus', kind: 'quirk', text: 'x' }), /unavailable/);
      const result = await s.engine.tool(r.mcpToken, 'propose_model_profile', { model: 'claude-opus', items: [
        { kind: 'strength', text: 'Strong at multi-file refactors', source_url: 'https://docs.example.com/opus' },
        { kind: 'context_tokens', text: '200,000', source_url: 'https://docs.example.com/opus' },
      ] }) as { recorded: number };
      assert.equal(result.recorded, 2);
      await assert.rejects(s.engine.tool(r.mcpToken, 'propose_model_profile', { model: 'claude-opus', items: [{ kind: 'strength', text: 'x', source_url: 'http://insecure.example.com' }] }));
    }
    yield { type: 'done' };
  });
  const started = await s.engine.applyCheatSheetAction({ action: 'research.start' }) as { started: boolean; models: number };
  assert.equal(started.started, true);
  await assert.rejects(s.engine.startResearch(), /already running/);
  while (s.engine.cheatSheet.lastResearch()?.status === 'running') await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.engine.cheatSheet.lastResearch()?.status, 'ok');
  const view = await s.engine.cheatSheetView();
  const opus = view.models.find(model => model.model === 'opus')!;
  assert.deepEqual(opus.items.map(item => [item.kind, item.text, item.status, item.author]).sort(), [['context_tokens', '200000', 'pending', 'research'], ['strength', 'Strong at multi-file refactors', 'pending', 'research']]);
  assert.equal(opus.researchDue, false);
  assert.equal(opus.contextTokens, null);

  const blind = setup(t, async function* () { yield { type: 'done' }; }, false);
  await assert.rejects(blind.engine.startResearch(), /search the web/);
});

test('cheat-sheet routes need the human token and measured results wait for enough runs', async t => {
  const s = setup(t, async function* () { yield { type: 'usage', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, estimated: false } }; yield { type: 'done' }; });
  const token = 'h'.repeat(40);
  const server = apiServer(s.engine, token); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const direct = s.store.createChat(s.dir, 'claude-opus');
  assert.equal(await s.engine.turn(direct.id, 'one', () => {}), 'ok');
  assert.equal((await fetch(`${url}/cheatsheet`, { headers: { authorization: 'Bearer capability' } })).status, 401);
  assert.equal((await fetch(`${url}/cheatsheet/actions`, { method: 'POST', headers: { authorization: 'Bearer capability', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'research.start' }) })).status, 401);
  const response = await fetch(`${url}/cheatsheet`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const view = await response.json() as { models: { model: string; measured: { byTask: { runs: number; enoughData: boolean; avgTokens: number | null }[] } }[] };
  const opus = view.models.find(model => model.model === 'opus')!;
  assert.deepEqual(opus.measured.byTask.map(row => [row.runs, row.enoughData, row.avgTokens]), [[1, false, null]]);
  const bad = await fetch(`${url}/cheatsheet/actions`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'note.create', provider: 'claude', model: 'opus', kind: 'nonsense', text: 'x' }) });
  assert.equal(bad.status, 400);
});

test('legacy strengths and capabilities in saved catalogs are ignored', () => {
  const config = configSchema.parse({ workspace_roots: ['/projects'], models: [{ id: 'claude-opus', provider: 'claude', model: 'opus', relative_cost: 3, capabilities: ['text'], strengths: ['old'] }] });
  assert.deepEqual(config.models[0], { id: 'claude-opus', provider: 'claude', model: 'opus', relative_cost: 3 });
});

test('blocked models are hidden from routing, refused as workers and skipped by research', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    if (r.role === 'orchestrator') {
      const usage = await s.engine.tool(r.mcpToken, 'get_usage', { detail: true }) as { models: { id: string }[] };
      assert.equal(usage.models.some(model => model.id === 'claude-sonnet'), false);
      await assert.rejects(s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'x', context: 'y', task_type: 'general' }), /blocked by the operator/);
    }
    yield { type: 'done' };
  });
  await s.engine.applyCheatSheetAction({ action: 'item.create', ...sonnet, kind: 'strength', text: 'Quick' });
  s.engine.cheatSheet.updateItem((await s.engine.cheatSheetView()).models.find(model => model.model === 'sonnet')!.items[0]!.id, { status: 'pending' });
  assert.equal((await s.engine.cheatSheetView()).pendingCount, 1);
  await s.engine.applyCheatSheetAction({ action: 'model.block', ...sonnet, blocked: true });
  let view = await s.engine.cheatSheetView();
  const card = () => view.models.find(model => model.model === 'sonnet')!;
  assert.equal(card().blocked, true);
  assert.equal(card().researchDue, false);
  assert.equal(view.pendingCount, 0);
  assert.equal(await s.engine.turn(s.chat.id, 'do it', () => undefined), 'ok');
  await s.engine.applyCheatSheetAction({ action: 'model.block', ...sonnet, blocked: false });
  view = await s.engine.cheatSheetView();
  assert.equal(card().blocked, false);
  assert.equal(card().researchDue, true);
});

test('a failed research run keeps the reason', async t => {
  const s = setup(t, async function* () { throw new Error('researcher crashed'); });
  await s.engine.startResearch();
  while (s.engine.cheatSheet.lastResearch()?.status === 'running') await new Promise(resolve => setImmediate(resolve));
  const last = s.engine.cheatSheet.lastResearch()!;
  assert.notEqual(last.status, 'ok');
  assert.match(last.error ?? '', /researcher crashed/);
});

test('a signed-out provider shows no cards and is left out of research and routing', async t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  (s.engine as any).providers.claude.auth = async () => ({ loggedIn: false, detail: 'signed out' });
  const view = await s.engine.cheatSheetView();
  assert.deepEqual(view.models, []);
  assert.equal(view.research.dueModels, 0);
  await assert.rejects(s.engine.startResearch(), /No signed-in CLI can search the web/);
});

test('research skips recently researched models, even after a run that failed partway', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    if (r.prompt.includes('Research what these models')) {
      await s.engine.tool(r.mcpToken, 'propose_model_profile', { model: 'claude-opus', items: [
        { kind: 'strength', text: 'Strong at multi-file refactors', source_url: 'https://docs.example.com/opus' },
      ] });
      yield { type: 'error', message: 'Model research max_tokens budget exhausted' };
    }
    yield { type: 'done' };
  });
  await s.engine.startResearch();
  while (s.engine.cheatSheet.lastResearch()?.status === 'running') await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(s.engine.cheatSheet.lastResearch()?.status, 'ok');
  const view = await s.engine.cheatSheetView();
  assert.equal(view.models.find(model => model.model === 'opus')!.researchDue, false);
  assert.ok(view.models.some(model => model.researchDue), 'models the failed run never reached stay due');

  s.engine.cheatSheet.markResearched(view.models.map(model => ({ provider: model.provider, model: model.model })) as Parameters<typeof s.engine.cheatSheet.markResearched>[0]);
  s.engine.prompting.markResearched(s.engine.promptingView().providers.map(entry => entry.provider));
  await assert.rejects(s.engine.startResearch(), /researched in the last 7 days/);

  const opus = view.models.find(model => model.model === 'opus')!;
  const single = await s.engine.applyCheatSheetAction({ action: 'research.start', model: { provider: opus.provider, model: opus.model } }) as { started: boolean; models: number };
  assert.deepEqual([single.started, single.models], [true, 1]);
  assert.deepEqual(s.engine.cheatSheet.lastResearch()?.models, [{ provider: opus.provider, model: opus.model }]);
  while (s.engine.cheatSheet.lastResearch()?.status === 'running') await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(s.engine.applyCheatSheetAction({ action: 'research.start', model: { provider: opus.provider, model: 'missing' } }), /Unknown model/);
});

test('a research run can hand each model to its own worker, past the chat turn delegation limit', async t => {
  let s: ReturnType<typeof setup>;
  const started: string[] = [];
  s = setup(t, async function* (r) {
    if (r.role === 'orchestrator' && r.prompt.includes('Research what these models')) {
      for (let index = 0; index < 4; index++) {
        const worker = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: `Research model ${index}`, context: '', task_type: 'research' }) as { id: string };
        started.push(worker.id);
        await s.engine.tool(r.mcpToken, 'wait_worker', { id: worker.id, timeout_ms: 5000 });
      }
    }
    yield { type: 'done' };
  });
  await s.engine.startResearch();
  while (s.engine.cheatSheet.lastResearch()?.status === 'running') await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.length, 4);
  assert.equal(s.engine.cheatSheet.lastResearch()?.status, 'ok');
});

function enableAutomaticResearch(engine: Orchestrator): void {
  engine.settings.update({ ...engine.settings.view().values, auto_model_research: true });
}

async function waitForResearch(engine: Orchestrator): Promise<void> {
  while (engine.cheatSheet.lastResearch()?.status === 'running') {
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('automatic research is off by default and starts a due batch when enabled', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 23) });
  const s = setup(t, async function* () { yield { type: 'done' }; });
  assert.equal(s.engine.settings.view().values.auto_model_research, false);
  assert.equal(await s.engine.checkAutomaticModelResearch(), false);
  assert.equal(s.engine.cheatSheet.lastResearch(), undefined);

  enableAutomaticResearch(s.engine);
  const checks = await Promise.all([s.engine.checkAutomaticModelResearch(), s.engine.checkAutomaticModelResearch()]);
  assert.deepEqual(checks, [true, false]);
  await waitForResearch(s.engine);
  assert.equal(s.engine.cheatSheet.lastResearch()?.status, 'ok');
});

test('automatic research does not start or claim the week when nothing is due', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 23) });
  const s = setup(t, async function* () { yield { type: 'done' }; });
  enableAutomaticResearch(s.engine);
  await s.engine.startResearch();
  await waitForResearch(s.engine);
  const last = s.engine.cheatSheet.lastResearch();
  assert.equal(last?.status, 'ok');
  assert.equal(await s.engine.checkAutomaticModelResearch(), false);
  assert.deepEqual(s.engine.cheatSheet.lastResearch(), last);
  assert.equal(s.engine.cheatSheet.automaticResearchDue(Date.now()), true);
});

test('a failed automatic start consumes the weekly slot across a restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 23) });
  const s = setup(t, async function* () { throw new Error('researcher crashed'); });
  enableAutomaticResearch(s.engine);
  assert.equal(await s.engine.checkAutomaticModelResearch(), true);
  await waitForResearch(s.engine);
  assert.equal(s.engine.cheatSheet.lastResearch()?.status, 'error');
  assert.equal(await s.engine.checkAutomaticModelResearch(), false);
  await s.engine.close();

  const store = new Store(join(s.root, 'state'));
  const config = { ...s.config, auto_model_research: false };
  const restarted = new Orchestrator(config, store, { claude: s.provider }, s.sandbox, 'http://localhost/tools'); restarted.taskListRequired = false;
  try {
    assert.equal(restarted.settings.view().values.auto_model_research, true);
    t.mock.timers.tick(cheatSheetLimits.researchDueMs - 1);
    assert.equal(await restarted.checkAutomaticModelResearch(), false);
    t.mock.timers.tick(1);
    assert.equal(await restarted.checkAutomaticModelResearch(), true);
    await waitForResearch(restarted);
  } finally {
    await restarted.close();
    store.close();
  }
});

test('automatic research waits for user turns and known subscription limits without claiming the week', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 23) });
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const finished = new Promise<void>(resolve => { finish = resolve; });
  let firstCall = true;
  const s = setup(t, async function* () {
    if (firstCall) {
      firstCall = false;
      enter();
      await finished;
    }
    yield { type: 'done' };
  });
  enableAutomaticResearch(s.engine);
  const turn = s.engine.turn(s.chat.id, 'user turn', () => {});
  try {
    await entered;
    assert.equal(await s.engine.checkAutomaticModelResearch(), false);
  } finally {
    finish();
    await turn;
  }
  s.store.quota({ subscription: 'claude', window: 'five_hour', percent: null, resetsAt: Date.now() + 1000, limited: true, source: 'cli' });
  assert.equal(await s.engine.checkAutomaticModelResearch(), false);
  assert.equal(s.engine.cheatSheet.lastResearch(), undefined);
  t.mock.timers.tick(1001);
  assert.equal(await s.engine.checkAutomaticModelResearch(), true);
  await waitForResearch(s.engine);
});
