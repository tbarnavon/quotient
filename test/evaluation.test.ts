import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { evaluationCases, evaluationCheck, evaluationSchema } from '../src/evaluation.js';
import { boundaryReference, invoiceReference, migrationReference } from './evaluation-references.js';
import { evaluationSummary, ModelCheatSheet } from '../src/cheat-sheet.js';
import { Store, type EvaluationSample } from '../src/store.js';

const references: Record<string, (files: Readonly<Record<string, string>>) => Record<string, string>> = {
  'desk-boundary-regressions': boundaryReference,
  'desk-invoice-payments': invoiceReference,
  'desk-session-id-migration': migrationReference,
  'shipment-zones': files => ({
    'quote.mjs': files['quote.mjs'].replace('lines, postalCode)', "lines, postalCode, method = 'standard')")
      .replace('zoneFor(postalCode), merchandise', 'zoneFor(postalCode), merchandise, method'),
    'shipping/rates.mjs': `const rates = { local: 500, regional: 900 };
export function deliveryCharge(zone, amount, method) {
  if (method === 'pickup') {
    if (zone !== 'local') throw new RangeError('pickup unavailable');
    return 0;
  }
  if (method !== 'standard') throw new RangeError('unknown shipping method');
  return amount >= 5000 ? 0 : rates[zone];
}`,
  }),
  'attendance-regressions': files => ({
    'attendance.mjs': files['attendance.mjs'].replace('    if (group', '    const trimmed = name.trim();\n    if (trimmed && group')
      .replace('includes(name)', 'includes(trimmed)').replace('push(name)', 'push(trimmed)'),
    'lib/day.mjs': files['lib/day.mjs'].replace('[day, month, year]', '[month, day, year]'),
    'lib/status.mjs': "export const classify = status => new Map([['P','present'],['E','excused']]).get(status);",
  }),
  'shared-catalog-formatter': files => ({
    'format/catalog.mjs': `export const formatCatalog = (items, render) =>
  items.filter(item => item.enabled).sort((a,b) => a.rank-b.rank).map(render);`,
    ...Object.fromEntries(['format/text.mjs', 'format/csv.mjs'].map(file => [
      file, "import { formatCatalog } from './catalog.mjs';\n" + files[file]
        .replace('items.filter(item => item.enabled).sort((a,b) => a.rank-b.rank)\n    .map(item => ', 'formatCatalog(items, item => '),
    ])),
  }),
  'dispatch-codebase-answers': () => ({
    'answers.json': JSON.stringify({
      nicoDestination: 'dock-7', miraDestination: 'desk-2', missingDestination: 'unassigned',
      operatorAction: 'page-operator', exhaustedAction: 'suspend', unknownAction: 'manual-review',
    }),
  }),
  'release-build-pipeline': files => ({
    'scripts/build.mjs': files['scripts/build.mjs'].replace('readFile, writeFile', 'readFile, writeFile, mkdir')
      .replace('await writeFile', "await mkdir(new URL('../out/', import.meta.url), {recursive:true});\nawait writeFile"),
    'lib/catalog.mjs': files['lib/catalog.mjs'].replace('version:0,totalCents:0', 'version:1,totalCents:items.reduce((sum,item) => sum + item.cents,0)'),
    'lib/row.mjs': files['lib/row.mjs'].replace('({id,label,cents:Math.floor', '({id,label:label.trim().toUpperCase(),cents:Math.round'),
  }),
  'parking-fee-follow-up': files => ({
    'parking/quote.mjs': files['parking/quote.mjs'].replace('  const hours = Math.floor(stayMinutes(entry, exit) / 60);', `  const minutes = stayMinutes(entry, exit);
  const hours = minutes <= 15 ? 0 : Math.ceil(minutes / 60);`),
    'parking/duration.mjs': `export function stayMinutes(entry, exit) {
  const minutes = (Date.parse(exit) - Date.parse(entry)) / 60_000;
  if (minutes < 0) throw new RangeError('exit before entry');
  return minutes;
}`,
    'parking/rates.mjs': `export const feeCents = hours => Math.floor(hours / 24) * 2000 + Math.min(2000, hours % 24 * 250);`,
  }),
  'late-renewal-reminders': files => ({
    'renewals/time/units.mjs': files['renewals/time/units.mjs'].replace('minutes: 1', 'minutes: 60'),
  }),
};

test('large fixtures contain at least 25 modules and 1200 nonblank implementation lines', () => {
  const cases = evaluationCases.filter(entry => entry.size === 'large');
  assert.equal(cases.length, 3);
  assert.equal(evaluationCases.filter(entry => entry.size === 'medium').length, 7);
  for (const entry of cases) {
    const modules = Object.entries(entry.files).filter(([file]) => file.endsWith('.mjs') && !file.startsWith('spec/'));
    const lines = modules.reduce((count, [, contents]) =>
      count + contents.split('\n').filter(line => line.trim() && !line.trimStart().startsWith('//')).length, 0);
    assert.ok(modules.length >= 25, entry.id + ': ' + modules.length + ' modules');
    assert.ok(lines >= 1200, entry.id + ': ' + lines + ' lines');
    assert.ok(Object.hasOwn(entry.files, 'TASK.md'), entry.id);
  }
});

test('hidden graders stay out of workspaces and, in root builds, out of reach of provider sessions', () => {
  const assets = statSync(new URL('../src/evaluation-fixtures/', import.meta.url));
  if (assets.uid === 0) assert.equal(assets.mode & 0o077, 0);
  for (const entry of evaluationCases.filter(entry => entry.size !== 'small')) {
    assert.ok(!Object.keys(entry.files).some(file => file.startsWith('graders/')));
  }
});

for (const entry of evaluationCases.filter(candidate => candidate.size !== 'small')) {
  test(`hidden grader rejects the initial ${entry.id} fixture and accepts the reference`, t => {
    const cwd = mkdtempSync(join(tmpdir(), 'quotient-grader-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    function write(files: Readonly<Record<string, string>>) {
      for (const [file, contents] of Object.entries(files)) {
        const path = join(cwd, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, contents);
      }
    }
    const script = evaluationCheck(entry);
    const quoted = script.replaceAll("'", "'\\''");
    assert.ok(Buffer.byteLength(`node --input-type=module -e '${quoted}'`) <= 65_536);
    const check = () => spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd, timeout: 5000, encoding: 'utf8',
    });
    write(entry.files);
    const original = check();
    assert.ifError(original.error);
    assert.equal(original.status, 1, original.stderr);
    if (entry.size === 'large') assert.match(original.stderr, /AssertionError/);
    const reference = references[entry.id](entry.files);
    write(reference);
    const fixed = check();
    assert.ifError(fixed.error);
    assert.equal(fixed.status, 0, fixed.stderr);

    if (entry.size === 'large') {
      const visibleSpecs = Object.keys(entry.files).filter(file => file.startsWith('spec/') && file.endsWith('.mjs'));
      const smoke = spawnSync(process.execPath, ['--test', ...visibleSpecs], { cwd, timeout: 5000, encoding: 'utf8' });
      assert.ifError(smoke.error);
      assert.equal(smoke.status, 0, smoke.stdout + smoke.stderr);
    }
    const omitted = {
      'desk-invoice-payments': ['reports/receipts.mjs'],
      'desk-boundary-regressions': Object.keys(reference),
      'desk-session-id-migration': ['state/database.mjs'],
    }[entry.id] ?? [];
    if (entry.id === 'desk-boundary-regressions') assert.equal(omitted.length, 6);
    if (entry.id === 'desk-session-id-migration') assert.ok(Object.keys(reference).length >= 12);
    for (const file of omitted) {
      write({ [file]: entry.files[file] });
      const partial = check();
      assert.ifError(partial.error);
      assert.equal(partial.status, 1, file + '\n' + partial.stderr);
      assert.match(partial.stderr, /AssertionError/, file);
      write({ [file]: reference[file] });
    }
  });
}

test('evaluation selection rejects unknown, empty and duplicate filters', () => {
  const request = { run: true, orchestrators: ['opus'], worker: 'haiku', max_tokens: 1000 };
  for (const selection of [
    { cases: ['typo'] }, { sizes: ['tiny'] }, { modes: ['direct'] }, { cases: [] },
    { cases: ['numeric-sort', 'numeric-sort'] }, { sizes: ['small', 'small'] },
    { modes: ['standalone', 'standalone'] }, { cases: ['numeric-sort'], sizes: ['large'] },
  ]) assert.equal(evaluationSchema.safeParse({ ...request, ...selection }).success, false);
  assert.equal(evaluationSchema.safeParse({ ...request, cases: ['shipment-zones'] }).success, true);
  assert.equal(evaluationSchema.safeParse({ ...request, sizes: ['small', 'medium', 'large'], modes: ['standalone'] }).success, true);
});

test('migrates a version 13 usage database and groups durable evaluation results', t => {
  const directory = mkdtempSync(join(tmpdir(), 'quotient-evaluation-db-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const original = new Store(directory);
  const oldChat = original.createChat('/existing', 'opus');
  const oldPrompt = original.prompt(oldChat.id, 'old', 'code');
  for (const [cli, input] of [['qoder', 0], ['claude', 7]] as const) {
    original.db.prepare("INSERT INTO conversations(id,prompt_id,cli,model,role,created_at,status) VALUES(?,?,?,'m','worker',1,'ok')").run(cli, oldPrompt, cli);
    original.db.prepare("INSERT INTO calls VALUES(?,?,1,1,?,0,0,0,0,'ok',NULL,NULL)").run(cli, cli, input);
  }
  original.close();
  const oldDatabase = new DatabaseSync(join(directory, 'usage.db'));
  oldDatabase.exec('DROP TABLE chat_evaluation_costs; DROP TABLE evaluation_samples; ALTER TABLE calls DROP COLUMN credits; PRAGMA user_version=13');
  oldDatabase.close();

  const store = new Store(directory);
  t.after(() => store.close());
  assert.deepEqual({ ...store.chat(oldChat.id) }, oldChat);
  assert.deepEqual(store.evaluationResults(), []);
  // Counts the Qoder CLI hid were never a measurement.
  assert.deepEqual(store.db.prepare('SELECT id,estimated,credits FROM calls ORDER BY id').all().map(row => ({ ...row })),
    [{ id: 'claude', estimated: 0, credits: null }, { id: 'qoder', estimated: 1, credits: null }]);
  const sample: EvaluationSample = {
    runId: 'run-1', ts: 1, caseId: 'shipment-zones', size: 'medium', mode: 'standalone',
    model: 'opus', worker: 'haiku', routingFingerprint: 'v1', status: 'ok', quality: 'passed',
    tokens: 10, measuredTokens: 10, estimatedTokens: 0, fullyMeasured: true, parentTokens: 10, workerTokens: 0,
    delegations: 0, escalations: 0, duration_ms: 20, quotaBefore: [], quotaAfter: [],
  };
  store.saveEvaluationSample(sample);
  store.saveEvaluationSample({ ...sample, caseId: 'other', quality: 'failed' });
  store.saveEvaluationSample({ ...sample, runId: 'run-2', fullyMeasured: false, estimatedTokens: 50, tokens: 60 });
  store.saveEvaluationSample({ ...sample, runId: 'run-3', status: 'cancelled', quality: 'not_run' });
  assert.equal(store.evaluationResults()[0].averageTokens, null);
  store.saveEvaluationSample({ ...sample, runId: 'run-4', measuredTokens: 40, tokens: 40 });
  assert.equal(store.evaluationResults()[0].averageTokens, null);
  store.saveEvaluationSample({ ...sample, runId: 'run-4', caseId: 'another' });
  store.saveEvaluationSample({ ...sample, routingFingerprint: 'v2', caseId: 'third' });
  const [first, second] = store.evaluationResults();
  assert.deepEqual({ ...first }, {
    size: 'medium', mode: 'standalone', orchestrator: 'opus', worker: 'haiku', routingFingerprint: 'v1',
    runs: 4, samples: 6, gradedSamples: 5, passed: 4, passRate: 0.8,
    measuredSamples: 3, averageTokens: 20, averageDurationMs: 20,
  });
  assert.equal(second.routingFingerprint, 'v2');
  assert.equal(second.averageTokens, null);
});

test('cheat-sheet summaries attribute standalone and full-delegation runs to the working model', t => {
  const directory = mkdtempSync(join(tmpdir(), 'quotient-evaluation-model-'));
  const store = new Store(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const sheet = new ModelCheatSheet(store);
  const summary = (id: string) => evaluationSummary(sheet.evaluations().filter(row => row.modelId === id));
  assert.equal(summary('parent'), undefined);
  const sample: EvaluationSample = {
    runId: 'direct', ts: 1, caseId: 'a', size: 'small', mode: 'standalone',
    model: 'parent', worker: 'worker', routingFingerprint: 'v1', status: 'ok', quality: 'passed',
    tokens: 100, measuredTokens: 100, estimatedTokens: 0, fullyMeasured: true, parentTokens: 100, workerTokens: 0,
    delegations: 0, escalations: 0, duration_ms: 20, quotaBefore: [], quotaAfter: [],
  };
  store.saveEvaluationSample(sample);
  const delegated: EvaluationSample = { ...sample, mode: 'delegated', delegations: 1, parentTokens: 80, workerTokens: 20 };
  store.saveEvaluationSample(delegated);
  store.saveEvaluationSample({ ...delegated, runId: 'estimated', fullyMeasured: false });
  store.saveEvaluationSample({ ...delegated, runId: 'failed', quality: 'failed', duration_ms: 40 });
  store.saveEvaluationSample({ ...delegated, runId: 'hybrid', mode: 'orchestrated' });
  assert.equal(summary('parent')?.passed, 1);
  assert.equal(summary('worker')?.averageTokens, null);
  store.saveEvaluationSample({ ...delegated, runId: 'measured', workerTokens: 40 });
  assert.equal(summary('worker')?.averageTokens, null);
  store.saveEvaluationSample({ ...delegated, runId: 'third', size: 'medium', workerTokens: 60 });
  assert.deepEqual(summary('worker'), {
    samples: 5, gradedSamples: 5, passed: 4, averageTokens: 40, averageDurationMs: 24,
    bySize: [
      { size: 'small', samples: 4, gradedSamples: 4, passed: 3, averageTokens: null, averageDurationMs: 25 },
      { size: 'medium', samples: 1, gradedSamples: 1, passed: 1, averageTokens: null, averageDurationMs: 20 },
    ],
  });
});

const calibrationSample: EvaluationSample = {
  runId: 'pilot', ts: 1, caseId: 'a', size: 'small', mode: 'standalone',
  model: 'parent', worker: 'worker', routingFingerprint: 'v1', status: 'ok', quality: 'passed',
  tokens: 1000, measuredTokens: 2000, estimatedTokens: 0, fullyMeasured: true, parentTokens: 2000, workerTokens: 0,
  delegations: 0, escalations: 0, duration_ms: 20, quotaBefore: [], quotaAfter: [],
};

test('cost calibration uses measured shared cases and includes failed attempt budget tokens', t => {
  const directory = mkdtempSync(join(tmpdir(), 'quotient-cost-cases-'));
  const store = new Store(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const sheet = new ModelCheatSheet(store);
  const catalog = [
    { id: 'parent', provider: 'claude', model: 'opus' },
    { id: 'worker', provider: 'claude', model: 'haiku' },
    { id: 'unmatched', provider: 'claude', model: 'sonnet' },
  ];
  const costs = () => sheet.evaluationCostFactors(catalog);
  for (const caseId of ['a', 'b', 'c', 'parent-only']) {
    store.saveEvaluationSample({ ...calibrationSample, caseId }, { parent: 100, worker: 0 });
  }
  assert.equal(costs().size, 0);
  for (const caseId of ['d', 'e', 'f']) {
    store.saveEvaluationSample({ ...calibrationSample, model: 'unmatched', caseId }, { parent: 300, worker: 0 });
  }
  const delegated: EvaluationSample = {
    ...calibrationSample, mode: 'delegated', delegations: 1, workerTokens: 300, parentTokens: 1700,
  };
  for (const caseId of ['a', 'b', 'worker-only']) {
    store.saveEvaluationSample({ ...delegated, caseId }, { parent: 970, worker: 30 });
  }
  store.saveEvaluationSample({ ...delegated, caseId: 'c', runId: 'legacy' });
  assert.equal(costs().size, 0);
  store.saveEvaluationSample({ ...delegated, caseId: 'c' }, { parent: 970, worker: 30 });
  store.saveEvaluationSample({ ...delegated, runId: 'failed', quality: 'failed' }, { parent: 940, worker: 60 });
  store.saveEvaluationSample({ ...delegated, caseId: 'worker-only', runId: 'estimated', fullyMeasured: false }, { parent: 940, worker: 60 });
  assert.deepEqual([...costs()].sort(([a], [b]) => a.localeCompare(b)), [
    ['claude\u0000haiku', { factor: 2 / 3, cases: 3 }],
    ['claude\u0000opus', { factor: 4 / 3, cases: 3 }],
  ]);
  assert.equal(sheet.evaluationCostFactors([{ ...catalog[0], id: 'worker' }, catalog[0]]).size, 0);
  store.saveEvaluationSample({ ...delegated, caseId: 'b', runId: 'unmeasured-failure', fullyMeasured: false, quality: 'failed' }, { parent: 940, worker: 60 });
  assert.equal(costs().size, 0);
});

test('migration keeps version 15 evaluations but leaves their role budget usage unmeasured', t => {
  const directory = mkdtempSync(join(tmpdir(), 'quotient-cost-migration-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const original = new Store(directory);
  original.saveEvaluationSample(calibrationSample);
  original.close();
  const oldDatabase = new DatabaseSync(join(directory, 'usage.db'));
  oldDatabase.exec(`
    DROP TABLE chat_evaluation_costs;
    ALTER TABLE evaluation_samples DROP COLUMN parent_budget_tokens;
    ALTER TABLE evaluation_samples DROP COLUMN worker_budget_tokens;
    PRAGMA user_version=15;
  `);
  oldDatabase.close();

  const store = new Store(directory);
  t.after(() => store.close());
  assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, 18);
  assert.deepEqual({ ...store.db.prepare('SELECT parent_budget_tokens,worker_budget_tokens FROM evaluation_samples').get() },
    { parent_budget_tokens: null, worker_budget_tokens: null });
  assert.equal(store.evaluationResults()[0].passed, 1);
});
