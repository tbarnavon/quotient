/**
 * Filters for output whose format is known. Each is a pure function that returns undefined when it is not sure what
 * it reads, so that the generic start and end is shown instead. None of them ever reports success from a failed parse.
 */
import { dropProgress, escaped, longest, type OutputFilter, type Streams } from './output.js';

type TextFilter = (text: string, exitCode: number | null) => string | undefined;

/** The words of one plain command, after `cd folder &&`. Undefined for anything that joins, redirects or substitutes. */
export function simpleCommand(command: string): string[] | undefined {
  const words: string[] = [];
  let word = '', started = false, quote = '';
  const push = () => { if (started) words.push(word); word = ''; started = false; };
  // Joining the error stream at the end changes no format: both streams are read together anyway.
  const text = command.trim().replace(/\s+2>&1$/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && (c === '`' || (c === '$' && text[i + 1] === '('))) return undefined;
      else if (quote === '"' && c === '\\' && i + 1 < text.length) word += text[++i];
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; started = true; }
    else if (c === '\\' && i + 1 < text.length) { const next = text[++i]!; if (next !== '\n') { word += next; started = true; } }
    else if (c === ' ' || c === '\t') push();
    else if (c === '&' && text[i + 1] === '&' && words[0] === 'cd' && (words.length === 2 || (words.length === 1 && started))) {
      // Only a change of folder before the command, which prints nothing.
      push(); words.length = 0; i++;
    } else if ('|;&<>\n`()'.includes(c) || (c === '#' && !started)) return undefined;
    else { word += c; started = true; }
  }
  if (quote) return undefined;
  push();
  while (/^[A-Za-z_]\w*=/.test(words[0] ?? '')) words.shift();
  return words.length ? words : undefined;
}

/** Every flag must be known: an unknown one may change the format. `valued` flags take the next word. */
function knownFlags(words: string[], flags: RegExp, valued?: RegExp): string[] | undefined {
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === '--') return [...rest, ...words.slice(i + 1)];
    if (!word.startsWith('-') || word === '-') rest.push(word);
    else if (valued?.test(word)) i++;
    else if (!flags.test(word)) return undefined;
  }
  return rest;
}

// ---- Test runners ----

type Failure = { name: string; detail?: string };
type TestResult = { counts: string; failed: number; failures: Failure[] };
const namesLimit = 24_000, detailLimit = 1800, failureReport = 34_000, detailed = 10;

function warningLines(text: string): string[] {
  const lines = text.split('\n').filter(line => /warn(?:ing)?s?\b/i.test(line) && !/^\s*(?:✔|✓|ok \d|# Subtest)|\.\.\. ok$|PASS/.test(line));
  return [...new Set(lines.map(line => line.length > 300 ? `${line.slice(0, 300)}…` : line))];
}
function testReport(text: string, result: TestResult, exitCode: number | null): string | undefined {
  // Success and failure must agree with the exit code, or something was not understood.
  if ((exitCode === 0) !== (result.failed === 0)) return undefined;
  if (result.failed && result.failures.length < result.failed) return undefined;
  const parts = [`[Test output summarised; passing tests and other lines are left out]\n${result.counts}`];
  const warnings = warningLines(text);
  if (result.failures.length) {
    const names: string[] = [];
    let used = 0;
    for (const { name } of result.failures) {
      const line = `- ${name.length > 300 ? `${name.slice(0, 300)}…` : name}`;
      if (used + escaped(line) > namesLimit) break;
      names.push(line); used += escaped(line) + 2;
    }
    const hidden = result.failures.length - names.length;
    parts.push(`Failing tests (${result.failures.length}):\n${names.join('\n')}${hidden ? `\n[… ${hidden} more failing test names omitted: they do not fit …]` : ''}`);
  }
  if (warnings.length) parts.push(`Warnings:\n${warnings.slice(0, 20).join('\n')}${warnings.length > 20 ? `\n[… ${warnings.length - 20} more warning lines omitted …]` : ''}`);
  const details = result.failures.filter(failure => failure.detail?.trim());
  let used = escaped(parts.join('\n\n')), shown = 0;
  for (const { name, detail } of details.slice(0, detailed)) {
    const all = detail!.trimEnd(), head = longest(all, detailLimit);
    const block = `--- ${name.slice(0, 300)}\n${head}${head.length < all.length ? `\n[… ${all.length - head.length} characters of this failure omitted …]` : ''}`;
    if (used + escaped(block) > failureReport) break;
    parts.push(block); used += escaped(block) + 4; shown++;
  }
  if (result.failures.length > shown) parts.push(`[… details of ${result.failures.length - shown} of ${result.failures.length} failures omitted …]`);
  return parts.join('\n\n');
}

/** The lines after `index` that belong to its failure. */
function block(lines: string[], index: number, ends: (line: string) => boolean): string {
  let end = index + 1;
  while (end < lines.length && !ends(lines[end]!)) end++;
  return lines.slice(index + 1, end).join('\n');
}

function nodeResult(text: string): TestResult | undefined {
  const lines = text.split('\n'), counts = new Map<string, number[]>();
  for (const line of lines) {
    const match = /^(?:ℹ|#) (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(line);
    if (match) counts.set(match[1]!, [...counts.get(match[1]!) ?? [], Number(match[2])]);
  }
  // Two runs in one output cannot be told apart.
  if (!['tests', 'pass', 'fail'].every(key => counts.get(key)?.length === 1) || !counts.get('tests')![0]) return undefined;
  const count = (key: string) => counts.get(key)?.[0] ?? 0;
  const failures: Failure[] = [];
  if (lines.includes(`# tests ${count('tests')}`)) {
    lines.forEach((line, index) => {
      const match = /^\s*not ok \d+ - (.*?)(?: # (?:TODO|SKIP).*)?$/.exec(line);
      if (!match || / # (?:TODO|SKIP)/.test(line)) return;
      const detail = block(lines, index, next => /^\s*(?:\.\.\.|(?:not )?ok \d+|# )/.test(next));
      // A suite fails because of its tests, which are listed themselves.
      if (!detail.includes("failureType: 'subtestsFailed'")) failures.push({ name: match[1]!, detail });
    });
  } else {
    const start = lines.indexOf('✖ failing tests:');
    let place = '';
    for (let index = start + 1; start >= 0 && index < lines.length; index++) {
      const line = lines[index]!, match = /^✖ (.*?) \(\d+(?:\.\d+)?ms\)(?: # .*)?$/.exec(line);
      if (line.startsWith('test at ')) place = line.slice(8);
      if (!match) continue;
      failures.push({ name: place ? `${match[1]} (${place})` : match[1]!, detail: block(lines, index, next => /^(?:test at |✖ )/.test(next)) });
      place = '';
    }
  }
  return { counts: ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].filter(key => counts.has(key)).map(key => `${key} ${count(key)}`).join(', '), failed: count('fail') + count('cancelled'), failures };
}

function pytestResult(text: string): TestResult | undefined {
  const lines = text.split('\n');
  const part = String.raw`\d+ (?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?|rerun)`;
  const summary = new RegExp(`^(?:=+ )?(${part}(?:, ${part})*) in [\\d.]+s(?:econds)?(?: \\([\\d:]+\\))?(?: =+)?$`);
  const found = lines.flatMap(line => summary.exec(line)?.[1] ?? []);
  if (found.length !== 1) return undefined;
  const count = (noun: string) => Number(new RegExp(`(\\d+) ${noun}`).exec(found[0]!)?.[1] ?? 0);
  const failed = count('failed') + count('error');
  if (!failed && !count('passed') && !count('skipped')) return undefined;
  const sections = new Map<string, string>();
  lines.forEach((line, index) => {
    const match = /^_{3,} (.+?) _{3,}$/.exec(line);
    if (match) sections.set(match[1]!, block(lines, index, next => /^(?:_{3,} .+ _{3,}|={3,}.*)$/.test(next)));
  });
  const failures = lines.flatMap((line): Failure[] => {
    const match = /^(?:FAILED|ERROR) (\S.*)$/.exec(line);
    if (!match) return [];
    const test = `${match[1]} - `, path = test.split(/::| - /)[0]!;
    // Sections are titled Class.test[id], the summary says path::Class::test[id].
    const titled = [...sections].find(([title]) => {
      const [name, ...id] = title.replace(/^ERROR at (?:setup|teardown) of /, '').split('[');
      return test.includes(`::${[name!.replaceAll('.', '::'), ...id].join('[')} - `);
    });
    const detail = titled?.[1] ?? sections.get(`ERROR collecting ${path}`);
    return [{ name: match[1]!, ...(detail === undefined ? {} : { detail }) }];
  });
  return { counts: found[0]!, failed, failures };
}

function cargoResult(text: string): TestResult | undefined {
  const lines = text.split('\n');
  const results = lines.flatMap(line => { const match = /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;/.exec(line); return match ? [match.slice(1).map(Number)] : []; });
  // A binary that crashed starts and never reports.
  if (!results.length || lines.filter(line => /^running \d+ tests?$/.test(line)).length !== results.length) return undefined;
  const sum = (index: number) => results.reduce((total, result) => total + result[index]!, 0);
  const sections = new Map<string, string>();
  lines.forEach((line, index) => {
    const match = /^---- (.+) stdout ----$/.exec(line);
    if (match) sections.set(match[1]!, block(lines, index, next => /^(?:---- .+ ----|failures:|test result: .*)$/.test(next)));
  });
  const marked = lines.flatMap(line => /^test (.+?) \.\.\. FAILED$/.exec(line)?.[1] ?? []);
  // With --quiet only the failure sections name them.
  const names = marked.length >= sections.size ? marked : [...sections.keys()];
  return { counts: `passed ${sum(0)}, failed ${sum(1)}, ignored ${sum(2)} (${results.length} test binaries)`, failed: sum(1),
    failures: names.map(name => { const detail = sections.get(name.replace(/ - should panic$/, '')); return { name, ...(detail === undefined ? {} : { detail }) }; }) };
}

function vitestResult(text: string): TestResult | undefined {
  const lines = text.split('\n');
  const total = (label: string) => lines.filter(line => new RegExp(`^\\s*${label}\\s{2,}.*\\(\\d+\\)\\s*$`).test(line));
  const tests = total('Tests'), files = total('Test Files');
  if (tests.length !== 1 || files.length !== 1 || lines.some(line => /^\s*Errors\s+\d+ errors?/.test(line))) return undefined;
  const failed = Number(/(\d+) failed/.exec(tests[0]!)?.[1] ?? 0), failedFiles = Number(/(\d+) failed/.exec(files[0]!)?.[1] ?? 0);
  const failures = new Map<string, Failure>();
  lines.forEach((line, index) => {
    const match = /^ FAIL\s+(.+?)\s*$/.exec(line);
    if (!match) return;
    const detail = block(lines, index, next => /^(?: FAIL\s|\s*⎯{3,}|\s*Test Files\s)/.test(next));
    failures.set(match[1]!, { name: match[1]!, detail: detail || failures.get(match[1]!)?.detail || '' });
  });
  const list = [...failures.values()];
  // A file that did not load has no test of its own, but must not go unnamed.
  if (list.filter(failure => failure.name.includes(' > ')).length < failed || new Set(list.map(failure => failure.name.split(' ')[0])).size < failedFiles) return undefined;
  return { counts: `${files[0]!.trim()}\n${tests[0]!.trim()}`, failed: Math.max(failed, failedFiles), failures: list };
}

function jestResult(text: string): TestResult | undefined {
  const lines = text.split('\n');
  const tests = lines.filter(line => /^Tests:\s+.*\d+ total$/.test(line)), suites = lines.filter(line => /^Test Suites:\s+.*\d+ total$/.test(line));
  if (tests.length !== 1 || suites.length !== 1) return undefined;
  const failed = Number(/(\d+) failed/.exec(tests[0]!)?.[1] ?? 0), failedSuites = Number(/(\d+) failed/.exec(suites[0]!)?.[1] ?? 0);
  const failures = new Map<string, Failure>(), files = new Set<string>();
  let file = '';
  lines.forEach((line, index) => {
    file = /^\s*(?:FAIL|PASS)\s+(\S+)/.exec(line)?.[1] ?? file;
    const match = /^\s+● (.+)$/.exec(line);
    if (!match || match[1] === 'Console') return;
    files.add(file);
    const name = file ? `${file} › ${match[1]}` : match[1]!;
    if (!failures.has(name)) failures.set(name, { name, detail: block(lines, index, next => /^(?:\s+● |\s*(?:FAIL|PASS)\s|Test Suites:|Summary of all)/.test(next)) });
  });
  const list = [...failures.values()];
  if (list.filter(failure => !failure.name.endsWith('Test suite failed to run')).length < failed || files.size < failedSuites) return undefined;
  return { counts: `${suites[0]}\n${tests[0]}`, failed: Math.max(failed, failedSuites), failures: list };
}

const testFilter = (parse: (text: string) => TestResult | undefined): TextFilter => (text, exitCode) => {
  const result = parse(text);
  return result && testReport(text, result, exitCode);
};
export const nodeTest = testFilter(nodeResult), pytest = testFilter(pytestResult), cargoTest = testFilter(cargoResult), vitest = testFilter(vitestResult), jest = testFilter(jestResult);

// ---- Logs, search results, diffs and lists ----

/** What differs between two lines that say the same: times, ids, durations and sizes. Plain numbers stay, they may be data. */
const alike = (line: string): string => line
  .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?|\b\d\d:\d\d:\d\d(?:[.,]\d+)?\b/g, '<time>')
  .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{12,64}\b/g, '<id>')
  .replace(/\b\d+(?:\.\d+)? ?(?:ms|µs|s|[kKMG]i?B|%)(?![\w])/g, '<amount>');
/** Merges three or more adjacent lines that are the same or nearly so, in order. */
export function mergeRepeats(text: string): string | undefined {
  const lines = text.split('\n'), out: string[] = [];
  let merged = false;
  for (let i = 0, end = 0; i < lines.length; i = end) {
    const key = alike(lines[i]!);
    for (end = i + 1; end < lines.length && key.trim() && alike(lines[end]!) === key;) end++;
    if (end - i < 3) { out.push(...lines.slice(i, end)); continue; }
    merged = true;
    const exact = lines.slice(i, end).every(line => line === lines[i]);
    // The last of a run that differs says when or where it ended.
    out.push(lines[i]!, `[… ${end - i - (exact ? 1 : 2)} more ${exact ? 'identical' : 'similar'} lines omitted …]`, ...(exact ? [] : [lines[end - 1]!]));
  }
  return merged ? out.join('\n') : undefined;
}

const perFile = 25, inTotal = 200;
/** 25 matches per file and 200 in all. `named` says that every line starts with its file. */
export function searchMatches(text: string, named: boolean): string | undefined {
  const lines = text.replace(/\n$/, '').split('\n');
  const keys = lines.map(line => named ? /^([^:\n]+):/.exec(line)?.[1] : '');
  if (named && keys.filter(key => key === undefined).length > lines.length / 20) return undefined;
  const seen = new Map<string, number>(), out: string[] = [], over = new Map<string, number>();
  let shown = 0, rest = 0;
  const restFiles = new Set<string>();
  lines.forEach((line, index) => {
    const key = keys[index] ?? '', count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (named && count > perFile) over.set(key, (over.get(key) ?? 0) + 1);
    else if (shown >= inTotal) { rest++; restFiles.add(key); }
    else { out.push(line); shown++; }
  });
  if (!rest && !over.size) return undefined;
  for (const [file, count] of [...over].slice(0, 50)) out.push(`[… ${count} more matches in ${file} omitted …]`);
  if (over.size > 50) out.push(`[… ${[...over].slice(50).reduce((sum, [, count]) => sum + count, 0)} more matches in ${over.size - 50} other files omitted …]`);
  if (rest) out.push(`[… ${rest} further matches in ${restFiles.size} file(s) omitted: ${inTotal} are shown …]`);
  return out.join('\n');
}

const diffLines = 500;
export function diffFiles(text: string): string | undefined {
  const lines = text.split('\n'), out: string[] = [];
  let inFile = 0, omitted = 0, files = 0;
  const flush = () => { if (omitted) out.push(`[… ${omitted} more lines of this file’s diff omitted …]`); omitted = 0; };
  let cut = false;
  for (const line of lines) {
    // A commit of `git log` or `git show` ends the last file.
    if (line.startsWith('diff --git ') || /^commit [0-9a-f]{40}/.test(line)) { flush(); inFile = line.startsWith('diff') ? 1 : 0; if (inFile) files++; out.push(line); continue; }
    if (inFile && ++inFile > diffLines + 1) { omitted++; cut = true; continue; }
    out.push(line);
  }
  flush();
  return files && cut ? out.join('\n') : undefined;
}

/** Cuts a top-level JSON list at whole items, keeping their own text so that no number is rewritten. */
export function jsonList(text: string, budget = 12_000): string | undefined {
  const source = text.trim();
  if (!source.startsWith('[') || escaped(source) <= budget) return undefined;
  try { if (!Array.isArray(JSON.parse(source))) return undefined; } catch { return undefined; }
  const items: string[] = [];
  let depth = 0, inString = false, start = 1;
  for (let i = 1; i < source.length - 1; i++) {
    const c = source[i];
    if (inString) { if (c === '\\') i++; else if (c === '"') inString = false; }
    else if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === ',' && !depth) { items.push(source.slice(start, i).trim()); start = i + 1; }
  }
  items.push(source.slice(start, -1).trim());
  const kept: string[] = [];
  let used = 0;
  for (const item of items) {
    if (used + escaped(item) > budget) break;
    kept.push(item); used += escaped(item) + 3;
  }
  // Not one item fits: the start and end of the text say more.
  if (!kept.length) return undefined;
  return `[${kept.join(',\n')}]\n[… ${items.length - kept.length} of ${items.length} list items omitted …]`;
}

// ---- Which filter a command gets ----

const testParsers = [nodeTest, vitest, jest, pytest, cargoTest];
/** The stream that holds the summary is replaced; with `any` only one parser may recognise it. */
const tests = (parsers: TextFilter[]): OutputFilter => (output, exitCode) => {
  for (const stream of ['stdout', 'stderr'] as const) {
    const found = parsers.flatMap(parse => parse(output[stream], exitCode) ?? []);
    if (found.length === 1) return { [stream]: found[0]! } as Partial<Streams>;
  }
  return undefined;
};
const onStdout = (apply: (text: string) => string | undefined, evenOnFailure = false): OutputFilter => (output, exitCode) => {
  const stdout = exitCode === 0 || evenOnFailure ? apply(output.stdout) : undefined;
  return stdout === undefined ? undefined : { stdout };
};

function testRunner(words: string[]): OutputFilter | undefined {
  let [program, ...args] = words as [string, ...string[]];
  if (/^(?:npx|bunx)$/.test(program) || ((program === 'pnpm' || program === 'yarn') && args[0] === 'exec')) {
    if (args[0] === 'exec') args = args.slice(1);
    [program = '', ...args] = args;
  }
  if (/^python3?$/.test(program) && args[0] === '-m') [, program = '', ...args] = args;
  if (program === 'node' && args.includes('--test')) {
    return knownFlags(args, /^--(?:test(?:-only|-force-exit|-reporter=(?:spec|tap)|-concurrency=\d+|-timeout=\d+|-name-pattern=.*)?|enable-source-maps)$/, /^--(?:test-name-pattern|test-concurrency|test-timeout)$/) ? tests([nodeTest]) : undefined;
  }
  if (program === 'vitest') return knownFlags(args[0] === 'run' ? args.slice(1) : args, /^--(?:run|no-color|silent)$/, /^(?:-t|--testNamePattern|--project)$/) ? tests([vitest]) : undefined;
  if (program === 'jest') return knownFlags(args, /^(?:-i|--(?:ci|runInBand|no-coverage|verbose|silent|colors|no-color))$/, /^(?:-t|--testNamePattern)$/) ? tests([jest]) : undefined;
  if (program === 'pytest') return knownFlags(args, /^(?:-[qvxs]+|--tb=(?:short|long|auto|line|native)|--maxfail=\d+|--no-header|--disable-warnings|--color=no)$/, /^(?:-k|-m)$/) ? tests([pytest]) : undefined;
  if (program === 'cargo' && args[0] === 'test') return knownFlags(args.slice(1), /^(?:-q|--(?:quiet|release|lib|bins|all|workspace|all-features|locked|offline|no-fail-fast))$/, /^(?:-p|--package|--features|--test|--bin)$/) ? tests([cargoTest]) : undefined;
  // What the script runs is unknown, so the output has to say it.
  if (/^(?:npm|pnpm|yarn)$/.test(program)) {
    const script = args[0] === 'run' ? args.slice(1) : args;
    return /^(?:test|t)(?::[\w:-]+)?$/.test(script[0] ?? '') && script.slice(1).every(arg => arg === '--silent') ? tests(testParsers) : undefined;
  }
  return undefined;
}

function search(words: string[]): OutputFilter | undefined {
  const [program, ...args] = words as [string, ...string[]];
  const grep = program === 'grep';
  const flags = grep ? /^(?:-[rRniwEFIHsxvPe]+|--(?:include|exclude|exclude-dir)=.*|--color=never|--line-number|--recursive|--ignore-case)$/
    : /^(?:-[niSwFsHU]+|--(?:hidden|no-heading|line-number|ignore-case|smart-case|fixed-strings|word-regexp|no-ignore|color=never|glob=.*|type=.*))$/;
  const paths = knownFlags(args, flags, grep ? /^-e$/ : /^(?:-e|-g|--glob|-t|--type|-T)$/);
  if (!paths) return undefined;
  // The first word is the pattern, unless -e gave it.
  if (!args.includes('-e')) paths.shift();
  const has = (letter: string) => args.some(arg => /^-[a-zA-Z]+$/.test(arg) && arg.includes(letter));
  const folder = paths.length === 1 && !/\.\w+$/.test(paths[0]!);
  const named = grep ? has('r') || has('R') || has('H') || args.includes('--recursive') || paths.length > 1 : has('H') || !paths.length || paths.length > 1 || folder;
  // A search that could not read something still has its matches: exit 2 shows them all.
  return (output, exitCode) => {
    const stdout = exitCode === 0 ? searchMatches(output.stdout, named) : undefined;
    return stdout === undefined ? undefined : { stdout };
  };
}

function gitDiff(args: string[]): OutputFilter | undefined {
  while (args[0] === '-C' || args[0] === '--no-pager') args = args.slice(args[0] === '-C' ? 2 : 1);
  if (args[0] !== 'diff' && args[0] !== 'show') return undefined;
  return knownFlags(args.slice(1), /^(?:-U\d+|-[wpM]|--(?:cached|staged|no-color|color=never|unified=\d+|no-renames|ignore-all-space|patch))$/) ? onStdout(diffFiles) : undefined;
}

/** Output that is a file’s own content, where alike lines are not noise. */
const readers = new Set(['cat', 'sed', 'head', 'tail', 'nl', 'awk', 'grep', 'rg', 'git', 'jq', 'cut', 'sort', 'diff', 'less', 'xxd', 'od', 'base64', 'strings', 'find', 'ls', 'tree', 'gh']);
const repeats: OutputFilter = output => {
  // A replaced stream skips the generic rules, so progress goes here too.
  const stdout = mergeRepeats(dropProgress(output.stdout)), stderr = mergeRepeats(dropProgress(output.stderr));
  return stdout === undefined && stderr === undefined ? undefined : { ...(stdout === undefined ? {} : { stdout }), ...(stderr === undefined ? {} : { stderr }) };
};
const first = (...filters: OutputFilter[]): OutputFilter => (output, exitCode) => {
  for (const filter of filters) { const result = filter(output, exitCode); if (result) return result; }
  return undefined;
};

/** The filter for a shell command; undefined keeps to the generic rules. */
export function commandFilter(command: string): OutputFilter | undefined {
  const words = simpleCommand(command);
  if (!words) return undefined;
  const [program, ...args] = words as [string, ...string[]];
  const runner = testRunner(words);
  // A test run that could not be parsed gets the generic start and end.
  if (runner) return runner;
  if (program === 'grep' || program === 'rg') return search(words);
  if (program === 'git') return gitDiff(args);
  const list = onStdout(text => jsonList(text));
  return readers.has(program) ? list : first(list, repeats);
}

/** gh has no pipes; its lists are JSON and its run logs repeat. */
export function githubFilter(args: string[]): OutputFilter | undefined {
  if (args[0] === 'run' && args[1] === 'view' && args.some(arg => arg === '--log' || arg === '--log-failed')) return repeats;
  return onStdout(text => jsonList(text));
}
