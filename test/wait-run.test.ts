import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { GitHub, logExcerpt, waitRunSchema, type RunWait } from '../src/github.js';
import { HttpError } from '../src/http.js';
import { Orchestrator } from '../src/orchestrator.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';
import { toolTitle } from '../src/worker-view.js';

const run = (status: string, conclusion: string | null = null, id = 7) => ({ id, name: 'CI', status, conclusion, html_url: `https://github.com/a/b/actions/runs/${id}`,
  path: '.github/workflows/ci.yml', head_sha: 'f'.repeat(40), head_branch: 'main', event: 'push', workflow_id: 3 });
const job = (name: string, status: string, conclusion: string | null = null, id = 1) => ({ id, name, status, conclusion, html_url: `https://github.com/a/b/job/${id}`,
  started_at: '2026-01-01T00:00:00Z', completed_at: status === 'completed' ? '2026-01-01T00:01:30Z' : null, steps: conclusion === 'failure' ? [{ name: 'Test', number: 3 }] : [] });
type Answer = object | string | Error;
/** A GitHub that answers each API path from a queue; the last answer of a queue stays. */
function fake(answers: (path: string) => Answer[] | undefined) {
  const github = new GitHub(), asked: string[] = [], queues = new Map<string, Answer[]>();
  github.run = async args => {
    const path = args.args[1]!; asked.push(path);
    if (!queues.has(path)) queues.set(path, answers(path) ?? [new Error('gh: Not Found (HTTP 404)')]);
    const queue = queues.get(path)!, answer = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (answer instanceof HttpError) throw answer;
    if (answer instanceof Error) return { stdout: '', stderr: answer.message, exitCode: 1, timedOut: false };
    return { stdout: typeof answer === 'string' ? answer : JSON.stringify(answer), stderr: '', exitCode: 0, timedOut: false };
  };
  return { github, asked };
}
const base = 'repos/a/b/', runPath = `${base}actions/runs/7`, jobsPath = `${runPath}/jobs?filter=latest&per_page=100`;
const wait = (extra: Partial<RunWait> = {}): RunWait => ({ signal: new AbortController().signal, maxMs: 5000, intervalMs: 5, findMs: 100, ...extra });
const args = (value: object) => waitRunSchema.parse({ repo: 'a/b', ...value });

test('a run is waited for until it completes, with a compact report', async () => {
  const { github } = fake(path => path === runPath ? [run('queued'), run('in_progress'), run('completed', 'success')]
    : path === jobsPath ? [{ total: 1, jobs: [job('build', 'queued')] }, { total: 1, jobs: [job('build', 'in_progress')] }, { total: 1, jobs: [job('build', 'completed', 'success')] }] : undefined);
  assert.deepEqual(await github.waitForRun(args({ run_id: 7 }), wait()), {
    returned_because: 'completed', run_id: 7, workflow: 'CI', status: 'completed', conclusion: 'success', url: 'https://github.com/a/b/actions/runs/7', commit: 'f'.repeat(40),
    jobs: [{ name: 'build', status: 'completed', conclusion: 'success', seconds: 90 }],
  });
});

test('a failed job returns early with its steps, annotations and the end of its log, unless the full end was asked for', async () => {
  const log = [...Array.from({ length: 200 }, (_, i) => `2026-01-01T00:00:00.000Z line ${i}`), '2026-01-01T00:00:01.000Z ##[error]Process completed with exit code 1.', '2026-01-01T00:00:02.000Z cleanup'].join('\n');
  const answers = (path: string) => path === runPath ? [run('in_progress'), run('completed', 'failure')]
    : path === jobsPath ? [{ total: 2, jobs: [job('lint', 'in_progress', null, 1), job('unit', 'completed', 'failure', 2)] }]
    : path === `${base}check-runs/2/annotations` ? [['test/a.ts:3 expected 1']] : path === `${base}actions/jobs/2/logs` ? [log] : undefined;
  const early = await fake(answers).github.waitForRun(args({ run_id: 7 }), wait());
  assert.equal(early.returned_because, 'job_failed'); assert.equal(early.status, 'in_progress');
  const failed = early.jobs![0]!;
  assert.deepEqual([failed.name, failed.failed_steps, failed.annotations], ['unit', ['Test'], ['test/a.ts:3 expected 1']]);
  assert.match(failed.log_excerpt!, /^line 161\n[\s\S]*exit code 1\.$/);
  const full = await fake(answers).github.waitForRun(args({ run_id: 7, until_complete: true }), wait());
  assert.equal(full.returned_because, 'completed'); assert.equal(full.conclusion, 'failure');
  assert.ok(logExcerpt('x'.repeat(300).concat('\n').repeat(100)).length <= 2500);
});

test('a run that is not there yet is waited for, by commit and workflow, and not for ever', async () => {
  const sha = 'f'.repeat(40), list = `${base}actions/runs?head_sha=${sha}&per_page=50`;
  const done = (path: string) => path === runPath ? [run('completed', 'success')] : path === jobsPath ? [{ total: 0, jobs: [] }] : undefined;
  const late = fake(path => path === `${base}commits/fffffff` ? [new Error('gh: No commit found (HTTP 422)'), { sha }]
    : path === list ? [[], [{ ...run('queued', null, 9), name: 'Docs', path: '.github/workflows/docs.yml' }, run('queued')]] : done(path));
  const report = await late.github.waitForRun(args({ commit: 'fffffff', workflow: 'ci.yml' }), wait());
  assert.equal(report.returned_because, 'completed'); assert.equal(report.run_id, 7);
  const missing = await fake(() => undefined).github.waitForRun(args({ run_id: 7 }), wait({ findMs: 30 }));
  assert.equal(missing.returned_because, 'not_found');
  assert.equal(waitRunSchema.safeParse({ repo: 'a/b' }).success, false);
});

test('transient errors and rate limits are retried; refusals are not', async () => {
  const flaky = fake(path => path === runPath ? [new Error('HTTP 502: Bad Gateway'), new Error('error connecting to api.github.com'), run('completed', 'success')]
    : path === jobsPath ? [{ total: 0, jobs: [] }] : undefined);
  assert.equal((await flaky.github.waitForRun(args({ run_id: 7 }), wait())).returned_because, 'completed');
  const limited = await fake(() => [new Error('gh: API rate limit exceeded for user (HTTP 403)')]).github.waitForRun(args({ run_id: 7 }), wait({ maxMs: 50 }));
  assert.equal(limited.returned_because, 'max_wait'); assert.match(limited.last_error!, /rate limit/);
  await assert.rejects(fake(() => [new Error('gh: Resource not accessible (HTTP 403)')]).github.waitForRun(args({ run_id: 7 }), wait()), /not accessible/);
  await assert.rejects(fake(() => [new HttpError(401, 'GitHub is not signed in.')]).github.waitForRun(args({ run_id: 7 }), wait()), /not signed in/);
});

function setup(t: TestContext, script: (engine: Orchestrator, r: RunRequest) => AsyncIterable<ProviderEvent>, budget: object = {}) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-wait-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state')), config = configSchema.parse({ workspace_roots: [dir], budget });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }) };
  let engine: Orchestrator;
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    run: r => script(engine, r), auth: async () => ({ loggedIn: true, detail: 'test' }) };
  engine = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools');
  engine.runPollMs = 100; engine.runFindMs = 200;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { engine, chat: store.createChat(dir, orchestratorSelection) };
}
const running = (path: string) => path === runPath ? [run('in_progress')] : path === jobsPath ? [{ total: 1, jobs: [job('build', 'in_progress')] }] : undefined;

test('the wait needs no task list, does not look like silence and ends when the user sends a message', async t => {
  let asked = 0, prompts = 0, refused = '';
  const s = setup(t, async function* (engine, r) {
    if (++prompts > 1) { assert.match(r.prompt, /hurry/); yield { type: 'done' }; return; }
    await engine.tool(r.mcpToken, 'wait_github_run', { repo: 'a/b', run_id: 7 }).catch(error => { refused = error.message; throw error; });
  }, { timeout_ms: 1000 });
  const { github } = fake(running), answer = github.run.bind(github);
  // Past the turn's one-second silence limit, and only then the message.
  github.run = async (...call) => { if (++asked === 30) s.engine.steer(s.chat.id, 'hurry'); return answer(...call); };
  s.engine.github = github;
  assert.equal(await s.engine.turn(s.chat.id, 'follow the release', () => {}), 'ok');
  assert.match(refused, /new message/); assert.equal(prompts, 2); assert.ok(asked >= 30);
});

test('cancelling the turn ends the wait, and workers may wait too', async t => {
  const s = setup(t, async function* (engine, r) {
    assert.ok(r.toolNames!.includes('wait_github_run'));
    if (r.role === 'worker') { await engine.tool(r.mcpToken, 'wait_github_run', { repo: 'a/b', run_id: 7 }); return; }
    const { id } = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'watch', context: '' }) as { id: string };
    await engine.tool(r.mcpToken, 'wait_worker', { id });
    r.signal.throwIfAborted(); yield { type: 'done' };
  });
  s.engine.taskListRequired = false;
  const { github } = fake(running), answer = github.run.bind(github);
  let asked = 0;
  github.run = async (...call) => { if (++asked === 6) s.engine.stop(s.chat.id); return answer(...call); };
  s.engine.github = github;
  const started = Date.now();
  assert.equal(await s.engine.turn(s.chat.id, 'watch', () => {}), 'cancelled');
  assert.ok(Date.now() - started < 4000);
});

test('the wait has a title that names the run', () => {
  assert.equal(toolTitle('mcp__quotient__wait_github_run', { repo: 'a/b', run_id: 7 }), 'Wait for GitHub run a/b 7');
});
