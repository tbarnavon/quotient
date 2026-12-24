import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { PromptingGuides, promptingLimits, lineDiff } from '../src/prompting.js';
import { apiServer } from '../src/server.js';
import { orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';
import type { Sandbox } from '../src/spawner.js';

const knowledge = resolve('knowledge');
function setup(t: any, run: (r: RunRequest) => AsyncIterable<ProviderEvent>) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-prompting-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [dir], knowledge_dir: knowledge, scratch_root: join(root, 'scratch'), permissions: { default_mode: 'full-access', approval_timeout_ms: 1000 } });
  const sandbox: Sandbox = { create: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }), stop: async () => {} };
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true }, run, auth: async () => ({ loggedIn: true, detail: 'test' }) };
  const engine = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { engine, store, dir, root, chat: store.createChat(dir, orchestratorSelection) };
}
function guides(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-prompting-store-'));
  const store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, guides: new PromptingGuides(store, knowledge) };
}

test('guides are seeded once from files, versioned, and reset to the file text', t => {
  const { store, guides: g } = guides(t);
  const claude = { kind: 'provider' as const, provider: 'claude' as const };
  const seeded = g.active(claude)!;
  assert.equal(seeded.version, 1); assert.equal(seeded.author, 'seed');
  assert.match(g.active({ kind: 'instructions', name: 'rewrite' })!.text, /Faithful task rewriting/);
  assert.doesNotMatch(g.active({ kind: 'instructions', name: 'rewrite' })!.text, /must be private/);

  const saved = g.save(claude, 'Be explicit about files.', 1);
  assert.equal(saved.version, 2);
  assert.throws(() => g.save(claude, 'stale edit', 1), /changed since/);
  assert.throws(() => g.save(claude, 'x'.repeat(promptingLimits.providerChars + 1), 2), /limited/);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM prompt_guides WHERE status='active' AND target='claude'").get()?.n, 1);
  assert.equal(g.revert(seeded.id).text, seeded.text);
  assert.equal(g.active(claude)!.version, 3);
  g.save(claude, 'Another', 3);
  assert.equal(g.reset(claude).text, seeded.text);
  assert.deepEqual(g.versions(claude).map(row => row.version), [5, 4, 3, 2, 1]);

  // A second instance over the same data does not seed again.
  new PromptingGuides(store, knowledge);
  assert.equal(g.active(claude)!.version, 5);
  assert.throws(() => g.clear({ kind: 'instructions', name: 'routing' }), /not removed/);
});

test('an unedited default follows its file after an update; edited and cleared guides stay as they are', t => {
  const { store, guides: g } = guides(t);
  const routing = { kind: 'instructions' as const, name: 'routing' as const }, delegate = { kind: 'instructions' as const, name: 'delegate' as const };
  const claude = { kind: 'provider' as const, provider: 'claude' as const };
  const current = g.active(routing)!.text;
  store.db.prepare("UPDATE prompt_guides SET text='old default' WHERE target IN ('routing','delegate')").run();
  g.save(delegate, 'my own rules', 1); g.clear(claude);
  const updated = new PromptingGuides(store, knowledge);
  assert.equal(updated.active(routing)!.text, current); assert.equal(updated.active(routing)!.version, 2);
  assert.equal(updated.versions(routing)[1]!.text, 'old default');
  assert.equal(updated.active(delegate)!.text, 'my own rules'); assert.equal(updated.active(claude), undefined);
  new PromptingGuides(store, knowledge);
  assert.equal(g.active(routing)!.version, 2);
});

test('the orchestrator gets the guides of the models it can delegate to; pending text and caps hold; boundaries are fixed', t => {
  const { guides: g } = guides(t);
  const sonnet = { kind: 'model' as const, provider: 'claude' as const, model: 'sonnet' };
  g.save(sonnet, 'Sonnet: give it the test command.', null);
  const proposal = g.proposeAddition({ kind: 'provider', provider: 'claude' }, 'Name the exact files to touch.', 'Two workers edited the wrong file', { chat: 'c', prompt: 'p' }, 0);
  assert.equal(proposal.recorded, true);
  const catalog = [{ provider: 'claude', model: 'sonnet' }, { provider: 'claude', model: 'opus' }];
  const orchestrator = g.instructions('orchestrator', { provider: 'claude', model: 'opus' }, catalog);
  assert.match(orchestrator, /Prompting guides for worker models[\s\S]*Claude instruction guide[\s\S]*Sonnet: give it the test command/);
  assert.match(orchestrator, /# Routing/);
  assert.doesNotMatch(orchestrator, /Name the exact files to touch/);
  assert.match(orchestrator, /Newly created remote repositories must be private\.$/);

  const worker = g.instructions('worker', { provider: 'claude', model: 'opus' }, catalog);
  assert.doesNotMatch(worker, /Sonnet: give it/);
  assert.doesNotMatch(worker, /# Routing/);
  assert.match(worker, /Worker execution and escalation[\s\S]*Claude instruction guide[\s\S]*Fixed boundaries/);

  g.approve(proposal.id!);
  assert.match(g.instructions('orchestrator', { provider: 'claude', model: 'opus' }, catalog), /Claude instruction guide[\s\S]*Name the exact files to touch/);

  // The cap drops model additions before provider guides.
  g.save(sonnet, 's'.repeat(promptingLimits.modelChars), 1);
  for (const provider of ['codex', 'qoder', 'kimi'] as const) g.save({ kind: 'provider', provider }, 'p'.repeat(3500), g.active({ kind: 'provider', provider })?.version ?? null);
  const capped = g.instructions('orchestrator', { provider: 'claude', model: 'opus' }, [...catalog, { provider: 'codex', model: 'x' }, { provider: 'qoder', model: 'y' }, { provider: 'kimi', model: 'z' }]);
  assert.match(capped, /### kimi/);
  assert.doesNotMatch(capped, /sssss/);
});

test('proposals: limits, duplicates, stale bases, edits and no instruction targets', t => {
  const { guides: g } = guides(t);
  const claude = { kind: 'provider' as const, provider: 'claude' as const };
  const evidence = { chat: 'c', prompt: 'p' };
  assert.throws(() => g.proposeAddition({ kind: 'instructions', name: 'routing' }, 'x', 'y', evidence, 0), /only propose model guide/);
  assert.throws(() => g.proposeFromResearch({ kind: 'instructions', name: 'rewrite' }, 'x', ['https://a.example'], 'p'), /only propose model guides/);
  assert.equal(g.proposeAddition(claude, 'One', 'r', evidence, 0).recorded, true);
  assert.equal(g.proposeAddition(claude, 'One', 'r', evidence, 1).recorded, false);
  assert.throws(() => g.proposeAddition(claude, 'Three', 'r', evidence, promptingLimits.proposalsPerPrompt), /At most/);

  const research = g.proposeFromResearch(claude, 'A whole new guide.', ['https://platform.claude.com/docs'], 'p');
  const before = g.active(claude)!.version;
  g.save(claude, 'Edited meanwhile.', before);
  const stale = g.pending().find(row => row.id === research.id)!;
  assert.notEqual(stale.base_version, g.active(claude)!.version);
  assert.equal(g.approve(research.id!, 'Reviewed text.').text, 'Reviewed text.');
  assert.throws(() => g.approve(research.id!), /no longer pending/);

  for (let i = g.pendingCount(); i < promptingLimits.pendingProposals; i++) g.proposeAddition(claude, `fill ${i}`, 'r', evidence, 0);
  assert.throws(() => g.proposeAddition(claude, 'overflow', 'r', evidence, 0), /Too many/);
  assert.deepEqual(lineDiff('a\nb\nc', 'a\nc\nd'), [{ op: ' ', text: 'a' }, { op: '-', text: 'b' }, { op: ' ', text: 'c' }, { op: '+', text: 'd' }]);
});

test('delegations record their brief, guide versions and outcome; proposals never block the chat', async t => {
  const prompts: RunRequest[] = [];
  const events: Record<string, unknown>[] = [];
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    prompts.push(r);
    if (r.role === 'worker') {
      await assert.rejects(s.engine.tool(r.mcpToken, 'propose_prompt_guide_change', { provider: 'claude', addition: 'x', reason: 'y' }), /unavailable/);
      yield { type: 'usage', usage: { input: 40, output: 2, cacheRead: 0, cacheWrite: 0, estimated: false } };
      yield { type: 'done' }; return;
    }
    const worker = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'Fix the parser', context: 'src/parse.ts', reason: 'cheap', task_type: 'code' }) as { id: string };
    await s.engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
    const result = await s.engine.tool(r.mcpToken, 'propose_prompt_guide_change', { model: 'claude-haiku', addition: 'Give Haiku the file path.', reason: 'Missed the file twice', worker_id: worker.id }) as { status: string };
    assert.equal(result.status, 'pending_review');
    await assert.rejects(s.engine.tool(r.mcpToken, 'propose_prompt_guide', { provider: 'claude', text: 'x', source_urls: ['https://a.example'] }), /unavailable/);
    yield { type: 'done' };
  });
  assert.equal(await s.engine.turn(s.chat.id, 'please fix', event => events.push(event as Record<string, unknown>)), 'ok');
  const started = events.find(event => event.type === 'worker_started') as { brief: { task: string; context: string } };
  assert.deepEqual(started.brief, { task: 'Fix the parser', context: 'src/parse.ts', reason: 'cheap' });
  assert.equal(events.some(event => event.type === 'approval_required'), false);
  const page = s.engine.prompting.briefs({});
  assert.equal(page.items.length, 1);
  const brief = page.items[0];
  assert.equal(brief.original, 'please fix'); assert.equal(brief.task, 'Fix the parser'); assert.equal(brief.outcome, 'ok'); assert.equal(brief.model, 'haiku');
  assert.equal(brief.guideVersions.provider, 1); assert.equal(brief.guideVersions.model, null);
  assert.equal(s.engine.prompting.briefs({ outcome: 'failed' }).items.length, 0);
  assert.match(prompts[0].instructions, /Prompting guides for worker models/);

  const view = s.engine.promptingView();
  assert.equal(view.pendingCount, 1);
  assert.deepEqual(view.pending[0].target, { kind: 'model', provider: 'claude', model: 'haiku' });
  assert.equal(view.pending[0].sourceWorker, brief.workerId);
  const provider = view.providers.find(entry => entry.provider === 'claude')!;
  assert.deepEqual(provider.stats.map(stat => [stat.version, stat.runs, stat.ok, stat.enough]), [[1, 1, 1, false]]);
  assert.ok(provider.models.some(model => model.model === 'haiku' && model.catalogIds.includes('claude-haiku')));
  assert.equal((await s.engine.cheatSheetView()).prompting.pendingCount, 1);
});

test('research proposes guides only for its providers and marks them researched', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    if (r.prompt.includes('Check the prompting guides')) {
      const result = await s.engine.tool(r.mcpToken, 'propose_prompt_guide', { provider: 'claude', text: 'Official: state the goal first.', source_urls: ['https://platform.claude.com/docs/prompting'] }) as { recorded: boolean };
      assert.equal(result.recorded, true);
      await assert.rejects(s.engine.tool(r.mcpToken, 'propose_prompt_guide', { provider: 'claude', model: 'claude-haiku', text: 'x'.repeat(promptingLimits.modelChars + 1), source_urls: ['https://platform.claude.com/docs'] }), /limited/);
      await assert.rejects(s.engine.tool(r.mcpToken, 'propose_prompt_guide', { provider: 'claude', text: 'x', source_urls: [] }));
      await assert.rejects(s.engine.tool(r.mcpToken, 'propose_prompt_guide_change', { provider: 'claude', addition: 'x', reason: 'y' }), /unavailable/);
    }
    yield { type: 'done' };
  });
  assert.equal(s.engine.promptingView().research.dueGuides, 1);
  await s.engine.startResearch();
  while (s.engine.cheatSheet.lastResearch()?.status === 'running') await new Promise(resolve => setImmediate(resolve));
  const view = s.engine.promptingView();
  assert.equal(view.research.dueGuides, 0);
  assert.equal(view.pending[0].author, 'research');
  assert.match(view.pending[0].diff.map(line => line.op + line.text).join('\n'), /\+Official: state the goal first\./);
});

test('prompting routes need the human token; the knowledge updater and its config key are gone', async t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  const token = 'h'.repeat(40);
  const server = apiServer(s.engine, token); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = (path: string, auth = token) => fetch(`${url}${path}`, { headers: { authorization: `Bearer ${auth}` } });
  const post = (body: unknown, auth = token) => fetch(`${url}/prompting/actions`, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  for (const path of ['/prompting', '/prompting/briefs', `/prompting/versions?target=${encodeURIComponent('{"kind":"provider","provider":"claude"}')}`]) assert.equal((await get(path, 'capability')).status, 401);
  assert.equal((await post({ action: 'guide.reset', target: { kind: 'provider', provider: 'claude' } }, 'capability')).status, 401);
  assert.equal((await get('/prompting')).status, 200);
  assert.equal((await post({ action: 'guide.save', target: { kind: 'provider', provider: 'claude' }, text: 'New', baseVersion: 1 })).status, 200);
  assert.equal((await post({ action: 'guide.save', target: { kind: 'provider', provider: 'claude' }, text: 'Old base', baseVersion: 1 })).status, 409);
  const versions = await (await get(`/prompting/versions?target=${encodeURIComponent('{"kind":"provider","provider":"claude"}')}`)).json() as { version: number }[];
  assert.deepEqual(versions.map(version => version.version), [2, 1]);
  assert.equal((await get('/prompting/versions?target=nope')).status, 400);
  assert.equal((await get('/prompting/briefs?outcome=weird')).status, 400);
  assert.equal((await get('/knowledge/proposals')).status, 404);
  assert.throws(() => configSchema.parse({ workspace_roots: [s.dir], knowledge_sources: [] }), /Prompting tab/);
});
