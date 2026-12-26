// Encrypted copies on a paired computer (docs/19-backup.md). Every file here is made up.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomBytes, createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { CoreBackups } from '../src/backup-core.js';
import { decryptStream, encryptStream, keyFromCode, keyId, newRecoveryCode } from '../src/backup-crypto.js';
import { BackupInbox } from '../src/backup-inbox.js';
import { androidKeys, decryptBackup, makeCopy, newestCopy, offsiteFile, serviceHooks } from '../src/backup-service.js';
import { backupSettings, listBackups, restoreBackup, runBackup, type Volume } from '../src/backup.js';
import { RemoteEnvironments } from '../src/remote.js';
import { Store } from '../src/store.js';
import { FakeRelay, quick, sleep, until } from './link-helpers.js';

const quiet = () => {};
const chunk = 64 * 1024, sealed = chunk + 16, header = 5 + 32 + 16;

async function through(data: Buffer, transform: ReturnType<typeof encryptStream>, step = 7000): Promise<Buffer> {
  const parts: Buffer[] = [];
  const input = Readable.from((function* () { for (let at = 0; at < data.length; at += step) yield data.subarray(at, at + step); })());
  await pipeline(input, transform, new Writable({ write(part, _encoding, done) { parts.push(part); done(); } }));
  return Buffer.concat(parts);
}

test('the recovery code opens what its key sealed, however it is typed', async () => {
  const { code, key } = newRecoveryCode();
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.deepEqual(keyFromCode(` ${code.toLowerCase().replace(/-/g, ' ')} `), key);
  for (const size of [0, 1, chunk - 1, chunk, chunk + 1, 3 * chunk]) {
    const data = randomBytes(size), closed = await through(data, encryptStream(key));
    assert.deepEqual(await through(closed, decryptStream(key)), data, `size ${size}`);
    assert.notDeepEqual(await through(data, encryptStream(key)), closed, 'a new salt and nonces each time');
  }
});

test('a wrong code and a cut, changed, reordered or extended file do not open', async () => {
  const { key } = newRecoveryCode();
  const closed = await through(randomBytes(3 * chunk + 100), encryptStream(key));
  const refused = (data: Buffer, message: RegExp = /damaged, cut short or changed/, with_ = key) => assert.rejects(through(data, decryptStream(with_)), message);
  await refused(closed, /Wrong recovery code/, newRecoveryCode().key);
  // Cut in the middle of a chunk, at the end of one, and down to the header.
  for (const length of [closed.length - 1, header + sealed * 2, header + sealed, header]) await refused(closed.subarray(0, length));
  const changed = Buffer.from(closed); changed[header + sealed + 5]! ^= 1;
  await refused(changed);
  const block = (index: number) => closed.subarray(header + index * sealed, header + (index + 1) * sealed);
  await refused(Buffer.concat([closed.subarray(0, header), block(1), block(0), closed.subarray(header + 2 * sealed)]));
  await refused(Buffer.concat([closed.subarray(0, header), block(0), closed.subarray(header + 2 * sealed)]));
  await refused(Buffer.concat([closed, Buffer.alloc(1)]));
  await refused(Buffer.from('not a backup at all, but long enough to hold a header of this format...'), /not an encrypted Quotient backup/);
});

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'quotient-offsite-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const volumes: Volume[] = [{ name: 'data', path: join(root, 'data'), critical: true }];
  const control = join(root, 'data/quotient/backup'), share = join(root, 'share'), projects = join(root, 'projects');
  await mkdir(control, { recursive: true });
  await writeFile(join(root, 'data/quotient/chat'), 'a made-up chat', { mode: 0o600 });
  // Made-up files; the real folder of this name is never touched.
  await mkdir(join(projects, 'app/.git/quotient-android-key'), { recursive: true });
  await writeFile(join(projects, 'app/.git/quotient-android-key/password.txt'), 'made-up', { mode: 0o600 });
  await writeFile(join(projects, 'app/.git/config'), 'not wanted');
  await writeFile(join(projects, 'app/source.ts'), 'not wanted');
  await mkdir(join(projects, 'sneaky/.git'), { recursive: true });
  await symlink(join(projects, 'app/.git/quotient-android-key'), join(projects, 'sneaky/.git/quotient-android-key'));
  const settings = backupSettings({ QUOTIENT_BACKUP_DIR: join(root, 'backups') });
  return { root, volumes, control, share, projects, settings };
}
const names = (archive: string) => execFileSync('tar', ['-tzf', archive]).toString().split('\n').filter(Boolean);

test('nothing encrypted is made until a computer is chosen, and then the Android key is in it only', async t => {
  const { root, volumes, control, share, projects, settings } = await setup(t);
  assert.deepEqual((await androidKeys(projects))!.only, ['app/.git/quotient-android-key']);
  assert.equal(await makeCopy({ control, share, volumes, projects, log: quiet }), undefined);
  const { code, key } = newRecoveryCode();
  await writeFile(join(control, offsiteFile), JSON.stringify({ version: 1, address: 'there', name: 'There', key: key.toString('base64') }));

  assert.equal(await runBackup(settings, volumes, quiet), true);
  const name = (await makeCopy({ control, share, volumes, projects, log: quiet }))!;
  const copy = join(share, 'outbox', name);
  assert.equal((await lstat(copy)).mode & 0o777, 0o600);
  assert.equal((await readFile(copy)).includes('made-up'), false);
  const plain = names(join(settings.directory, (await listBackups(settings.directory))[0]!.name));
  assert.equal(plain.some(entry => entry.includes('android')), false);

  const opened = join(root, 'opened.tar.gz');
  await assert.rejects(decryptBackup(copy, opened, newRecoveryCode().code), /Wrong recovery code/);
  const bytes = await readFile(copy), bad = join(root, 'bad.qtbk');
  await writeFile(bad, bytes.subarray(0, bytes.length - 20));
  await assert.rejects(decryptBackup(bad, opened, code), /damaged, cut short or changed/);
  bytes[bytes.length - 1]! ^= 1;
  await writeFile(bad, bytes);
  await assert.rejects(decryptBackup(bad, opened, code), /damaged, cut short or changed/);
  assert.equal((await readdir(root)).some(entry => entry.startsWith('opened')), false, 'a refused file leaves nothing behind');

  await decryptBackup(copy, opened, code);
  const inside = names(opened);
  assert.ok(inside.includes('android-keys/app/.git/quotient-android-key/password.txt'));
  assert.equal(inside.some(entry => /source\.ts|\.git\/config|sneaky\/.git\/quotient/.test(entry)), false);

  // The round trip: the data comes back, and the key stays in the archive.
  await writeFile(join(root, 'data/quotient/chat'), 'changed since');
  await restoreBackup({ file: opened, directory: join(root, 'elsewhere'), volumes, confirmed: true, log: quiet });
  assert.equal(await readFile(join(root, 'data/quotient/chat'), 'utf8'), 'a made-up chat');
  await assert.rejects(lstat(join(root, 'android-keys')));

  // Turning it off removes the copy.
  await rm(join(control, offsiteFile));
  await makeCopy({ control, share, volumes, projects, log: quiet });
  assert.deepEqual(await readdir(join(share, 'outbox')), []);
});

test('a computer keeps the last seven backups of each sender, under names of its own, within its limit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quotient-inbox-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inbox = new BackupInbox(root, 1000);
  const send = async (text: string, at: number) => {
    const data = Buffer.from(text), id = createHash('sha256').update(data).digest('hex');
    await inbox.begin('../../peer', id, data.length);
    await inbox.chunk('../../peer', id, 0, data.subarray(0, 3));
    assert.deepEqual(await inbox.begin('../../peer', id, data.length), { offset: 3, done: false });
    await assert.rejects(inbox.chunk('../../peer', id, 4, data.subarray(4)), /out of order/);
    await inbox.chunk('../../peer', id, 3, data.subarray(3));
    await assert.rejects(inbox.chunk('../../peer', id, data.length, Buffer.from('more')), /out of order/);
    return inbox.end('../../peer', id, new Date(Date.UTC(2026, 0, at)));
  };
  for (let day = 1; day <= 9; day++) await send(`backup number ${day}`, day);
  const folders = await readdir(root);
  assert.equal(folders.length, 1);
  assert.match(folders[0]!, /^[a-f0-9]{16}$/);
  const kept = (await readdir(join(root, folders[0]!))).sort();
  assert.equal(kept.length, 7);
  assert.ok(kept[0]!.startsWith('backup-20260103T'));
  assert.equal((await inbox.summary('../../peer')).count, 7);
  await assert.rejects(inbox.begin('../../peer', 'a'.repeat(64), 1001), /larger than this computer accepts/);
  await inbox.begin('../../peer', 'a'.repeat(64), 4);
  await inbox.chunk('../../peer', 'a'.repeat(64), 0, Buffer.from('oops'));
  await assert.rejects(inbox.end('../../peer', 'a'.repeat(64)), /arrived damaged/);
});

async function machine(t: TestContext, relayUrl: string, name: string) {
  const root = await mkdtemp(join(tmpdir(), 'quotient-pair-'));
  const store = new Store(join(root, 'state'));
  const host = { describeForRemote: async () => ({ projects: [], models: [] }), runRemote: async () => { throw new Error('no work here'); } };
  const remote = new RemoteEnvironments(store, join(root, 'state/link'), host, { QUOTIENT_ENVIRONMENT_NAME: name, QUOTIENT_LINK_RELAY_URL: relayUrl }, { link: quick, request: 2000, describe: 2000 });
  t.after(async () => { remote.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, remote };
}

test('the copy goes to the chosen computer only once that computer allows it, and waits while it is off', async t => {
  const fake = await new FakeRelay().listen();
  t.after(() => fake.close());
  const server = await machine(t, fake.url, 'Server'), home = await machine(t, fake.url, 'Home');
  await server.remote.apply({ action: 'enable', enabled: true });
  const invited = await server.remote.apply({ action: 'invite' });
  await until(() => fake.clients.get(invited.address!)?.invite, 'the invitation');
  await home.remote.apply({ action: 'accept', link: invited.invitation!.link! });
  await until(() => server.remote.environments().some(p => p.open) && home.remote.environments().some(p => p.open), 'an open channel');
  const address = server.remote.environments()[0]!.address, serverAddress = home.remote.environments()[0]!.address;

  const { volumes, control, share, projects, settings } = await setup(t);
  const hooks = serviceHooks(settings, { control, share, volumes, projects, log: quiet });
  t.after(() => hooks.close());
  const core = new CoreBackups(control, share, server.remote), homeCore = new CoreBackups(join(home.root, 'control'), join(home.root, 'share'), home.remote);
  t.after(() => core.close());
  await assert.rejects(core.apply({ action: 'enable', address }), /No backup service/);
  await hooks.after!(await runBackup(settings, volumes, quiet));
  assert.equal((await core.view()).offsite, null);
  assert.equal(await readdir(join(share, 'outbox')).then(list => list.length, () => 0), 0, 'off by default');

  const on = await core.apply({ action: 'enable', address });
  assert.match(on.recoveryCode!, /^.{4}(-.{4}){7}$/);
  assert.equal((await core.view()).recoveryCode, undefined, 'shown once');
  assert.equal((await lstat(join(control, offsiteFile))).mode & 0o777, 0o600);
  assert.equal((await readFile(join(control, offsiteFile), 'utf8')).includes(on.recoveryCode!), false);
  assert.ok(await hooks.requested!(), 'turning it on asks for a backup');
  await hooks.after!(await runBackup(settings, volumes, quiet));

  // Not allowed there yet.
  await core.send();
  assert.equal((await core.view()).offsite!.state, 'failed');
  assert.match((await core.view()).offsite!.error!, /does not accept backups/);
  const id = 'a'.repeat(64);
  await assert.rejects(server.remote.request(address, 'backup_begin', { id, size: 10 }), /does not accept backups/);
  await homeCore.apply({ action: 'receive', address: serverAddress, allowed: true });
  // Allowing one direction does not allow the other.
  await assert.rejects(home.remote.request(serverAddress, 'backup_begin', { id, size: 10 }), /does not accept backups/);

  // A new request to send, as the retry would do later.
  await core.apply({ action: 'now' });
  await core.send();
  assert.equal((await core.view()).offsite!.state, 'sent');
  assert.equal((await homeCore.view()).computers[0]!.received.count, 1);
  const folder = home.remote.inbox.folder(serverAddress);
  const [received] = await readdir(folder);
  const key = Buffer.from(JSON.parse(await readFile(join(control, offsiteFile), 'utf8')).key, 'base64');
  const newest = (await newestCopy(share, keyId(key)))!;
  assert.deepEqual(await readFile(join(folder, received!)), await readFile(join(share, 'outbox', newest)));
  await decryptBackup(join(folder, received!), join(home.root, 'restored.tar.gz'), on.recoveryCode!);

  // Off: a newer copy waits, without counting as a failure, and goes once the computer is back.
  home.remote.close();
  await until(() => !server.remote.environments().some(p => p.open), 'the channel to close');
  await hooks.after!(await runBackup(settings, volumes, quiet));
  await core.send();
  assert.equal((await core.view()).offsite!.state, 'waiting');
  assert.equal((await core.view()).offsite!.error, null);

  await core.apply({ action: 'disable' });
  assert.equal((await core.view()).offsite, null);
});

test('the service backs up when the app asks, also with the schedule off, and shares how it went', async t => {
  const { root, volumes, control, share, projects } = await setup(t);
  const directory = join(root, 'backups');
  const url = (file: string) => new URL(`../src/${file}`, import.meta.url).href;
  const script = `
    import { backupService, backupSettings } from ${JSON.stringify(url('backup.js'))};
    import { serviceHooks } from ${JSON.stringify(url('backup-service.js'))};
    const [volumes, options, directory] = JSON.parse(process.argv[1]);
    const settings = backupSettings({ QUOTIENT_BACKUP_DIR: directory, QUOTIENT_BACKUP_ENABLED: 'false' });
    void backupService(settings, volumes, serviceHooks(settings, options));
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([volumes, { control, share, volumes, projects }, directory])], { stdio: 'ignore' });
  t.after(() => { child.kill('SIGKILL'); });
  const published = async () => JSON.parse(await readFile(join(share, 'status.json'), 'utf8').catch(() => '{}'));
  const reach = async (check: (value: any) => unknown) => {
    for (const end = Date.now() + 20_000; !check(await published());) {
      assert.ok(Date.now() < end, 'the service did not get there');
      await sleep(100);
    }
  };
  await reach(value => value.seen);
  assert.equal((await listBackups(directory)).length, 0);
  await writeFile(join(control, 'request.json'), JSON.stringify({ at: Date.now() }));
  await reach(value => value.lastSuccess && !value.running);
  assert.ok((await published()).size > 0);
  assert.equal((await listBackups(directory)).length, 1);
});
