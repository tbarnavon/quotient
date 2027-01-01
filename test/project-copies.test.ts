import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createBackup, restoreBackup, stateVolumes } from '../src/backup.js';
import { BlobStore } from '../src/blob-store.js';
import { configSchema } from '../src/config.js';
import { ProjectCopies } from '../src/copies.js';
import { checkFiles, linkProblem, pathProblem, readManifest, writeManifest, type CopyEntry } from '../src/copy-paths.js';
import { changeLimits } from '../src/changes.js';
import { runGit } from '../src/project-copy.js';
import { Store } from '../src/store.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' }, stdio: 'pipe' }).toString();
const put = (root: string, files: Record<string, string | Buffer>) => { for (const [path, data] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), data); } };
/** Every file of a folder with its content, links as their target, and whether it can be executed. */
function tree(root: string, prefix = ''): Record<string, string> {
  return Object.assign({}, ...readdirSync(join(root, prefix), { withFileTypes: true }).filter(entry => entry.name !== '.git').map(entry => {
    const path = prefix + entry.name, full = join(root, path);
    if (entry.isDirectory()) return tree(root, `${path}/`);
    return { [path]: entry.isSymbolicLink() ? `-> ${readlinkSync(full)}` : `${statSync(full).mode & 0o100 ? 'x ' : ''}${readFileSync(full, 'latin1')}` };
  }));
}
function fixture(t: TestContext, files: Record<string, string | Buffer>, repository = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quotient-copies-'))), project = join(root, 'project'), scratch = join(root, 'scratch'), state = join(root, 'data/quotient');
  mkdirSync(state, { recursive: true }); mkdirSync(project); mkdirSync(scratch); put(project, files);
  if (repository) { git(project, 'init', '-q'); git(project, 'add', '-A'); git(project, 'commit', '-qm', 'first'); }
  const config = configSchema.parse({ workspace_roots: [project], scratch_root: scratch });
  let store = new Store(state), copies = new ProjectCopies(store.db, state, config, async () => scratch);
  const chat = store.createChat(project, 'test', 'project').id; let count = 0;
  t.after(() => { copies.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    root, project, scratch, state, chat, get copies() { return copies; }, get store() { return store; },
    async worker() { const id = `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`; return (await copies.createLocal({ id, chatId: chat, title: `Worker ${count}` }, project, () => 0)).copy; },
    async collect(id: string, unfinished = false) { const record = await copies.collect(id, unfinished); assert.ok(record, 'there are changes'); return record; },
    restart() { if (store.db.isOpen) { copies.close(); store.close(); } store = new Store(state); copies = new ProjectCopies(store.db, state, config, async () => scratch); return copies.start(); },
    stop() { copies.close(); store.close(); },
  };
}

test('bad paths and links are refused', () => {
  for (const path of ['', '/etc/passwd', '../x', 'a/../b', './a', 'a//b', 'a/', '.git/config', 'a/.GIT/hooks', '.git./x', '.git /x', 'GIT~1/x', '.g\u200cit/x', 'C:/x', 'a\\b', 'a:b', 'a\nb', 'a\0b', 'a\x85b', 'NUL', 'x/con', 'a\ud800', 'x'.repeat(256), 'é/'.repeat(400)]) assert.ok(pathProblem(path), JSON.stringify(path));
  for (const path of ['a', '.gitignore', '.github/x.yml', 'with space/é ü.txt', '日本/語', '-x', 'git', 'console.ts', '...']) assert.equal(pathProblem(path), undefined, path);
  for (const [path, target] of [['a', '/etc'], ['a', '..'], ['d/a', '../../x'], ['a', 'd/../../x'], ['a', 'd/../x'], ['a', '.git/config'], ['a', ''], ['a', 'x\ny'], ['a', 'C:\\x']] as const) assert.ok(linkProblem(path, target), target);
  for (const [path, target] of [['a', 'b'], ['d/a', '../b/c'], ['d/e/a', '../..'], ['a', './b']] as const) assert.equal(linkProblem(path, target), undefined, target);
  const file = (path: string, size = 1): CopyEntry => ({ path, size, kind: 'file', hash: 'a'.repeat(64) });
  for (const files of [[file('a'), file('a')], [file('a'), file('A')], [file('\u00e9'), file('e\u0301')], [file('a'), file('a/b')], [file('x/y/z'), file('X/y')], [file('a', 300 * 1024 ** 2)], Array.from({ length: 6 }, (_, i) => file(`f${i}`, 190 * 1024 ** 2)), Array.from({ length: 50_001 }, (_, i) => file(`f${i}`))]) assert.throws(() => checkFiles(files));
  assert.throws(() => readManifest(Buffer.from('quotient-copy 1 git\nf zz 1 a\n')));
  assert.throws(() => readManifest(Buffer.concat([writeManifest({ git: true, files: [file('a')] }), Buffer.from(`l ${'b'.repeat(64)} 5 ../x\n`)])), /not a plain relative path/);
  assert.deepEqual(readManifest(writeManifest({ git: true, files: [file('b c'), file('a')] })).files.map(f => f.path), ['a', 'b c']);
});

test('a copy has the files as they are now, without what git ignores', async t => {
  const f = fixture(t, { '.gitignore': '*.log\n.env\nnode_modules/\n', 'kept.log': 'x', 'a b/é.txt': 'one\n', 'gone.txt': 'x', 'src/x.ts': 'x\n' });
  git(f.project, 'add', '-f', 'kept.log'); rmSync(join(f.project, 'gone.txt'));
  put(f.project, { 'new.txt': 'new', 'x.log': 'ignored', '.env': 'SECRET', 'node_modules/p/index.js': 'p', 'src/x.ts': 'changed\n', 'private/x': 'x', 'inner/file': 'in', 'inner/skip.tmp': 'no', 'inner/.gitignore': '*.tmp\n' });
  writeFileSync(join(f.project, '.git/info/exclude'), 'private/\n'); git(join(f.project, 'inner'), 'init', '-q');
  chmodSync(join(f.project, 'new.txt'), 0o755); symlinkSync('src/x.ts', join(f.project, 'link')); symlinkSync('/etc/passwd', join(f.project, 'outside')); symlinkSync('/etc', join(f.project, 'folder'));
  // Nothing a repository configures may run or change bytes.
  put(f.project, { '.gitattributes': '* text eol=crlf filter=evil\n' }); git(f.project, 'config', 'core.fsmonitor', `touch ${f.root}/ran`); git(f.project, 'config', 'filter.evil.clean', `touch ${f.root}/ran`); git(f.project, 'config', 'core.hooksPath', f.root);
  const copy = await f.worker();
  assert.deepEqual(Object.keys(tree(copy.path)).sort(), ['.gitattributes', '.gitignore', 'a b/é.txt', 'inner/.gitignore', 'inner/file', 'kept.log', 'link', 'new.txt', 'src/x.ts'].sort());
  assert.equal(tree(copy.path)['new.txt'], 'x new'); assert.equal(tree(copy.path)['src/x.ts'], 'changed\n'); assert.equal(tree(copy.path).link, '-> src/x.ts');
  assert.equal(existsSync(join(f.root, 'ran')), false); assert.deepEqual(copy.packages, ['node_modules']);
  const { leftOut } = await f.copies.take(f.project); assert.equal(leftOut.count, 2); assert.match(leftOut.examples.join(), /absolute path/);
});
test('a folder without git leaves out secrets and packages', async t => {
  const f = fixture(t, { 'a.txt': 'a', '.env': 'S', '.env.local': 'S', 'sub/.env.production': 'S', '.env.example': 'E', 'node_modules/x/i.js': 'x', 'sub/venv/y': 'y', '.gitignore': '*.tmp\n', 'x.tmp': 't' }, false);
  assert.deepEqual(Object.keys(tree((await f.worker()).path)).sort(), ['.env.example', '.gitignore', 'a.txt']);
});

test('a diff covers added, deleted, renamed and binary files, modes, links and odd names', async t => {
  const long = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const f = fixture(t, { 'keep.txt': 'same\n', 'edit é.txt': 'a\nb\nc\n', 'old name.txt': long, 'gone/last.txt': 'bye\n', 'run.sh': '#!/bin/sh\n', 'bin.dat': Buffer.from([0, 1, 2, 255]), 'becomes-link': 'text\n', 'was-file': 'x\n', 'was-folder/f': 'x\n', '.gitignore': '*.secret\n' });
  put(f.project, { 'a.secret': 'mine' });
  const copy = await f.worker(), at = (path: string) => join(copy.path, path);
  put(copy.path, { 'edit é.txt': 'a\nB\nc\n', 'new "q" file.txt': 'hi', 'bin.dat': Buffer.from([0, 9, 9, 255, 13, 10]), 'dir/deep/日本.txt': '語\n', 'empty': '' });
  renameSync(at('old name.txt'), at('dir/new name.txt')); writeFileSync(at('dir/new name.txt'), long.replace('line 7\n', 'line seven\n')); rmSync(at('gone'), { recursive: true }); chmodSync(at('run.sh'), 0o755);
  rmSync(at('becomes-link')); symlinkSync('keep.txt', at('becomes-link')); rmSync(at('was-file')); put(copy.path, { 'was-file/f': 'deep\n' }); rmSync(at('was-folder'), { recursive: true }); writeFileSync(at('was-folder'), 'now a file\n');
  const record = await f.collect(copy.id), files = Object.fromEntries(f.copies.changes.changedFiles(record.id).map(({ at: _, ...file }) => [file.path, file]));
  assert.deepEqual(files['edit é.txt'], { path: 'edit é.txt', kind: 'modified', additions: 1, deletions: 1 });
  assert.deepEqual(files['dir/new name.txt'], { path: 'dir/new name.txt', kind: 'renamed', from: 'old name.txt', additions: 1, deletions: 1 });
  assert.equal(files['gone/last.txt']!.kind, 'deleted'); assert.equal(files['bin.dat']!.binary, true); assert.equal(files['new "q" file.txt']!.kind, 'added'); assert.equal(files['keep.txt'], undefined);
  for (const file of Object.values(files)) {
    const { diff, pages } = await f.copies.changes.page(record, file.path, 1);
    assert.equal(pages, 1); assert.match(diff, /^diff --git /); assert.equal(diff.match(/^diff --git /gm)!.length, file.path === 'becomes-link' ? 2 : 1, file.path);
  }
  assert.match((await f.copies.changes.page(record, 'run.sh', 1)).diff, /old mode 100644\nnew mode 100755/);
  const view = await f.copies.changes.view(record, true); assert.equal(view.filesTotal, view.files.length); assert.equal(view.patch!.match(/^diff --git /gm)!.length, view.files.length + 1); assert.equal(view.truncated, undefined);
  assert.equal((await f.copies.accept(f.chat, record.id, f.project)).decision, 'accepted');
  const result = tree(f.project); assert.equal(result['a.secret'], 'mine'); delete result['a.secret']; assert.deepEqual(result, tree(copy.path));
  assert.equal(existsSync(join(f.project, 'gone')), false); assert.ok(!readdirSync(f.project).some(name => name.startsWith('.quotient')));
  await assert.rejects(f.copies.accept(f.chat, record.id, f.project), /already accepted/);
  assert.equal(await f.copies.collect(copy.id, false), undefined, 'what was accepted is not offered again');
});

test('edits made meanwhile are merged, and a clash leaves every file as it was', async t => {
  const text = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const f = fixture(t, { 'a.txt': text, 'b.txt': text, 'moved.txt': text, 'c.txt': 'c\n', 'd.txt': 'd\n' });
  const one = await f.worker(), two = await f.worker();
  assert.notEqual(one.path, two.path);
  put(one.path, { 'a.txt': text.replace('line 2\n', 'line two\n'), 'b.txt': text.replace('line 9\n', 'nine by one\n') }); renameSync(join(one.path, 'moved.txt'), join(one.path, 'there.txt'));
  put(two.path, { 'a.txt': text.replace('line 20\n', 'line twenty\n'), 'b.txt': text.replace('line 9\n', 'nine by two\n'), 'new.txt': 'n' }); rmSync(join(two.path, 'c.txt'));
  put(f.project, { 'a.txt': text.replace('line 28\n', 'mine\n'), 'moved.txt': text.replace('line 1\n', 'edited before the move\n') }); chmodSync(join(f.project, 'a.txt'), 0o640);
  const first = await f.collect(one.id), second = await f.collect(two.id);
  assert.equal((await f.copies.accept(f.chat, first.id, f.project)).decision, 'accepted');
  const after = tree(f.project);
  assert.equal(after['a.txt'], text.replace('line 2\n', 'line two\n').replace('line 28\n', 'mine\n')); assert.equal(after['there.txt'], text.replace('line 1\n', 'edited before the move\n')); assert.equal(after['moved.txt'], undefined);
  assert.equal(statSync(join(f.project, 'a.txt')).mode & 0o777, 0o640, 'an existing file keeps its mode');
  const clash = await f.copies.accept(f.chat, second.id, f.project);
  assert.equal(clash.decision, 'conflict'); assert.deepEqual(clash.conflicts, ['"b.txt": both changed it around line 10']); assert.deepEqual(tree(f.project), after, 'nothing was applied');
  put(f.project, { 'b.txt': text, 'c.txt': 'changed\n', 'new.txt': 'other' });
  assert.match((await f.copies.accept(f.chat, second.id, f.project)).conflicts!.join('\n'), /"c\.txt": the worker deleted it.*\n"new\.txt": the worker added it/);
  put(f.project, { 'c.txt': 'c\n' }); rmSync(join(f.project, 'new.txt'));
  assert.equal((await f.copies.accept(f.chat, second.id, f.project)).decision, 'accepted'); assert.match(tree(f.project)['a.txt']!, /line two[^]*line twenty[^]*mine/);
});

test('a diff never writes through a link, into an ignored path or outside the project', async t => {
  const f = fixture(t, { 'a.txt': 'a\n', 'sub/b.txt': 'b\n' }), copy = await f.worker(), outside = join(f.root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'b.txt'), 'b\n');
  put(copy.path, { 'a.txt': 'changed\n', 'sub/b.txt': 'changed\n', 'folder/x': 'x', 'later/y': 'y' });
  const record = await f.collect(copy.id);
  renameSync(join(f.project, 'sub'), join(f.project, 'real')); symlinkSync(outside, join(f.project, 'sub')); symlinkSync(outside, join(f.project, 'folder')); writeFileSync(join(f.project, '.gitignore'), 'later/\n');
  const clash = await f.copies.accept(f.chat, record.id, f.project);
  assert.equal(clash.decision, 'conflict'); assert.match(clash.conflicts!.join('\n'), /"later\/y": the project ignores/); assert.match(clash.conflicts!.join('\n'), /"sub\/b.txt"/);
  rmSync(join(f.project, '.gitignore')); rmSync(join(f.project, 'sub')); renameSync(join(f.project, 'real'), join(f.project, 'sub'));
  const second = await f.copies.accept(f.chat, record.id, f.project);
  assert.equal(second.decision, 'conflict', 'only the link in the way of a new file is left'); assert.deepEqual(readdirSync(outside), ['b.txt']); assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), 'a\n');
  assert.ok(!readdirSync(f.project).some(name => name.startsWith('.quotient')));
  // What the worker makes in an ignored place is not offered at all.
  const other = await f.worker(); put(f.project, { '.gitignore': 'build/\n' }); put(other.path, { 'build/out': 'x', 'a.txt': 'z\n' });
  const next = await f.collect(other.id); assert.equal(next.filesTotal, 1); assert.equal(next.leftOut, 1);
});

test('denied, replaced and undecided diffs, also after a restart', async t => {
  const f = fixture(t, { 'a.txt': 'a\n' }), copy = await f.worker(); put(copy.path, { 'a.txt': 'b\n' });
  const first = await f.collect(copy.id, true); assert.equal(first.unfinished, true);
  assert.throws(() => f.copies.changes.require('00000000-0000-4000-8000-00000000ffff', first.id), /no changes with this id/);
  assert.equal(f.copies.changes.deny(f.chat, first.id, 'Wrong file').decision, 'denied');
  await assert.rejects(f.copies.accept(f.chat, first.id, f.project), /denied: Wrong file/);
  put(copy.path, { 'c.txt': 'c\n' }); const second = await f.collect(copy.id); assert.equal(second.filesTotal, 2, 'after a denial the next diff has everything');
  put(copy.path, { 'd.txt': 'd\n' }); const third = await f.collect(copy.id);
  await assert.rejects(f.copies.accept(f.chat, second.id, f.project), new RegExp(third.id));
  await f.restart(); await f.copies.sweep(Date.now() + 2 * 24 * 60 * 60_000);
  assert.deepEqual(f.copies.changes.list(f.chat).map(r => r.decision), ['denied', 'replaced', 'proposed']);
  assert.match((await f.copies.changes.page(f.copies.changes.require(f.chat, first.id), undefined, 1)).diff, /-a\n\+b/);
  assert.equal((await f.copies.accept(f.chat, copy.id, f.project)).id, third.id); assert.deepEqual(tree(f.project), { 'a.txt': 'b\n', 'c.txt': 'c\n', 'd.txt': 'd\n' });
  // An undecided diff outlives its worker's folder, and goes only after its own time.
  const other = await f.worker(); put(other.path, { 'e.txt': 'e\n' }); const last = await f.collect(other.id);
  await f.copies.sweep(Date.now() + 100 * 24 * 60 * 60_000); assert.equal(existsSync(other.path), false); assert.equal(f.copies.changes.get(f.chat, first.id), undefined);
  assert.equal((await f.copies.accept(f.chat, last.id, f.project)).decision, 'accepted');
  const late = await f.worker(); put(late.path, { 'f.txt': 'f\n' }); const undecided = await f.collect(late.id);
  await f.copies.sweep(Date.now() + changeLimits.undecidedMs + 1000); assert.equal(f.copies.changes.get(f.chat, undecided.id), undefined);
});
test('a start after a crash offers the work of cut-off workers and takes back a half-applied diff', async t => {
  const f = fixture(t, { 'a.txt': 'a\n', 'b/only.txt': 'b\n' }), copy = await f.worker(); put(copy.path, { 'a.txt': 'work\n' });
  const waiting = '.quotient-apply-x', installed = (path: string) => { const { ino, size, mtimeNs } = lstatSync(path, { bigint: true }); return { installed: { ino: String(ino), size: String(size), mtime: String(mtimeNs) }, write: { kind: 'file', hash: createHash('sha256').update(readFileSync(path)).digest('hex') } }; }; mkdirSync(join(f.project, waiting), { mode: 0o700 }); mkdirSync(join(f.project, 'n'));
  // As if the power went while a diff was being applied: one file replaced, one deleted with its folder, one added.
  renameSync(join(f.project, 'a.txt'), join(f.project, waiting, '1.old')); writeFileSync(join(f.project, 'a.txt'), 'half\n'); renameSync(join(f.project, 'b/only.txt'), join(f.project, waiting, '0.old')); rmSync(join(f.project, 'b'), { recursive: true }); writeFileSync(join(f.project, 'n/new.txt'), 'new');
  mkdirSync(join(f.state, 'project-copies/applying'), { recursive: true });
  writeFileSync(join(f.state, 'project-copies/applying/x.json'), JSON.stringify({ id: 'x', workspace: f.project, folder: waiting, created: ['n'], steps: [{ path: 'b/only.txt' }, { path: 'a.txt', expect: {}, ...installed(join(f.project, 'a.txt')) }, { path: 'n/new.txt', ...installed(join(f.project, 'n/new.txt')) }] }));
  await f.restart();
  assert.deepEqual(tree(f.project), { 'a.txt': 'a\n', 'b/only.txt': 'b\n' }); assert.equal(existsSync(join(f.project, 'n')), false); assert.equal(existsSync(join(f.project, waiting)), false);
  const [found] = f.copies.changes.list(f.chat); assert.equal(found!.unfinished, true); assert.equal(found!.workerId, copy.id);
});

test('a large diff is read in pages and cut for the app at a file', async t => {
  const f = fixture(t, { 'a.txt': 'a\n' }), copy = await f.worker();
  put(copy.path, Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`f/${String(i).padStart(3, '0')}.txt`, `é ${'x'.repeat(900)}\n`])) ); put(copy.path, { 'big.txt': `${'é'.repeat(20_000)}\n${'line\n'.repeat(20_000)}` });
  const record = await f.collect(copy.id), view = await f.copies.changes.view(record, true);
  assert.equal(view.filesTotal, 601); assert.equal(view.files.length, 500); assert.equal(view.truncated, true); assert.ok(Buffer.byteLength(view.patch!) <= 256 * 1024);
  let text = ''; for (let page = 1, pages = 1; page <= pages; page++) { const read = await f.copies.changes.page(record, undefined, page); pages = read.pages; assert.ok(Buffer.byteLength(read.diff) <= changeLimits.pageChars); text += read.diff; }
  assert.equal(text.match(/^diff --git /gm)!.length, 601); assert.ok(!text.includes('\ufffd')); assert.ok(text.includes('é'.repeat(20_000)));
  await assert.rejects(f.copies.changes.page(record, 'nope', 1), /no file/);
});
test('the store keeps equal contents once, refuses above its limit, and drops what nobody needs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'quotient-blobs-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new BlobStore(root, 100), a = await store.put(Buffer.alloc(60)); await store.put(Buffer.alloc(60));
  await assert.rejects(store.put(Buffer.alloc(61, 1)), /full/);
  await store.sweep(new Set([a.hash]), Date.now() + 1000); assert.equal(await store.size(a.hash), 60);
  await store.sweep(new Set(), Date.now() + 1000); assert.equal(await store.size(a.hash), undefined); await store.put(Buffer.alloc(61, 1));
});

/** Makes a file operation of the core fail or wait until the returned function is called. */
function faulty(t: TestContext, name: 'link' | 'lstat' | 'readFile' | 'copyFile' | 'rename' | 'rm' | 'open', before: (path: string, count: number) => void | Promise<void>): () => void {
  const fs = fsp as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, original = fs[name]!; let count = 0;
  fs[name] = async (...args) => { await before(String(args[0]), ++count); return original(...args); }; syncBuiltinESMExports();
  const end = () => { fs[name] = original; syncBuiltinESMExports(); }; t.after(end); return end;
}
const fail = (code: string): never => { throw Object.assign(new Error(code), { code }); };
type Fixture = ReturnType<typeof fixture>;
const noDecision = (f: Fixture, table = 'changes') => { f.store.db.exec(`CREATE TRIGGER broken BEFORE UPDATE ON ${table} ${table === 'changes' ? "WHEN NEW.decision='accepted'" : ''} BEGIN SELECT RAISE(ABORT,'disk'); END`); return () => f.store.db.exec('DROP TRIGGER broken'); };
const journals = (f: Fixture) => { const folder = join(f.state, 'project-copies/applying'); return existsSync(folder) ? readdirSync(folder) : []; };
const leftovers = (f: Fixture) => readdirSync(f.project).filter(name => name.startsWith('.quotient-apply-'));
/** Stops the core when everything is in place, just before the decision is stored. */
async function crash(f: Fixture, id: string): Promise<string> {
  const repair = noDecision(f); (f.copies.changes as unknown as { settle: () => Promise<never> }).settle = async () => { throw new Error('power cut'); };
  await assert.rejects(f.copies.accept(f.chat, id, f.project), /power cut/); repair();
  assert.equal(journals(f).length, 1); const [folder] = leftovers(f); assert.ok(folder); return folder;
}

test('a clash in a file with CRLF line ends counts, and leaves everything as it was', async t => {
  const f = fixture(t, { 'a.txt': 'one\r\ntwo\r\nthree\r\n', 'b.txt': 'b\n' }), copy = await f.worker();
  put(copy.path, { 'a.txt': 'one\r\nTWO\r\nthree\r\n', 'b.txt': 'changed\n', 'new.txt': 'n' }); put(f.project, { 'a.txt': 'one\r\nmine\r\nthree\r\n' });
  const record = await f.collect(copy.id), before = tree(f.project), clash = await f.copies.accept(f.chat, record.id, f.project);
  assert.equal(clash.decision, 'conflict'); assert.deepEqual(clash.conflicts, ['"a.txt": both changed it around line 2']); assert.deepEqual(tree(f.project), before);
  put(f.project, { 'a.txt': 'zero\r\none\r\ntwo\r\nthree\r\n' });
  assert.equal((await f.copies.accept(f.chat, record.id, f.project)).decision, 'accepted'); assert.equal(tree(f.project)['a.txt'], 'zero\r\none\r\nTWO\r\nthree\r\n');
});

test('after a crash, a file edited in place since stays, and the one from before is kept and reported', async t => {
  const f = fixture(t, { 'a.txt': 'old a\n', 'b.txt': 'old b\n', 'c.txt': 'old c\n' }), copy = await f.worker();
  put(copy.path, { 'a.txt': 'new a\n', 'b.txt': 'new b\n', 'added.txt': 'added\n', 'other.txt': 'other\n' });
  const record = await f.collect(copy.id), folder = await crash(f, record.id);
  // The same file, the same size, and even the same time: only the content tells.
  const { atime, mtime } = statSync(join(f.project, 'a.txt')), inode = lstatSync(join(f.project, 'a.txt')).ino; writeFileSync(join(f.project, 'a.txt'), 'my  a\n'); utimesSync(join(f.project, 'a.txt'), atime, mtime);
  assert.equal(lstatSync(join(f.project, 'a.txt')).ino, inode); writeFileSync(join(f.project, 'added.txt'), 'added and edited\n');
  await f.restart();
  const now = tree(f.project), kept = Object.entries(now).filter(([path]) => path.startsWith(folder));
  assert.equal(now['a.txt'], 'my  a\n'); assert.equal(now['added.txt'], 'added and edited\n'); assert.equal(now['b.txt'], 'old b\n'); assert.equal(now['other.txt'], undefined);
  assert.deepEqual(kept.map(([, text]) => text), ['old a\n']); assert.deepEqual(journals(f), []);
  const { decision, unrestored } = f.copies.changes.require(f.chat, record.id); assert.equal(decision, 'proposed'); assert.equal(unrestored!.retry, false); assert.equal(unrestored!.places.length, 2);
  const note = await f.copies.ready(f.project); assert.ok(note.includes(kept[0]![0]), note); assert.match(note, /a\.txt[^]*newer version stays/); assert.match(note, /added\.txt/);
  assert.equal((await f.copies.accept(f.chat, record.id, f.project)).decision, 'conflict');
  rmSync(join(f.project, folder), { recursive: true }); assert.equal(await f.copies.ready(f.project), ''); assert.equal(f.copies.changes.require(f.chat, record.id).unrestored, undefined);
});

const shapes = { 'a.txt': 'a\n', 'was-file': 'x\n', 'was-folder/f': 'x\n', 'private/only': 'p\n', 'run.sh': 'r\n' };
/** A diff that turns a file into a folder and a folder into a file, and deletes the only file of another. */
async function reshaped(f: Fixture) {
  chmodSync(join(f.project, 'private'), 0o700); const copy = await f.worker(), at = (path: string) => join(copy.path, path);
  rmSync(at('was-file')); rmSync(at('was-folder'), { recursive: true }); rmSync(at('private'), { recursive: true }); put(copy.path, { 'a.txt': 'changed\n', 'was-file/deep/f': 'deep\n', 'was-folder': 'now a file\n', 'n/new.txt': 'new' });
  return f.collect(copy.id);
}
const restored = (f: Fixture) => { assert.deepEqual(tree(f.project), shapes); assert.deepEqual(leftovers(f), []); assert.deepEqual(journals(f), []); assert.equal(existsSync(join(f.project, 'n')), false); assert.equal(statSync(join(f.project, 'private')).mode & 0o777, 0o700); };
test('a failed apply takes everything back, also where a folder took the place of a file', async t => {
  const f = fixture(t, shapes), record = await reshaped(f);
  let repair = noDecision(f); await assert.rejects(f.copies.accept(f.chat, record.id, f.project), /could not be applied[^]*as it was before/); repair(); restored(f);
  assert.equal(f.copies.changes.require(f.chat, record.id).decision, 'proposed');
  // The same when the baseline of the copy cannot be stored: the decision is taken back with it.
  repair = noDecision(f, 'project_copies'); await assert.rejects(f.copies.accept(f.chat, record.id, f.project), /could not be applied/); repair(); restored(f); assert.equal(f.copies.changes.require(f.chat, record.id).decision, 'proposed');
  const room = faulty(t, 'copyFile', (_, count) => { if (count === 2) fail('ENOSPC'); }); await assert.rejects(f.copies.accept(f.chat, record.id, f.project), /ENOSPC[^]*as it was before/); room(); restored(f);
  const works = faulty(t, 'link', path => { if (path.endsWith('.new')) fail('EIO'); }); await assert.rejects(f.copies.accept(f.chat, record.id, f.project), /EIO[^]*as it was before/); works(); restored(f);
  await crash(f, record.id); await f.restart(); restored(f);
  assert.equal((await f.copies.accept(f.chat, record.id, f.project)).decision, 'accepted'); assert.equal(f.copies.record(record.workerId)!.base, record.result);
});
for (const [name, code, hit] of [['link', 'ENOSPC', /\.old$/], ['lstat', 'EIO', /\.old$/], ['rename', 'EIO', /\/was-folder$/]] as const) test(`what cannot be put back because of ${code} in ${name} is kept, told and tried again`, async t => {
  const f = fixture(t, shapes), record = await reshaped(f), repair = noDecision(f); let broken = false;
  // The apply itself works; only taking it back fails.
  const undo = (f.copies.changes as unknown as { undo: (...args: unknown[]) => Promise<unknown> }); const original = undo.undo; undo.undo = function (...args) { broken = true; return original.apply(this, args); };
  const works = faulty(t, name, path => { if (broken && hit.test(path)) fail(code); });
  await assert.rejects(f.copies.accept(f.chat, record.id, f.project), new RegExp(`could not be put back completely yet[^]*${code}[^]*tries again`)); repair();
  const [folder] = leftovers(f), held = Object.entries(tree(f.project)).filter(([path]) => path.startsWith(folder!) && path.endsWith('.old') || path in shapes).map(([, text]) => text);
  for (const text of Object.values(shapes)) assert.ok(held.includes(text), `${JSON.stringify(text)} is in place or still kept`);
  assert.equal(journals(f).length, 1); assert.equal(f.copies.changes.require(f.chat, record.id).unrestored!.retry, true); assert.match(await f.copies.ready(f.project), /not everything could be put back/);
  await assert.rejects(f.copies.accept(f.chat, record.id, f.project), /Nothing was applied: an earlier, interrupted change/);
  await f.restart(); assert.equal(journals(f).length, 1, 'a start that fails as well keeps everything');
  works(); await f.restart(); restored(f); assert.equal(f.copies.changes.require(f.chat, record.id).unrestored, undefined); assert.equal(await f.copies.ready(f.project), '');
  assert.equal((await f.copies.accept(f.chat, record.id, f.project)).decision, 'accepted');
});
test('a folder put in the place of the waiting one is never used, and leads nowhere outside the project', async t => {
  const f = fixture(t, { 'a.txt': 'old\n' }), copy = await f.worker(), outside = join(f.root, 'outside'); put(copy.path, { 'a.txt': 'new\n', 'b.txt': 'b\n' });
  writeFileSync(outside, 'outside\n'); chmodSync(outside, 0o600); const record = await f.collect(copy.id), moved = join(f.project, 'moved');
  /** What an agent can do: the project folder is writable for it. */
  const swap = (name: string) => { const path = join(f.project, name); renameSync(path, moved); mkdirSync(path); for (const planted of ['0.new', '1.new', '0.old', '1.old']) symlinkSync(outside, join(path, planted)); };
  const check = () => {
    assert.equal(readFileSync(outside, 'utf8'), 'outside\n'); assert.equal(statSync(outside).mode & 0o777, 0o600);
    const [folder] = leftovers(f); assert.equal(readdirSync(join(f.project, folder!)).length, 4, 'what was planted is not touched'); rmSync(join(f.project, folder!), { recursive: true });
  };
  const during = (name: 'open' | 'copyFile') => { let done = false; return faulty(t, name, () => { const [folder] = leftovers(f); if (folder && !done) { done = true; swap(folder); } }); };
  // Before it is opened: refused. Nothing was put in it yet.
  let end = during('open'); await assert.rejects(f.copies.accept(f.chat, record.id, f.project), /could not be applied[^]*as it was before/); end(); check(); assert.deepEqual(readdirSync(moved), []); rmSync(moved, { recursive: true });
  assert.deepEqual(tree(f.project), { 'a.txt': 'old\n' });
  // While it is filled, and the apply fails later: everything is put back from the real one.
  const repair = noDecision(f); end = during('copyFile'); await assert.rejects(f.copies.accept(f.chat, record.id, f.project), /as it was before/); end(); repair(); check(); assert.deepEqual(readdirSync(moved), []); rmSync(moved, { recursive: true });
  assert.deepEqual(tree(f.project), { 'a.txt': 'old\n' });
  // Between a crash and the next start: the planted files are not taken for those from before.
  const folder = await crash(f, record.id); swap(folder); await f.restart(); check(); assert.deepEqual(Object.entries(tree(moved)).filter(([name]) => name.endsWith('.old')).map(([, text]) => text), ['old\n']);
  assert.match(f.copies.changes.require(f.chat, record.id).unrestored!.places.join(), /a\.txt/); rmSync(moved, { recursive: true }); put(f.project, { 'a.txt': 'old\n' });
  // And while it is filled, when all goes well.
  end = during('copyFile'); assert.equal((await f.copies.accept(f.chat, record.id, f.project)).decision, 'accepted'); end(); check(); assert.deepEqual(readdirSync(moved), []);
  rmSync(moved, { recursive: true }); assert.deepEqual(tree(f.project), { 'a.txt': 'new\n', 'b.txt': 'b\n' });
});
test('an applied diff stays applied when cleaning up after it fails', async t => {
  const f = fixture(t, { 'a.txt': 'a\n' }), copy = await f.worker(); put(copy.path, { 'a.txt': 'b\n' }); const record = await f.collect(copy.id);
  const works = faulty(t, 'rm', path => { if (/\/\d+\.(?:old|new)$/.test(path)) fail('EIO'); });
  assert.equal((await f.copies.accept(f.chat, record.id, f.project)).decision, 'accepted'); works(); assert.equal(journals(f).length, 1);
  await f.restart(); assert.deepEqual(tree(f.project), { 'a.txt': 'b\n' }); assert.deepEqual(journals(f), []);
});

test('a read error while cleaning up removes nothing', async t => {
  const f = fixture(t, { 'a.txt': 'a\n' }), copy = await f.worker(); put(copy.path, { 'a.txt': 'b\n' }); const record = await f.collect(copy.id), later = Date.now() + 2 * 24 * 60 * 60_000;
  for (const hash of [record.delta, copy.base]) {
    const works = faulty(t, 'readFile', path => { if (path.endsWith(hash)) fail('EIO'); });
    await assert.rejects(f.copies.sweep(later), /EIO/); works();
  }
  assert.equal(readFileSync(join(copy.path, 'a.txt'), 'utf8'), 'b\n'); assert.equal((await f.copies.accept(f.chat, record.id, f.project)).decision, 'accepted'); assert.deepEqual(tree(f.project), { 'a.txt': 'b\n' });
});

test('collecting new work and accepting the earlier diff do not overlap', async t => {
  const f = fixture(t, { 'a.txt': 'a\n' });
  for (const acceptFirst of [true, false]) {
    const copy = await f.worker(), name = acceptFirst ? 'x' : 'y'; put(copy.path, { [`${name}1`]: '1' }); const first = await f.collect(copy.id); put(copy.path, { [`${name}2`]: '2' });
    const accept = () => f.copies.accept(f.chat, first.id, f.project).then(record => record.decision, (error: Error) => error.message), collect = () => f.copies.collect(copy.id, false);
    // The one that comes first is held in the middle of its work, until the other one has come as well.
    let go = () => {}, inside = () => {}; const gate = new Promise<void>(resolve => { go = resolve; }), reached = new Promise<void>(resolve => { inside = resolve; });
    const works = faulty(t, acceptFirst ? 'link' : 'readFile', path => { if (!acceptFirst && !path.endsWith(copy.base)) return; inside(); return gate; });
    const earlier = acceptFirst ? accept() : collect(); await reached; const later = acceptFirst ? collect() : accept(); await new Promise(resolve => setTimeout(resolve, 200)); go();
    const [decision, second] = (acceptFirst ? [await earlier, await later] : [await later, await earlier]) as [string, Awaited<ReturnType<typeof collect>>]; works();
    if (acceptFirst) { assert.equal(decision, 'accepted'); assert.equal(second!.filesTotal, 1, 'only what is new since'); assert.equal(f.copies.record(copy.id)!.base, first.result); }
    else { assert.match(decision, /newer changes/); assert.equal(second!.filesTotal, 2); assert.equal(f.copies.record(copy.id)!.base, copy.base); }
    assert.equal((await f.copies.accept(f.chat, second!.id, f.project)).decision, 'accepted'); assert.equal(f.copies.record(copy.id)!.base, second!.result); assert.equal(await f.copies.collect(copy.id, false), undefined);
  }
});

test('work in a project waits until an interrupted change is taken back, but not for ever', async t => {
  const f = fixture(t, { 'a.txt': 'a\n' }), copy = await f.worker(); put(copy.path, { 'a.txt': 'b\n' }); const record = await f.collect(copy.id);
  assert.equal(await f.copies.ready(f.project), ''); await crash(f, record.id); assert.equal(tree(f.project)['a.txt'], 'b\n');
  let go = () => {}; const gate = new Promise<void>(resolve => { go = resolve; setTimeout(go, 5000).unref(); }), works = faulty(t, 'link', path => path.endsWith('.old') ? gate : undefined);
  const started = f.restart(), wait = changeLimits.recoveryWaitMs; let ready = false; const waiting = f.copies.ready(f.project).then(() => { ready = true; return tree(f.project); });
  assert.equal(await f.copies.ready(join(f.root, 'elsewhere')), '', 'another project does not wait');
  await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(ready, false);
  const stop = new AbortController(), stopped = f.copies.ready(f.project, stop.signal); stop.abort(new Error('stopped')); await assert.rejects(stopped, /stopped/);
  changeLimits.recoveryWaitMs = 20; try { assert.match(await f.copies.ready(f.project), /still under way/); } finally { changeLimits.recoveryWaitMs = wait; }
  go(); assert.deepEqual(await waiting, { 'a.txt': 'a\n' }); await started; works();
});

test('a diff as large as a copy may be can be read later, and accepted', async t => {
  const f = fixture(t, { 'a.txt': 'a\n' }), worker = { chatId: f.chat, workerId: 'w', title: 'w', workspace: f.project, unfinished: false }, { changes, store } = f.copies;
  const [one, two] = await Promise.all([store.put(Buffer.from('one\n')), store.put(Buffer.from('something else\n'))]), deep = `${'"'.repeat(250)}/`.repeat(3);
  const files = (kind: string, { hash, size }: { hash: string; size: number }) => Array.from({ length: 32_000 }, (_, i): CopyEntry => ({ path: `${deep}${kind}${String(i).padStart(6, '0')}${'x'.repeat(240)}`, kind: 'file', hash, size }));
  const before = files('a', one), after = files('b', two), small = await changes.propose(worker, { git: true, files: [] }, { git: true, files: [{ path: 'a.txt', kind: 'file', ...two }] });
  const record = await changes.propose(worker, { git: true, files: before }, { git: true, files: [{ path: 'a.txt', kind: 'file', ...two }, ...after.slice(1)] });
  assert.equal(record!.filesTotal, 64_000); assert.ok(statSync(store.path(record!.delta)).size > 64 * 1024 ** 2); assert.equal(changes.require(f.chat, small!.id).decision, 'replaced');
  // Every one of its files is looked at; the one that clashes keeps the rest from being written.
  const clash = await changes.accept(f.chat, record!.id, f.project); assert.equal(clash.decision, 'conflict'); assert.match(clash.conflicts!.join(), /a\.txt/);
  // One that could not be read back does not replace it.
  const read = store.read.bind(store); store.read = async (hash, max) => { const data = await read(hash, max); if (data.subarray(0, 14).toString() === 'quotient-delta') fail('EIO'); return data; };
  await assert.rejects(changes.propose(worker, { git: true, files: [] }, { git: true, files: [{ path: 'z', kind: 'file', ...one }] }), /EIO/); store.read = read; assert.equal(changes.require(f.chat, record!.id).decision, 'conflict');
});

test('an accepted diff keeps the permissions of a file, and changes only what the worker changed', async t => {
  const f = fixture(t, { edited: 'a\n', moved: `${'line\n'.repeat(20)}`, plain: 'p\n', script: 's\n', merged: '1\n2\n3\n4\n5\n6\n7\n' }), mode = (path: string) => (statSync(join(f.project, path)).mode & 0o777).toString(8);
  for (const [path, bits] of [['edited', 0o744], ['moved', 0o711], ['plain', 0o744], ['script', 0o640], ['merged', 0o700]] as const) chmodSync(join(f.project, path), bits);
  const copy = await f.worker(), at = (path: string) => join(copy.path, path); put(copy.path, { edited: 'b\n', merged: '1\n2\n3\n4\n5\n6\nseven\n' }); renameSync(at('moved'), at('there')); writeFileSync(at('there'), `${'line\n'.repeat(20)}more\n`); chmodSync(at('plain'), 0o664); chmodSync(at('script'), 0o775);
  put(f.project, { merged: 'one\n2\n3\n4\n5\n6\n7\n' });
  assert.equal((await f.copies.accept(f.chat, (await f.collect(copy.id)).id, f.project)).decision, 'accepted');
  assert.deepEqual(['edited', 'there', 'plain', 'script', 'merged'].map(mode), ['744', '711', '644', '750', '700']); assert.match(tree(f.project).merged!, /one\n[^]*seven/);
});

test('after restoring a backup an undecided diff can be read, and accepting it changes nothing', async t => {
  const f = fixture(t, { 'a.txt': 'a\n' }), copy = await f.worker(); put(copy.path, { 'a.txt': 'b\n', 'new.txt': 'n' }); const record = await f.collect(copy.id); f.stop();
  const volumes = [{ ...stateVolumes().find(volume => volume.name === 'data')!, path: join(f.root, 'data') }], directory = join(f.root, 'backups'), log = () => {};
  const { file, manifest } = await createBackup({ directory, volumes, keep: 1, log }); assert.ok(manifest.entries.some(entry => entry.path.includes('project-copies/patches/')));
  await restoreBackup({ file, directory, volumes, confirmed: true, log }); assert.equal(existsSync(join(f.state, 'project-copies/blobs')), false);
  await f.restart(); await f.copies.sweep(Date.now() + 2 * 24 * 60 * 60_000);
  const before = tree(f.project); await assert.rejects(f.copies.accept(f.chat, record.id, f.project), /Nothing was applied[^]*no longer kept here, as after restoring a backup/);
  assert.deepEqual(tree(f.project), before); assert.deepEqual(journals(f), []); const found = f.copies.changes.require(f.chat, record.id); assert.equal(found.decision, 'proposed'); assert.match((await f.copies.changes.page(found, 'a.txt', 1)).diff, /-a\n\+b/);
  assert.equal(f.copies.changes.deny(f.chat, record.id, 'lost').decision, 'denied');
});

test('git may end a while after its last output', async t => {
  const f = fixture(t, {}, false), bin = join(f.root, 'bin'), before = process.env.PATH; put(bin, { git: '#!/bin/sh\necho out\nexec >&-\nsleep 0.3\nexit "$1"\n' }); chmodSync(join(bin, 'git'), 0o755);
  process.env.PATH = `${bin}:${before}`; t.after(() => { process.env.PATH = before; });
  assert.equal((await runGit(['0'], { directory: f.root })).output.toString(), 'out\n'); await assert.rejects(runGit(['3'], { directory: f.root }), /failed \(3\)/);
});
