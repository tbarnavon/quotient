import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync, gunzipSync } from 'node:zlib';
import { parse } from 'yaml';
import { readFileSync } from 'node:fs';
import { backupProblem, backupSettings, createBackup, heartbeat, linkStaysInside, listBackups, restoreBackup, runBackup, stateVolumes, verifyArchive, type Volume } from '../src/backup.js';

const quiet = () => {};

/** Makes read-only folders removable again, then removes everything. */
async function remove(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) { await chmod(path, 0o700); for (const child of await readdir(path)) await remove(join(path, child)); }
  await rm(path, { recursive: true, force: true });
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'quotient-backup-'));
  t.after(() => remove(root));
  const volumes: Volume[] = [
    { name: 'data', path: join(root, 'data'), critical: true },
    { name: 'sessions', path: join(root, 'sessions'), exclude: ['*/tmp'] },
  ];
  for (const volume of volumes) await mkdir(volume.path);
  const data = volumes[0]!.path, sessions = volumes[1]!.path;
  await mkdir(join(data, 'quotient'), { mode: 0o700 });
  await writeFile(join(data, 'quotient/login.json'), '{"token":"secret"}', { mode: 0o600 });
  await mkdir(join(sessions, '200001/tmp'), { recursive: true });
  await writeFile(join(sessions, '200001/tmp/scratch'), 'not state');
  await writeFile(join(sessions, '200001/history.jsonl'), 'one\ntwo\n', { mode: 0o640 });
  await writeFile(join(sessions, `200001/${'long-name-'.repeat(15)}`), '', { mode: 0o400 });
  await symlink('history.jsonl', join(sessions, '200001/latest'));
  await symlink('/etc/passwd', join(sessions, '200001/outside'));
  await mkdir(join(sessions, '200001.cwd'), { mode: 0o555 });
  await utimes(join(sessions, '200001/history.jsonl'), 1000, 1000);
  return { root, volumes, data, sessions, directory: join(root, 'backups') };
}

async function tree(path: string, relative = ''): Promise<string[]> {
  const found: string[] = [];
  for (const name of (await readdir(join(path, relative))).sort()) {
    const inner = join(relative, name), info = await lstat(join(path, inner)), mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) found.push(`${inner} -> ${await readlink(join(path, inner))}`);
    else if (info.isDirectory()) found.push(`${inner}/ ${mode}`, ...await tree(path, inner));
    else found.push(`${inner} ${mode} ${(await readFile(join(path, inner))).toString('base64')}`);
  }
  return found;
}

test('a restore gives back the same files, modes and times, and leaves no leftovers', async t => {
  const { volumes, data, sessions, directory } = await setup(t);
  const { file, manifest } = await createBackup({ directory, volumes, keep: 7, log: quiet });
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.equal((await lstat(directory)).mode & 0o777, 0o700);
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
  assert.ok(manifest.warnings.some(warning => warning.includes('outside its volume')));
  const before = [await tree(data), (await tree(sessions)).filter(line => !line.startsWith('200001/tmp') && !line.startsWith('200001/outside'))];

  await writeFile(join(data, 'quotient/login.json'), 'changed');
  await writeFile(join(data, 'newer'), 'made after the backup');
  await rm(join(sessions, '200001/history.jsonl'));
  await assert.rejects(restoreBackup({ file, directory, volumes, confirmed: false }), /intact.*--yes/);
  assert.equal(await readFile(join(data, 'newer'), 'utf8'), 'made after the backup');

  await restoreBackup({ file: file.slice(directory.length + 1), directory, volumes, confirmed: true, log: quiet });
  assert.deepEqual([await tree(data), await tree(sessions)], before);
  assert.equal((await lstat(join(sessions, '200001/history.jsonl'))).mtimeMs, 1_000_000);
});

test('a WAL database is taken whole while another process writes to it', async t => {
  const { root, volumes, data, directory } = await setup(t);
  const path = join(data, 'quotient/usage.db');
  // Every transaction keeps the two tables equal, so a torn copy would show.
  const writer = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE a(x BLOB); CREATE TABLE b(x BLOB); PRAGMA user_version=3');
    for (let i = 0; ; i++) {
      db.exec('BEGIN; INSERT INTO a VALUES(randomblob(2000)); INSERT INTO b VALUES(1); COMMIT');
      if (i === 200) console.log('ready');
      await new Promise(done => setTimeout(done, 1));
    }`, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => writer.kill('SIGKILL'));
  await once(writer.stdout!, 'data');
  const counts = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return Number(db.prepare('SELECT count(*) n FROM a').get()!.n); } finally { db.close(); }
  };
  const before = counts();
  const { file, manifest } = await createBackup({ directory, volumes, keep: 7, log: quiet });
  assert.ok(counts() > before, 'the writer went on during the backup');
  writer.kill('SIGKILL');
  await once(writer, 'exit');
  assert.equal(manifest.databases['data/quotient/usage.db'], 3);
  assert.ok(!manifest.entries.some(entry => /-(wal|shm)$/.test(entry.path)));

  const target = volumes.map(volume => ({ ...volume, path: join(root, 'restored', volume.name) }));
  for (const volume of target) await mkdir(volume.path, { recursive: true });
  await restoreBackup({ file, directory, volumes: target, confirmed: true, log: quiet });
  const db = new DatabaseSync(join(target[0]!.path, 'quotient/usage.db'));
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  const a = Number(db.prepare('SELECT count(*) n FROM a').get()!.n);
  assert.ok(a >= before);
  assert.equal(a, Number(db.prepare('SELECT count(*) n FROM b').get()!.n));
});

test('a database nobody has open is backed up from a folder that cannot be written', async t => {
  const { volumes, data, directory } = await setup(t);
  const path = join(data, 'quotient/usage.db');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES(1)');
  db.close();
  await chmod(path, 0o400);
  await chmod(join(data, 'quotient'), 0o500);
  const { manifest } = await createBackup({ directory, volumes, keep: 7, log: quiet });
  assert.ok('data/quotient/usage.db' in manifest.databases);
  assert.deepEqual((await readdir(join(data, 'quotient'))).sort(), ['login.json', 'usage.db']);
});

test('only the newest backups are kept, and a failed one removes none', async t => {
  const { volumes, data, directory } = await setup(t);
  const settings = { ...backupSettings({}), directory, keep: 2 };
  for (const day of [1, 2, 3]) await createBackup({ directory, volumes, keep: 2, now: new Date(Date.UTC(2026, 0, day)), log: quiet });
  const kept = (await listBackups(directory)).map(backup => backup.name);
  assert.deepEqual(kept, ['quotient-backup-20260103T000000000Z.tar.gz', 'quotient-backup-20260102T000000000Z.tar.gz']);
  assert.equal(await runBackup(settings, volumes, quiet), true);
  assert.equal(await backupProblem(settings), undefined);
  assert.match((await backupProblem(settings, Date.now() + 49 * 3600_000))!, /No backup since/);
  const good = await listBackups(directory);

  // A damaged database in the core's own state stops the backup.
  await writeFile(join(data, 'quotient/usage.db'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4096, 7)]));
  assert.equal(await runBackup(settings, volumes, quiet), false);
  assert.match((await backupProblem(settings))!, /failed.*usage\.db/);
  assert.deepEqual(await listBackups(directory), good);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('.')), []);

  // Elsewhere it is only copied as it is, so one broken file does not end all backups.
  await rm(join(data, 'quotient/usage.db'));
  await writeFile(join(volumes[1]!.path, '200001/broken.db'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4096, 7)]));
  const { manifest } = await createBackup({ directory, volumes, keep: 2, log: quiet });
  assert.ok(manifest.warnings.some(warning => warning.includes('damaged')));
  assert.equal(await runBackup({ ...settings, directory: join(directory, 'other') }, [{ name: 'gone', path: '/nonexistent-volume' }], quiet), false);
});

test('a corrupted or cut archive is refused and nothing changes', async t => {
  const { volumes, data, sessions, directory } = await setup(t);
  const { file } = await createBackup({ directory, volumes, keep: 7, log: quiet });
  const original = await readFile(file), before = [await tree(data), await tree(sessions)];
  const roots = new Map(volumes.map(volume => [volume.name, volume.path]));

  const changed = gunzipSync(original);
  changed[changed.indexOf('one\ntwo')] = 0x21;
  await writeFile(file, gzipSync(changed));
  await assert.rejects(restoreBackup({ file, directory, volumes, confirmed: true }), /does not match its manifest/);

  const flipped = Buffer.from(original);
  flipped[flipped.length >> 1]! ^= 0xff;
  await writeFile(file, flipped);
  await assert.rejects(verifyArchive(file, roots));
  await writeFile(file, original);
  await truncate(file, original.length - 40);
  await assert.rejects(verifyArchive(file, roots), /damaged|cut short/);
  assert.deepEqual([await tree(data), await tree(sessions)], before);
});

/** An archive made by hand, the way an attacker would. */
function archive(entries: { name: string; type: string; target?: string; body?: string }[]): Buffer {
  const blocks = entries.map(({ name, type, target = '', body = '' }) => {
    const header = Buffer.alloc(512);
    header.write(name, 0);
    for (const [offset, value, length] of [[100, 0o700, 8], [108, process.getuid!(), 8], [116, process.getgid!(), 8], [124, body.length, 12], [136, 0, 12]] as const) {
      header.write(value.toString(8).padStart(length - 1, '0'), offset);
    }
    header.fill(' ', 148, 156);
    header.write(type, 156);
    header.write(target, 157);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0', 148);
    return Buffer.concat([header, Buffer.from(body), Buffer.alloc((512 - body.length % 512) % 512)]);
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

test('paths and links that leave a volume are refused', async t => {
  const { root, volumes, directory } = await setup(t);
  await mkdir(directory);
  const roots = new Map(volumes.map(volume => [volume.name, volume.path]));
  const top = { name: 'data/', type: '5' };
  for (const [entries, why] of [
    [[top, { name: 'data/../../escape', type: '0', body: 'x' }], /bad file name/],
    [[{ name: '/etc/passwd', type: '0' }], /bad file name/],
    [[{ name: 'other/', type: '5' }], /no volume/],
    [[top, { name: 'data/link', type: '2', target: root }], /link leading outside/],
    [[top, { name: 'data/link', type: '2', target: '../x' }], /link leading outside/],
    // Harmless as text, but `a` leads to the volume itself, so this would be its parent.
    [[top, { name: 'data/a', type: '2', target: '.' }, { name: 'data/b', type: '2', target: 'a/..' }], /link leading outside/],
    // Writing through a link, even one that stays inside.
    [[top, { name: 'data/a', type: '2', target: '.' }, { name: 'data/a/file', type: '0' }], /outside a folder/],
    [[top, { name: 'data/hard', type: '1', target: 'data/x' }], /unsupported/],
  ] as const) {
    const file = join(directory, 'evil.tar.gz');
    await writeFile(file, archive([...entries]));
    await assert.rejects(verifyArchive(file, roots), why);
    await assert.rejects(restoreBackup({ file, directory, volumes, confirmed: true }), why);
  }
  assert.ok(linkStaysInside('/sessions', '1/node_modules/a', '../.pnpm/a'));
  assert.ok(linkStaysInside('/sessions', '1/a', '/sessions/2/b'));
  assert.ok(!linkStaysInside('/sessions', '1/a', '/sessions-other'));
});

test('a restore waits until Quotient is stopped, and one that was interrupted is undone first', async t => {
  const { volumes, data, sessions, directory } = await setup(t);
  const { file } = await createBackup({ directory, volumes, keep: 7, log: quiet });
  const stop = heartbeat(join(data, 'quotient'));
  await assert.rejects(restoreBackup({ file, directory, volumes, confirmed: true }), /still seems to be running \(data\)/);
  await stop();

  // As if a restore had been killed after writing part of the archive.
  const before = await tree(sessions);
  await mkdir(join(sessions, '.quotient-previous'));
  await mkdir(join(sessions, '.quotient-previous/kept'));
  await writeFile(join(sessions, '.quotient-previous/kept/file'), 'from before');
  await writeFile(join(sessions, 'half-restored'), '');
  await assert.rejects(createBackup({ directory, volumes, keep: 7, log: quiet }), /did not finish/);
  assert.notDeepEqual(await tree(sessions), before);
  await restoreBackup({ file, directory, volumes, confirmed: true, log: quiet });
  assert.deepEqual((await readdir(sessions)).sort(), ['200001', '200001.cwd']);
});

test('a restore that fails halfway puts everything back', async t => {
  const { root, volumes, data, sessions, directory } = await setup(t);
  const { file } = await createBackup({ directory, volumes, keep: 7, log: quiet });
  await writeFile(join(data, 'newer'), 'current');
  const before = [await tree(data), await tree(sessions)];
  // The second volume cannot be set aside: its path is a file.
  const broken = join(root, 'not-a-folder');
  await writeFile(broken, '');
  await assert.rejects(restoreBackup({ file, directory, volumes: [volumes[0]!, { name: 'sessions', path: broken }], confirmed: true, log: quiet }));
  assert.deepEqual([await tree(data), await tree(sessions)], before);
});

test('the stored files of project copies stay out of a backup, the text of their diffs does not', () => {
  const { exclude } = stateVolumes({}).find(volume => volume.name === 'data')!; assert.ok(exclude);
  for (const name of ['blobs', 'tmp', 'peers']) assert.ok(exclude.includes(`quotient/project-copies/${name}`), name);
  assert.ok(!exclude.some(path => 'quotient/project-copies/patches'.startsWith(path)));
});

test('the Compose service backs up by default without network access, and restore never starts by itself', () => {
  const { services, volumes } = parse(readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8'), { merge: true });
  assert.equal(services.backup.network_mode, 'none');
  assert.deepEqual(services.backup.cap_drop, ['ALL']);
  assert.equal(services.backup.profiles, undefined);
  assert.deepEqual(services.restore.profiles, ['restore']);
  assert.equal(services.restore.network_mode, 'none');
  const state = ['projects', 'data', 'claude-home', 'sessions', 'fork-state', 'github'];
  for (const name of state) assert.ok(services.backup.volumes.some((v: string) => v.startsWith(`${name}:`) && v.endsWith(':ro')), name);
  for (const name of state) assert.ok(services.restore.volumes.some((v: string) => v.startsWith(`${name}:`) && !v.endsWith(':ro')), name);
  assert.ok('backups' in volumes);
});
