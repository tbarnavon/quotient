// End to end against the real relay binary. Set QUOTIENT_RELAY_BINARY to run it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_PLAINTEXT } from '../src/link.js';
import { connected, environment, exchange, open, ordered, sleep, until } from './link-helpers.js';

const binary = process.env.QUOTIENT_RELAY_BINARY;

test('environments pair and talk through the real relay', { skip: !binary && 'QUOTIENT_RELAY_BINARY is not set', timeout: 60_000 }, async t => {
  const data = mkdtempSync(join(tmpdir(), 'quotient-relay-test-'));
  const child = spawn(binary!, [], { env: { RELAY_HOST: '127.0.0.1', RELAY_PORT: '0', RELAY_DATABASE: join(data, 'relay.db') }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill('SIGTERM'); await exited; rmSync(data, { recursive: true, force: true }); });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  await until(() => /Relay listening on port \d+/.test(output), 'the relay to start');
  const url = `http://127.0.0.1:${/Relay listening on port (\d+)/.exec(output)![1]}`;

  const a = environment(t, url, 'Alice'), b = environment(t, url, 'Bob'), c = environment(t, url, 'Carol');
  // The relay does not acknowledge `invite`; a person copying the link is slow enough, a test is not.
  const invite = async () => { const link = await a.link.createInvitation(); await sleep(100); return link; };
  const link = await invite();
  await b.link.acceptInvitation(link);
  await connected(a, b);
  await exchange(a, b, 'hello');
  await assert.rejects(c.link.acceptInvitation(link), /refused/);

  await c.link.acceptInvitation(await invite());
  await connected(a, c);
  await exchange(a, c, 'second environment');
  assert.equal(a.link.list().length, 2);

  await b.link.send(a.link.address, Buffer.alloc(MAX_PLAINTEXT, 'y'));
  await until(() => a.received.some(value => value.data.length === MAX_PLAINTEXT));

  const again = b.restart();
  await connected(a, again);
  await exchange(a, again, 'after restart');

  // The same identity somewhere else takes over, and the first stays away.
  const [first] = ordered(a, c);
  const twin = environment(t, url, 'twin', {}, first.directory);
  await until(() => first.link.relays()[0]!.state === 'replaced', '4001');
  twin.link.close();
  first.link.reconnect();
  await connected(a, c);
  await exchange(a, c, 'after takeover');

  c.link.forget(a.link.address);
  await until(() => !open(a.link, c.link) && !a.link.list().find(value => value.address === c.link.address)!.online);
});
