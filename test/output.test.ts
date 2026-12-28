import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readUsageSql } from '../src/analytics-query.js';
import { configSchema } from '../src/config.js';
import { GitHub, waitRunSchema } from '../src/github.js';
import { postTool } from '../src/http.js';
import { Orchestrator, remoteTools, workerTools, directTools, orchestratorTools } from '../src/orchestrator.js';
import { boundedOutput, dropProgress, plainResult, readPage, shapeOutput, stripControl, type Streams } from '../src/output.js';
import { cargoTest, commandFilter, diffFiles, githubFilter, jest, jsonList, mergeRepeats, nodeTest, pytest, searchMatches, simpleCommand, vitest } from '../src/output-filters.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

const output = (stdout: string, stderr = '', exitCode = 0, truncated = false) => ({ stdout, stderr, exitCode, timedOut: false, truncated });
const numbered = (count: number, text = 'row') => Array.from({ length: count }, (_, i) => `${text} ${i}`).join('\n');
const none = (): string => { throw new Error('Nothing should be stored'); };

test('captured output is bounded and keeps both ends without splitting a character', () => {
  const small = boundedOutput(100); small.push(Buffer.from('all of it'));
  assert.equal(small.text(), 'all of it'); assert.equal(small.dropped(), false);
  const big = boundedOutput(1000);
  big.push(Buffer.from('START'));
  for (let i = 0; i < 500; i++) big.push(Buffer.from('é€😀'));
  big.push(Buffer.from('the error at the END'));
  const text = big.text();
  assert.equal(big.dropped(), true);
  assert.match(text, /^START[\s\S]*\[… \d+ bytes not captured …\][\s\S]*the error at the END$/);
  assert.doesNotMatch(text, /\uFFFD/);
  assert.ok(Buffer.byteLength(text) < 1100);
  const chunk = boundedOutput(100); chunk.push(Buffer.alloc(10_000, 'x')); chunk.push(Buffer.from('end'));
  assert.ok(chunk.text().length < 200); assert.ok(chunk.text().endsWith('end'));
});

test('colour codes, redraws and progress go; errors stay', () => {
  assert.equal(stripControl('\x1b[31mred\x1b[0m \x1b]0;title\x07x\r\nnext\nstep 1\rstep 2\rdone\r\nkept\r'), 'red x\nnext\ndone\nkept');
  const log = ['   Compiling serde v1.0.1', '   Compiling demo v0.1.0 (/x)', 'error[E0308]: mismatched types', '  Downloading requests-2.31.0-py3-none-any.whl (62 kB)', 'Get:1 http://deb.debian.org trixie InRelease', 'E: Unable to locate package x', 'Setting up jq (1.7) ...'].join('\n');
  assert.equal(dropProgress(log), '[… 2 progress lines omitted …]\nerror[E0308]: mismatched types\n[… 2 progress lines omitted …]\nE: Unable to locate package x\n[… 1 progress line omitted …]');
});

test('hostile whitespace and carriage returns do not stall cleaning', () => {
  const started = Date.now();
  dropProgress(`${' '.repeat(498)}x\n`.repeat(2000));
  stripControl('\r'.repeat(1_000_000));
  assert.ok(Date.now() - started < 5000);
  assert.equal(dropProgress('  [##########          ]  50%'), '[… 1 progress line omitted …]');
  assert.match(commandFilter('pip install x')!({ stdout: `Collecting a\n${'same\n'.repeat(5)}`, stderr: '' }, 0)!.stdout!, /^\[… 1 progress line omitted …\]\nsame\n\[… 4 more identical/);
});

test('a result that fits is unchanged, and nothing returned is larger than the raw output', () => {
  const raw = output('short\n', 'warn\n');
  assert.equal(shapeOutput(raw, none), raw);
  const colour = output('\x1b[31mx\x1b[0m');
  assert.equal(shapeOutput(colour, none), colour);
  assert.equal(shapeOutput(output('Setting up a (1)'), none).stdout, 'Setting up a (1)');
});

test('shortened results keep the start and the end, show more on failure and store the original', () => {
  const kept: string[] = [], keep = (text: string) => { kept.push(text); return '11111111-1111-1111-1111-111111111111'; };
  const stdout = numbered(20_000);
  const ok = shapeOutput(output(stdout), keep), failed = shapeOutput(output(stdout, 'fatal: the reason', 2), keep);
  for (const result of [ok, failed]) {
    assert.match(result.stdout, /^row 0\n[\s\S]*\[… \d+ lines, \d+ characters omitted …\]\n[\s\S]*row 19999$/);
    assert.equal(result.output_id, '11111111-1111-1111-1111-111111111111');
    assert.match(result.shortened!, /left out/);
  }
  assert.ok(JSON.stringify(ok).length <= 16_000 && JSON.stringify(ok).length > 13_000);
  assert.ok(JSON.stringify(failed).length <= 40_000 && JSON.stringify(failed).length > 36_000);
  assert.equal(failed.exitCode, 2); assert.equal(failed.stderr, 'fatal: the reason');
  const [head, tail] = failed.stdout.split(/\n\[… .*omitted …\]\n/);
  assert.ok(tail!.length > head!.length * 2);
  assert.deepEqual(kept, [stdout, `${stdout}\n[stderr]\nfatal: the reason`]);
});

test('heavily escaped output stays below 50,000 characters of JSON', () => {
  const nasty = ['\x01\x02"\\'.repeat(300_000), '"\\\t'.repeat(100_000).concat('\n').repeat(3), 'é\u2028😀\uD800'.repeat(50_000)];
  for (const stdout of nasty) for (const exitCode of [0, 1]) {
    const result = shapeOutput({ ...output(stdout, stdout, exitCode), blocked_domains: Array.from({ length: 50 }, (_, i) => `host-${i}.example.com`) }, () => '11111111-1111-1111-1111-111111111111');
    const size = JSON.stringify(result).length;
    assert.ok(size <= (exitCode ? 40_000 : 16_000), `${size}`);
    assert.match(result.stdout, /omitted/);
  }
});

test('read_output pages by line, searches literally and can reach all of a huge line', () => {
  const text = `${numbered(1200)}\n`;
  const first = readPage('id', text);
  assert.equal(first.total_lines, 1200); assert.equal(first.next_offset, 501); assert.match(first.lines, /^1\trow 0\n/);
  const last = readPage('id', text, 1001, 500);
  assert.equal(last.next_offset, undefined); assert.match(last.lines, /1200\trow 1199$/);
  assert.equal(readPage('id', text, 5000).lines, '');
  const found = readPage('id', 'a.*b\naaab\nxa.*by', 1, 1, 'a.*b');
  assert.deepEqual([found.matches, found.lines, found.next_offset], [2, '1\ta.*b', 3]);
  // Escaped text is paged by what it costs, and a match across a split line is found.
  const line = `${'\x01'.repeat(3998)}NEEDLE${'\x01'.repeat(100_000)}`;
  assert.equal(readPage('id', line, 1, 500, 'NEEDLE').matches, 1);
  let offset: number | undefined = 1, seen = '';
  while (offset) {
    const page = readPage('id', line, offset);
    assert.ok(JSON.stringify(page).length < 50_000);
    seen += page.lines.split('\n').map(row => row.slice(row.indexOf('\t') + 1)).join('');
    offset = page.next_offset;
  }
  assert.equal(seen, line);
});

const nodeSpec = `▶ s
  ✔ good (1.4ms)
  ✖ bad one (1.6ms)
✖ s (6ms)
✖ other bad (0.3ms)
ℹ tests 3
ℹ suites 1
ℹ pass 1
ℹ fail 2
ℹ cancelled 0
ℹ skipped 0

✖ failing tests:

test at a.test.mjs:2:39
✖ bad one (1.647762ms)
  AssertionError [ERR_ASSERTION]: 1 == 2
      at TestContext.<anonymous> (file:///tmp/nt/a.test.mjs:2:65)

test at a.test.mjs:3:1
✖ other bad (0.302619ms)
  Error: boom
`;
const nodeTap = `TAP version 13
# Subtest: s
    not ok 1 - bad one
      ---
      failureType: 'testCodeFailure'
      error: '1 == 2'
      ...
    1..1
not ok 1 - s
  ---
  type: 'suite'
  failureType: 'subtestsFailed'
  ...
# tests 1
# suites 1
# pass 0
# fail 1
`;

test('node --test: counts and warnings on success, every failing name with details on failure', () => {
  const passed = nodeTest(`✔ a (1ms)\n(node:1) ExperimentalWarning: careful\nℹ tests 1\nℹ pass 1\nℹ fail 0\n`, 0)!;
  assert.match(passed, /tests 1, pass 1, fail 0/); assert.match(passed, /ExperimentalWarning/); assert.doesNotMatch(passed, /✔/);
  const failed = nodeTest(nodeSpec, 1)!;
  assert.match(failed, /Failing tests \(2\):\n- bad one \(a\.test\.mjs:2:39\)\n- other bad \(a\.test\.mjs:3:1\)/);
  assert.match(failed, /1 == 2/); assert.match(failed, /Error: boom/);
  const tap = nodeTest(nodeTap, 1)!;
  assert.match(tap, /Failing tests \(1\):\n- bad one/);
  // Doubtful: no summary, two summaries, an exit code that disagrees, or names that are missing.
  assert.equal(nodeTest('SyntaxError: bad', 1), undefined);
  assert.equal(nodeTest(`${nodeSpec}${nodeSpec}`, 1), undefined);
  assert.equal(nodeTest(nodeSpec, 0), undefined);
  assert.equal(nodeTest('ℹ tests 1\nℹ pass 1\nℹ fail 0', 1), undefined);
  assert.equal(nodeTest(nodeSpec.split('✖ failing tests:')[0]!, 1), undefined);
  assert.equal(nodeTest('ℹ tests 0\nℹ pass 0\nℹ fail 0', 0), undefined);
});

test('every failing test is named, and details are limited to ten', () => {
  const failures = Array.from({ length: 400 }, (_, i) => `test at a.ts:${i}:1\n✖ case ${i} (1ms)\n  Error: ${'"'.repeat(5000)}`).join('\n\n');
  const text = nodeTest(`ℹ tests 400\nℹ pass 0\nℹ fail 400\n\n✖ failing tests:\n\n${failures}`, 1)!;
  for (let i = 0; i < 400; i++) assert.ok(text.includes(`- case ${i} (a.ts:${i}:1)`));
  assert.match(text, /details of 3\d\d of 400 failures omitted/);
  assert.match(text, /characters of this failure omitted/);
  assert.ok(JSON.stringify(text).length < 38_000);
});

test('pytest: names and details, and a collection error is never success', () => {
  const run = `collected 3 items
=================================== FAILURES ===================================
_____________________________ TestX.test_in_class ______________________________
E   ValueError: boom
_____________________________ test_param[a b - c.d] _____________________________
E   assert False
=========================== short test summary info ============================
FAILED test_a.py::TestX::test_in_class - ValueError: boom
FAILED test_a.py::test_param[a b - c.d] - assert False
==================== 2 failed, 1 passed, 1 warning in 0.09s ====================`;
  const failed = pytest(run, 1)!;
  assert.match(failed, /2 failed, 1 passed, 1 warning/);
  assert.match(failed, /--- test_a\.py::TestX::test_in_class - ValueError: boom\nE   ValueError/);
  assert.match(failed, /--- test_a\.py::test_param\[a b - c\.d\] - assert False\nE   assert False/);
  assert.match(pytest('3 passed in 0.12s', 0)!, /3 passed/);
  const collection = `==================================== ERRORS ====================================\n________________________ ERROR collecting test_b.py ________________________\nImportError: no module\nERROR test_b.py\n=============================== 1 error in 0.10s ===============================`;
  assert.match(pytest(collection, 2)!, /Failing tests \(1\):\n- test_b\.py[\s\S]*ImportError/);
  assert.equal(pytest('============================ no tests ran in 0.01s =============================', 5), undefined);
  assert.equal(pytest('ImportError while loading conftest', 4), undefined);
  assert.equal(pytest('==================== 2 failed in 0.09s ====================', 1), undefined);
});

test('cargo test: sums the binaries; a crash or compile error is not parsed', () => {
  const ok = 'running 1 test\ntest a ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n';
  assert.match(cargoTest(`${ok}${ok}`, 0)!, /passed 2, failed 0, ignored 0 \(2 test binaries\)/);
  const failing = 'running 2 tests\ntest tests::ok ... ok\ntest tests::bad ... FAILED\n\nfailures:\n\n---- tests::bad stdout ----\n\nassertion `left == right` failed\n\nfailures:\n    tests::bad\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured\n';
  assert.match(cargoTest(failing, 101)!, /- tests::bad[\s\S]*left == right/);
  const quiet = failing.replace('test tests::ok ... ok\ntest tests::bad ... FAILED', '. 1/2\ntests::bad --- FAILED');
  assert.match(cargoTest(quiet, 101)!, /- tests::bad/);
  assert.equal(cargoTest(`${ok}running 3 tests\ntest x ... ok\n`, 101), undefined);
  assert.equal(cargoTest('error[E0308]: mismatched types', 101), undefined);
  assert.equal(cargoTest(ok, 101), undefined);
});

test('vitest and jest: failing tests and files that did not load are named; anything unclear is not parsed', () => {
  const run = ` FAIL  broken.test.js [ broken.test.js ]
Error: Cannot find module './nope'
⎯⎯⎯⎯[1/3]⎯

 FAIL  a.test.js > s > bad one
AssertionError: expected 1 to be 2
⎯⎯⎯⎯[2/3]⎯

 FAIL  a.test.js > other bad
Error: boom
⎯⎯⎯⎯[3/3]⎯

 Test Files  2 failed (2)
      Tests  2 failed | 1 passed (3)`;
  const failed = vitest(run, 1)!;
  assert.match(failed, /Failing tests \(3\)/); assert.match(failed, /- a\.test\.js > other bad/); assert.match(failed, /Cannot find module/);
  assert.match(vitest(' Test Files  1 passed (1)\n      Tests  4 passed (4)', 0)!, /4 passed/);
  assert.equal(vitest(' Test Files  1 passed (1)\n      Tests  4 passed (4)\n     Errors  1 error', 1), undefined);
  assert.equal(vitest(' Test Files  1 failed (1)\n      Tests  1 failed (1)', 1), undefined);
  const jestRun = `FAIL j/broken.test.js
  ● Test suite failed to run

    Cannot find module './nope'

FAIL j/a.test.js
  ● Console

    console.warn
      careful

  ● s › bad one

    expect(received).toBe(expected)

  ● other bad

    boom

Test Suites: 2 failed, 2 total
Tests:       2 failed, 1 passed, 3 total`;
  const report = jest(jestRun, 1)!;
  assert.match(report, /- j\/broken\.test\.js › Test suite failed to run/); assert.match(report, /- j\/a\.test\.js › s › bad one/); assert.match(report, /- j\/a\.test\.js › other bad/);
  assert.match(jest('Test Suites: 1 passed, 1 total\nTests:       2 passed, 2 total', 0)!, /2 passed/);
  assert.equal(jest('Test Suites: 1 failed, 1 total\nTests:       1 failed, 1 total', 1), undefined);
});

test('adjacent lines that say the same are merged in order, other numbers are data', () => {
  assert.equal(mergeRepeats('a\nretry\nretry\nretry\nb'), 'a\nretry\n[… 2 more identical lines omitted …]\nb');
  assert.equal(mergeRepeats('12:00:01 wait 5ms\n12:00:02 wait 9ms\n12:00:03 wait 1.5s\n12:00:04 wait 2s\ndone'), '12:00:01 wait 5ms\n[… 2 more similar lines omitted …]\n12:00:04 wait 2s\ndone');
  assert.equal(mergeRepeats(numbered(50)), undefined);
  assert.equal(mergeRepeats('a\na\nb\n\n\n\n'), undefined);
});

test('search results are capped per file and in total, with what was left out', () => {
  const lines = [...Array.from({ length: 40 }, (_, i) => `a.ts:${i}:x`), ...Array.from({ length: 300 }, (_, i) => `f${i}.ts:1:x`)].join('\n');
  const capped = searchMatches(lines, true)!;
  assert.equal(capped.split('\n').filter(line => !line.startsWith('[')).length, 200);
  assert.match(capped, /15 more matches in a\.ts omitted/); assert.match(capped, /125 further matches in 125 file\(s\) omitted/);
  assert.match(searchMatches(numbered(300, 'key: value'), false)!, /100 further matches/);
  assert.equal(searchMatches('a.ts:1:x', true), undefined);
  assert.equal(searchMatches(numbered(300, 'no file here'), true), undefined);
});

test('diffs keep 500 lines of each file', () => {
  const file = (name: string, size: number) => `diff --git a/${name} b/${name}\n${numbered(size, '+line')}`;
  const cut = diffFiles(`commit ${'a'.repeat(40)}\n    message\n${file('big', 700)}\n${file('small', 3)}`)!;
  assert.match(cut, /\+line 499\n\[… 200 more lines of this file’s diff omitted …\]\ndiff --git a\/small/);
  assert.match(cut, /message/);
  assert.equal(diffFiles(file('small', 3)), undefined);
  assert.equal(diffFiles(numbered(900)), undefined);
});

test('JSON lists are cut at whole items and keep their numbers', () => {
  const items = Array.from({ length: 500 }, (_, i) => `{"id":12345678901234567890${i},"text":"a,]}\\"[{ ${i}","list":[1,2]}`);
  const cut = jsonList(`[${items.join(',')}]`)!;
  const [list, note] = cut.split(/\n(?=\[… )/);
  const kept = (JSON.parse(list!) as unknown[]).length;
  assert.ok(list!.includes(items[kept - 1]!)); assert.match(note!, new RegExp(`${500 - kept} of 500 list items omitted`));
  assert.ok(JSON.stringify(cut).length < 13_000);
  assert.equal(jsonList(`[${items.join(',')}`), undefined);
  assert.equal(jsonList('[1,2]'), undefined);
  assert.equal(jsonList(`{"a":[${items.join(',')}]}`), undefined);
  assert.equal(jsonList(`["${'x'.repeat(20_000)}"]`), undefined);
});

test('command filters are only used for plain commands with known flags', () => {
  assert.deepEqual(simpleCommand('cd "/a b" && FOO=1 grep -rn \'x|y\' src'), ['grep', '-rn', 'x|y', 'src']);
  assert.deepEqual(simpleCommand('cd /a && cd b && npm test'), ['npm', 'test']);
  assert.deepEqual(simpleCommand('cd /a && npm test 2>&1'), ['npm', 'test']);
  for (const command of ['npm test | tail', 'npm test 2>/dev/null', 'npm test 2>&1 | tail', 'npm test; echo', 'npm run build && npm test', 'cd a && npm test && ls', 'echo $(date)', 'echo "`date`"', 'a\nb', 'sleep 1 &', 'x "open']) {
    assert.equal(simpleCommand(command), undefined, command);
    assert.equal(commandFilter(command), undefined, command);
  }
  const apply = (command: string, streams: Streams, exitCode = 0) => commandFilter(command)?.(streams, exitCode);
  const spec = { stdout: nodeSpec, stderr: '' };
  for (const command of ['node --test dist/test', 'npm test', 'cd x && pnpm run test']) assert.match(apply(command, spec, 1)!.stdout!, /Failing tests/, command);
  for (const command of ['node --test --unknown', 'npm test -- --x', 'cat log']) assert.equal(apply(command, spec, 1), undefined, command);
  const repeated = { stdout: 'same\n'.repeat(10), stderr: '' };
  assert.match(apply('node server.js', repeated)!.stdout!, /identical/);
  assert.equal(apply('cat file', repeated), undefined);
  // A test run that cannot be read gets the generic start and end, not merged lines.
  assert.equal(apply('npm test', repeated, 1), undefined);
  const matches = { stdout: numbered(300, 'a.ts:1:x'), stderr: '' };
  assert.ok(apply('grep -rn x src', matches)); assert.ok(apply('rg -n x', matches));
  for (const command of ['grep -c x src', 'rg --json x', 'grep -rn -A3 x .']) assert.equal(apply(command, matches), undefined, command);
  const diff = { stdout: `diff --git a/x b/x\n${numbered(900)}`, stderr: '' };
  assert.ok(apply('git diff HEAD~1', diff)); assert.ok(apply('git -C sub show abc', diff));
  for (const command of ['git diff --stat', 'git log -p']) assert.equal(apply(command, diff), undefined, command);
  const list = { stdout: JSON.stringify(Array.from({ length: 3000 }, (_, i) => i * 1000)), stderr: '' };
  assert.ok(githubFilter(['pr', 'list', '--json', 'number'])!(list, 0)); assert.equal(githubFilter(['pr', 'list'])!(list, 1), undefined);
});

test('a filter is skipped for a truncated output, and a failing one costs only its saving', t => {
  const keep = () => '11111111-1111-1111-1111-111111111111';
  const raw = output(`${'✔ a (1ms)\n'.repeat(3000)}ℹ tests 3000\nℹ pass 3000\nℹ fail 0\n`);
  assert.match(shapeOutput(raw, keep, commandFilter('npm test')).stdout, /summarised/);
  assert.doesNotMatch(shapeOutput({ ...raw, truncated: true }, keep, commandFilter('npm test')).stdout, /summarised/);
  t.mock.method(console, 'error', () => {});
  assert.match(shapeOutput(raw, keep, () => { throw new Error('bug'); }).stdout, /characters omitted/);
});

function temp(t: TestContext): string { const dir = mkdtempSync(join(tmpdir(), 'quotient-output-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }

test('stored originals belong to their chat, are evicted oldest first and go with the chat', t => {
  const store = new Store(temp(t)); t.after(() => store.close());
  const one = store.createChat('/w', 'claude-opus'), two = store.createChat('/w', 'claude-opus');
  const text = `nul \0 and é ${'x'.repeat(100)}`;
  const first = store.keepOutput(one.id, text, 250);
  assert.equal(store.keptOutput(one.id, first)!.text, text);
  assert.equal(store.keptOutput(two.id, first), undefined);
  const other = store.keepOutput(two.id, text, 250), second = store.keepOutput(one.id, text, 250), third = store.keepOutput(one.id, text, 250);
  assert.equal(store.keptOutput(one.id, first)!.text, null);
  assert.equal(store.keptOutput(one.id, second)!.text, text);
  assert.equal(store.keptOutput(two.id, other)!.text, text);
  // The newest stays even when it alone is over the cap.
  const huge = store.keepOutput(one.id, 'y'.repeat(1000), 250);
  assert.equal(store.keptOutput(one.id, huge)!.text!.length, 1000); assert.equal(store.keptOutput(one.id, third)!.text, null);
  store.db.prepare('DELETE FROM chats WHERE id=?').run(one.id);
  assert.equal(store.keptOutput(one.id, huge), undefined);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM tool_outputs').get()!.n, 1);
});

function setup(t: TestContext, script: (engine: Orchestrator, request: RunRequest) => Promise<void>, stdout: string) {
  const root = temp(t), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: 'full-access' } });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => output(stdout) };
  let engine: Orchestrator;
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    run: async function* (request): AsyncIterable<ProviderEvent> { await script(engine, request); yield { type: 'done' }; } };
  engine = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); });
  return { engine, store, chat: () => store.createChat(dir, orchestratorSelection) };
}

test('exec and GitHub results are shortened, read back only by their chat and measured', async t => {
  const big = numbered(5000);
  let id = '', turns = 0;
  const s = setup(t, async (engine, request) => {
    const call = (name: string, args: object) => engine.tool(request.mcpToken, name, args) as Promise<any>;
    if (++turns === 2) {
      await assert.rejects(call('read_output', { id }), /No stored output of this chat/);
      return;
    }
    assert.ok(request.toolNames!.includes('read_output'));
    const result = await call('exec', { command: 'cat big' });
    id = result.output_id;
    assert.ok(plainResult(result).length <= 16_000); assert.equal(result.exitCode, 0); assert.equal(result.truncated, false);
    const page = await call('read_output', { id, pattern: 'row 2500' });
    assert.equal(page.lines, '2501\trow 2500');
    // What was fetched is never filtered again.
    assert.match((await call('read_output', { id, offset: 1, limit: 5000 })).lines, /^1\trow 0\n2\trow 1\n/);
    engine.github.run = async () => ({ stdout: big, stderr: '', exitCode: 0, timedOut: false });
    const gh = await call('github', { args: ['pr', 'list'], timeout_ms: 1000 });
    assert.ok(gh.output_id && JSON.stringify(gh).length < 17_000);
  }, big);
  assert.equal(await s.engine.turn(s.chat().id, 'first', () => {}), 'ok');
  assert.equal(await s.engine.turn(s.chat().id, 'second', () => {}), 'ok');
  assert.equal(turns, 2);
  const totals = s.store.toolResultTotals();
  const exec = totals.find(row => row.tool === 'exec')!;
  assert.equal(exec.calls, 1); assert.ok(exec.raw_chars > 40_000 && exec.returned_chars < 17_000);
  assert.equal(totals.find(row => row.tool === 'read_output')!.calls, 3);
  const rows = (await readUsageSql(s.store.path, "SELECT role,raw_chars=returned_chars AS same,length(conversation_id) AS id FROM tool_results WHERE tool='read_output' LIMIT 1")).rows;
  assert.deepEqual(rows, [{ role: 'orchestrator', same: 1, id: 36 }]);
  await assert.rejects(readUsageSql(s.store.path, 'SELECT * FROM tool_outputs'), /Query rejected/);
});

test('every role with exec or GitHub can read stored output', () => {
  for (const tools of [workerTools, directTools, orchestratorTools, remoteTools]) assert.ok(tools.includes('read_output'));
});

test('a shortened job log can be read in full', async () => {
  const github = new GitHub(), log = numbered(500, 'log line');
  github.run = async args => {
    const path = args.args[1]!;
    const answer = path.endsWith('/logs') ? log : path.includes('annotations') ? '[]' : path.includes('/jobs')
      ? JSON.stringify({ total: 1, jobs: [{ id: 2, name: 'unit', status: 'completed', conclusion: 'failure', steps: [] }] })
      : JSON.stringify({ id: 7, status: 'completed', conclusion: 'failure' });
    return { stdout: answer, stderr: '', exitCode: 0, timedOut: false };
  };
  const kept: string[] = [];
  const report = await github.waitForRun(waitRunSchema.parse({ repo: 'a/b', run_id: 7 }), { signal: new AbortController().signal, maxMs: 1000, keep: text => { kept.push(text); return 'log-id'; } });
  assert.equal(report.jobs![0]!.log_output_id, 'log-id'); assert.match(report.jobs![0]!.log_omitted!, /left out/);
  assert.deepEqual(kept, [log]);
});

test('the spawner client accepts a captured output larger than other service replies', async t => {
  const reply = JSON.stringify({ stdout: 'x'.repeat(3 * 1024 * 1024) });
  const server = createServer((req, res) => { req.resume(); res.end(reply); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await assert.rejects(postTool(url, 'token', {}), /exceeds 2 MiB/);
  assert.equal((await postTool(url, 'token', {}, undefined, 8 * 1024 * 1024) as { stdout: string }).stdout.length, 3 * 1024 * 1024);
});
