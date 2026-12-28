import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readUsageSql } from '../src/analytics-query.js';
import { configSchema } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import { allowedTools } from '../src/orchestrator/tool-schemas.js';
import type { Sandbox } from '../src/spawner.js';
import { bugsPerPrompt, Store } from '../src/store.js';
import { orchestratorSelection, type Event, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

test('the orchestrator and its workers report Quotient bugs, which the chat shows and read_sql lists', async t => {
  const root = mkdtempSync(join(tmpdir(), 'quotient-bugs-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: 'full-access' } });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }) };
  const results: unknown[] = [];
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    run: async function* (r: RunRequest): AsyncIterable<ProviderEvent> {
      const report = async (args: object) => { results.push(await engine.tool(r.mcpToken, 'report_bug', args)); };
      if (r.role === 'worker') await report({ summary: 'exec lost\nits output', details: 'Expected text, got none.', tool: 'exec' });
      else {
        const worker = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'look', context: '' }) as { id: string };
        await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
        await report({ summary: 'Exec lost\nits output', details: 'Again.', tool: 'exec' });
        for (let i = 1; i <= bugsPerPrompt; i++) await report({ summary: `problem ${i}`, details: 'Details.' });
      }
      yield { type: 'done' };
    },
  };
  const engine = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });

  const events: Event[] = [];
  assert.equal(await engine.turn(store.createChat(dir, orchestratorSelection).id, 'go', event => { events.push(event); }), 'ok');
  assert.deepEqual(results.map(result => (result as { recorded: boolean }).recorded), [true, false, true, true, true, true, false]);
  const notices = events.filter(event => event.type === 'bug_report');
  assert.equal(notices.length, bugsPerPrompt);
  assert.match(String(notices[0]!.text), /^Worker .+ reported a Quotient bug \(exec\): exec lost its output$/);
  assert.doesNotMatch(String(notices[1]!.text), /^Worker/);

  const { rows } = await readUsageSql(store.path, 'SELECT role,model,tool,summary,details FROM bug_reports ORDER BY ts');
  assert.equal(rows.length, bugsPerPrompt);
  assert.deepEqual({ ...rows.find(row => row.role === 'worker') }, { role: 'worker', model: 'claude-haiku', tool: 'exec', summary: 'exec lost\nits output', details: 'Expected text, got none.' });
});

test('evaluations and remote work are not offered report_bug', () => {
  const offered = (role: string, turn: object) => allowedTools({ role, turn } as unknown as Parameters<typeof allowedTools>[0], { images: () => false, environments: () => false }).includes('report_bug');
  assert.ok(offered('orchestrator', { orchestratorMode: 'fast' }) && offered('orchestrator', {}) && offered('worker', {}));
  for (const turn of [{ remote: {} }, { research: {} }, { evaluation: { mode: 'standalone' } }]) assert.ok(!offered('orchestrator', turn) && !offered('worker', turn));
});
