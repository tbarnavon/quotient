import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Link, MAX_PLAINTEXT, relayUrl, type LinkTiming } from '../src/link.js';
import { keyPair } from '../src/link-noise.js';
import { connected, environment, exchange, FakeRelay, invite, open, ordered, sleep, until, type Passed } from './link-helpers.js';

async function relay(t: TestContext): Promise<FakeRelay> {
  const fake = await new FakeRelay().listen();
  t.after(() => fake.close());
  return fake;
}
async function paired(t: TestContext, timing: Partial<LinkTiming> = {}) {
  const fake = await relay(t);
  const a = environment(t, fake.url, 'Alice', timing), b = environment(t, fake.url, 'Bob', timing);
  assert.equal(await b.link.acceptInvitation(await invite(fake, a.link)), a.link.address);
  await connected(a, b);
  const [first, second] = ordered(a, b);
  return { fake, a, b, initiator: first, responder: second };
}
const flip = (message: Passed): Passed => { const payload = Buffer.from(message.payload); payload[payload.length - 1]! ^= 1; return { ...message, payload }; };
const count = (fake: FakeRelay, from: string, type: number) => fake.log.filter(value => value.from === from && value.payload[0] === type).length;
const stored = (directory: string) => JSON.parse(readFileSync(join(directory, 'link.json'), 'utf8'));

test('two environments pair, exchange messages up to the limit, reconnect after a restart and forget each other', async t => {
  const { fake, a, b } = await paired(t);
  assert.deepEqual(a.link.list(), [{ address: b.link.address, name: 'Bob', relay: fake.url, online: true, open: true }]);
  assert.equal(b.link.list()[0]!.name, 'Alice');
  await exchange(a, b, 'hello');
  await a.link.send(b.link.address, Buffer.alloc(MAX_PLAINTEXT, 'x'));
  await until(() => b.received.some(value => value.data.length === MAX_PLAINTEXT));
  await assert.rejects(a.link.send(b.link.address, Buffer.alloc(MAX_PLAINTEXT + 1)), /1 to/);
  await assert.rejects(a.link.send(b.link.address, Buffer.alloc(0)), /1 to/);
  await assert.rejects(a.link.send(a.link.address, Buffer.from('x')), /Not paired/);
  assert.equal(statSync(join(a.directory, 'link.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(a.directory), ['link.json']);

  const again = b.restart();
  assert.equal(again.link.address, b.link.address);
  await until(() => !open(a.link, b.link) || open(again.link, a.link));
  await connected(a, again);
  await exchange(a, again, 'after restart');

  let changes = 0;
  again.link.on('change', () => changes++);
  a.link.forget(again.link.address);
  assert.deepEqual(a.link.list(), []);
  await until(() => !again.link.list()[0]!.online);
  assert.equal(again.link.list()[0]!.open, false);
  assert.ok(changes);
  await assert.rejects(again.link.send(a.link.address, Buffer.from('x')), /no open channel/);
});

test('a damaged identity file is an error and stays as it is; only safe relay URLs are accepted', async t => {
  const fake = await relay(t);
  const a = environment(t, fake.url, 'Alice');
  a.link.close();
  const path = join(a.directory, 'link.json');
  const good = readFileSync(path, 'utf8');
  for (const damaged of ['', good.slice(0, 30), '{}', good.replace('"version": 1', '"version": 2')]) {
    writeFileSync(path, damaged);
    assert.throws(() => new Link({ directory: a.directory, relay: fake.url, name: 'x' }), /damaged/);
    assert.equal(readFileSync(path, 'utf8'), damaged);
  }
  for (const url of ['http://example.com', 'ws://127.0.0.1', 'https://user@example.com', 'https://example.com/?x=1', 'https://example.com/#x', 'https://example.com?', 'http://127.0.0.1.example.com', 'file:///tmp', 'x']) {
    assert.throws(() => relayUrl(url), Error, url);
  }
  assert.equal(relayUrl('HTTPS://Example.com:443/'), 'https://example.com');
  for (const url of ['http://localhost:1', 'http://[::1]:2', 'http://127.0.0.1:3', 'https://example.com/relay']) assert.equal(relayUrl(url), url);
});

test('a wrong pairing key, a substituted address, altered pairing messages and foreign text pair nobody', async t => {
  const fake = await relay(t);
  const a = environment(t, fake.url, 'Alice', { pairing: 400 }), b = environment(t, fake.url, 'Bob', { pairing: 400 }), c = environment(t, fake.url, 'Carol', { pairing: 400 });
  const nobody = () => { for (const value of [a, b]) { assert.deepEqual(value.link.list(), []); assert.deepEqual(stored(value.directory).peers, []); } };
  const link = await invite(fake, a.link);
  const value = JSON.parse(Buffer.from(link.slice('quotient-link:'.length), 'base64url').toString());
  const wrong = 'quotient-link:' + Buffer.from(JSON.stringify({ ...value, key: Buffer.alloc(32, 1).toString('base64url') })).toString('base64url');
  await assert.rejects(b.link.acceptInvitation(wrong), /timed out/);
  nobody();
  // The inviting side passes Bob off as Carol.
  fake.intercept = message => [message.from === b.link.address ? { ...message, from: c.link.address } : message];
  await assert.rejects(b.link.acceptInvitation(await invite(fake, a.link)), /timed out/);
  nobody();
  for (const type of [0x01, 0x02]) {
    fake.intercept = message => [message.payload[0] === type ? flip(message) : message];
    await assert.rejects(b.link.acceptInvitation(await invite(fake, a.link)), /timed out/);
    nobody();
  }
  await assert.rejects(b.link.acceptInvitation('quotient-link:nonsense'), /not a Quotient link/);
  await assert.rejects(a.link.acceptInvitation(link), /this environment/);
});

test('a dropped pairing confirmation is rolled back where the protocol says', async t => {
  const fake = await relay(t);
  const a = environment(t, fake.url, 'Alice', { pairing: 400 }), b = environment(t, fake.url, 'Bob', { pairing: 400 });
  fake.intercept = message => message.from === b.link.address && message.payload[0] === 0x20 ? [] : [message];
  await assert.rejects(b.link.acceptInvitation(await invite(fake, a.link)), /timed out/);
  assert.deepEqual([a.link.list(), b.link.list(), stored(a.directory).peers, stored(b.directory).peers], [[], [], [], []]);
  fake.intercept = message => message.from === a.link.address && message.payload[0] === 0x20 ? [] : [message];
  await assert.rejects(b.link.acceptInvitation(await invite(fake, a.link)), /timed out/);
  assert.equal(a.link.list().length, 1);
  assert.deepEqual([b.link.list(), stored(b.directory).peers], [[], []]);
});

test('a fresh pairing replaces a known record only once it has succeeded', async t => {
  const { fake, a, b } = await paired(t, { pairing: 400 });
  const before = readFileSync(join(b.directory, 'link.json'), 'utf8');
  fake.intercept = message => message.payload[0] === 0x02 ? [] : [message];
  await assert.rejects(b.link.acceptInvitation(await invite(fake, a.link)), /timed out/);
  assert.equal(readFileSync(join(b.directory, 'link.json'), 'utf8'), before);
  fake.intercept = message => [message];
  await connected(a, b);
  await exchange(a, b, 'still the old pairing');
  await b.link.acceptInvitation(await invite(fake, a.link));
  await connected(a, b);
  await exchange(a, b, 'paired again');
});

test('an expired or cancelled invitation pairs nobody', async t => {
  const fake = await relay(t);
  const a = environment(t, fake.url, 'Alice', { invitation: 100 }), b = environment(t, fake.url, 'Bob', { pairing: 400 });
  const expired = await invite(fake, a.link);
  await sleep(200);
  await assert.rejects(b.link.acceptInvitation(expired), /refused/);
  const cancelled = await invite(fake, a.link);
  a.link.cancelInvitation();
  await assert.rejects(b.link.acceptInvitation(cancelled), /refused/);
  // Even a relay that lets an old ticket through gets no answer.
  const old = await invite(fake, a.link);
  const kept = fake.clients.get(a.link.address)!.invite;
  await sleep(200);
  fake.clients.get(a.link.address)!.invite = kept;
  await assert.rejects(b.link.acceptInvitation(old), /timed out/);
  assert.deepEqual([a.link.list(), b.link.list()], [[], []]);
});

test('a dropped confirmation on either side of the channel is retried', async t => {
  for (const side of [0, 1]) {
    const { fake, a, b, initiator, responder } = await paired(t);
    const from = [initiator, responder][side]!.link.address;
    let dropped = false;
    fake.intercept = message => {
      if (!dropped && message.from === from && message.payload[0] === 0x20) { dropped = true; return []; }
      return [message];
    };
    const restarted = initiator === a ? { a: a.restart(), b } : { a, b: b.restart() };
    await until(() => dropped);
    await connected(restarted.a, restarted.b);
    await exchange(restarted.a, restarted.b, `side ${side}`);
    assert.ok(count(fake, initiator.link.address, 0x11) >= 3);
  }
});

test('replayed and altered handshakes neither cut nor take over a channel', async t => {
  const { fake, a, b, initiator, responder } = await paired(t);
  await exchange(a, b, 'before');
  const first = fake.log.find(value => value.payload[0] === 0x11)!, second = fake.log.find(value => value.payload[0] === 0x12)!;
  fake.deliver(first); fake.deliver(second); fake.deliver(flip(first)); fake.deliver(flip(second));
  for (const message of fake.log.filter(value => value.payload[0] === 0x01 || value.payload[0] === 0x02)) fake.deliver(message);
  await sleep(100);
  assert.ok(open(a.link, b.link) && open(b.link, a.link));
  await exchange(a, b, 'after replay');

  // An altered answer is ignored, and the next attempt goes through.
  let altered = false;
  fake.intercept = message => {
    if (!altered && message.payload[0] === 0x12) { altered = true; return [flip(message)]; }
    return [message];
  };
  fake.deliver({ from: responder.link.address, to: initiator.link.address, payload: Buffer.from([0x13]) });
  await until(() => altered);
  await until(() => count(fake, initiator.link.address, 0x11) >= 3);
  await sleep(100);
  await connected(a, b);
  await exchange(a, b, 'after altered answer');

  // A repeated data message ends the channel, which then comes back.
  const starts = count(fake, initiator.link.address, 0x11);
  const data = fake.log.filter(value => value.from === a.link.address && value.payload[0] === 0x20 && value.payload.length > 17).at(-1)!;
  const delivered = b.received.length;
  fake.deliver(data);
  await until(() => count(fake, initiator.link.address, 0x11) > starts);
  await connected(a, b);
  await exchange(a, b, 'after repeated data');
  assert.equal(b.received.length, delivered + 1);
});

test('a lost channel is recovered on either side, and 0x13 is not sent to strangers', async t => {
  const { fake, a, b, initiator, responder } = await paired(t);
  for (const [victim, other] of [[responder, initiator], [initiator, responder]] as const) {
    const starts = count(fake, initiator.link.address, 0x11), lost = count(fake, responder.link.address, 0x13);
    // The initiator stays open on its old keys until the new ones are confirmed, and what it sends on them is lost.
    let switched = false;
    initiator.link.on('change', () => { if (open(initiator.link, responder.link)) switched = true; });
    fake.deliver({ from: other.link.address, to: victim.link.address, payload: Buffer.concat([Buffer.from([0x20]), Buffer.alloc(40, 9)]) });
    await until(() => count(fake, initiator.link.address, 0x11) > starts, 'a new handshake');
    await until(() => switched, 'the new keys');
    await connected(a, b);
    await exchange(a, b, `recovered ${victim === responder}`);
    if (victim === responder) assert.ok(count(fake, responder.link.address, 0x13) > lost);
  }
  const before = fake.log.length;
  fake.deliver({ from: Buffer.alloc(32, 3).toString('base64url'), to: responder.link.address, payload: Buffer.concat([Buffer.from([0x20]), Buffer.alloc(40)]) });
  await sleep(80);
  assert.equal(fake.log.length, before);
});

test('messages keep arriving in order while the channel is renewed', async t => {
  const { fake, a, b, initiator } = await paired(t, { renew: 60 });
  const starts = count(fake, initiator.link.address, 0x11);
  let closed = 0;
  for (const value of [a, b]) value.link.on('change', () => { if (!value.link.list()[0]!.open) closed++; });
  const sent: string[] = [];
  for (let index = 0; index < 120; index++) {
    sent.push(`m${index}`);
    await Promise.all([a.link.send(b.link.address, Buffer.from(`m${index}`)), b.link.send(a.link.address, Buffer.from(`m${index}`))]);
    await sleep(3);
  }
  await until(() => a.received.length === sent.length && b.received.length === sent.length, 'every message');
  assert.deepEqual(a.received.map(value => value.data), sent);
  assert.deepEqual(b.received.map(value => value.data), sent);
  assert.ok(count(fake, initiator.link.address, 0x11) >= starts + 3);
  assert.equal(closed, 0);
});

test('a channel key that is not the stored one never opens a channel', async t => {
  const { fake, a, b, responder } = await paired(t);
  responder.link.close();
  const file = stored(responder.directory);
  file.peers[0].channel = keyPair().publicKey.toString('base64url');
  writeFileSync(join(responder.directory, 'link.json'), JSON.stringify(file));
  const answers = count(fake, responder.link.address, 0x12);
  const again = responder.restart();
  const other = responder === a ? b : a;
  await until(() => count(fake, other.link.address, 0x11) >= 3);
  assert.equal(count(fake, responder.link.address, 0x12), answers);
  assert.ok(!open(again.link, other.link) && !open(other.link, again.link));
});

test('oversized and malformed messages from the relay drop the connection, which comes back', async t => {
  const { fake, a, b } = await paired(t);
  const bad: Array<() => void> = [
    () => fake.send(a.link.address, 'x'),
    () => fake.send(a.link.address, '[]'),
    () => fake.send(a.link.address, { type: 'unknown' }),
    () => fake.send(a.link.address, { type: 'presence', peer: 'short', online: true }),
    () => fake.send(a.link.address, { type: 'ready' }),
    () => fake.send(a.link.address, JSON.stringify({ type: 'undelivered', to: b.link.address, padding: 'x'.repeat(9000) })),
    () => fake.raw(fake.clients.get(a.link.address)!.socket, 2, Buffer.alloc(32)),
    () => fake.raw(fake.clients.get(a.link.address)!.socket, 2, Buffer.alloc(32 + 65_536)),
  ];
  for (const [index, misbehave] of bad.entries()) {
    const connections = fake.connections;
    misbehave();
    await until(() => fake.connections > connections, `reconnection ${index}`);
    await connected(a, b);
  }
  await exchange(a, b, 'still works');
});

test('a connection replaced with 4001 is not retried until the caller asks', async t => {
  const { fake, a, b } = await paired(t);
  fake.kick(a.link.address, 4001);
  await until(() => a.link.relays()[0]!.state === 'replaced');
  assert.match(a.link.relays()[0]!.error!, /4001/);
  const connections = fake.connections;
  await sleep(300);
  assert.equal(fake.connections, connections);
  await assert.rejects(a.link.send(b.link.address, Buffer.from('x')), /no open channel/);
  await assert.rejects(a.link.createInvitation(), /4001/);
  a.link.reconnect();
  await connected(a, b);
});
