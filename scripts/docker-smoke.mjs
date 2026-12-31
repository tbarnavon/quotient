// Runs inside the test stack's orchestrator container, which holds the spawner token and can reach the spawner:
//   docker compose -f compose.test.yaml exec -T orchestrator node --input-type=module - < scripts/docker-smoke.mjs
// SMOKE_WORKSPACE is the project folder to use in another stack, such as the local one.
// It uses a real sandbox and no model, login or subscription.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { SpawnerClient } from '/app/dist/src/spawner.js';

const workspace = process.env.SMOKE_WORKSPACE ?? '/var/tmp/quotient-test/projects/smoke';
const spawner = new SpawnerClient('http://spawner:4318/', process.env.QUOTIENT_SPAWNER_TOKEN);
const id = randomUUID(), uid = 200001;
const allowed = 'registry.npmjs.org', refused = 'example.com';
const step = message => console.log(`ok - ${message}`);

for (let attempt = 1; ; attempt++) {
  try { assert.equal((await spawner.network({ global: [allowed], projects: {} })).available, true, 'The gateway does not answer'); break; }
  catch (error) { if (attempt === 30) throw error; await delay(2000); }
}
step('the spawner and the gateway answer');

const owner = { chatId: randomUUID(), role: 'worker', uid };
await spawner.create(id, workspace, owner);
try {
  const run = async (command, timeout = 30000) => {
    const result = await spawner.exec(id, command, timeout);
    assert.equal(result.timedOut, false, `Timed out: ${command}`);
    return result;
  };
  const passes = async command => {
    const result = await run(command);
    assert.equal(result.exitCode, 0, `${command}\n${result.stdout}${result.stderr}`);
    return result.stdout.trim();
  };

  assert.equal(await passes('id -u'), String(uid));
  assert.equal(await passes('pwd'), workspace);
  assert.equal((await run('exit 7')).exitCode, 7);
  step('a command runs as the sandbox user in the workspace and returns its exit code');

  await passes('echo from-sandbox > smoke.txt');
  assert.equal(await readFile(`${workspace}/smoke.txt`, 'utf8'), 'from-sandbox\n');
  step('a file written in the sandbox reaches the orchestrator');

  assert.match(await passes("awk '$2 == \"/\" { print $4 }' /proc/mounts"), /^ro(,|$)/m, 'The root filesystem is writable');
  assert.equal(await passes('test -e /var/run/docker.sock && echo present || echo absent'), 'absent');
  assert.equal(await passes("awk '/^CapEff/ { print $2 }' /proc/self/status"), '0000000000000000');
  assert.equal(await passes('cat /sys/fs/cgroup/memory.max'), String(1024 ** 3));
  step('the root filesystem is read-only, and there is no Docker socket, capability or memory above the limit');

  assert.notEqual((await run(`curl --noproxy '*' --silent --max-time 10 https://${allowed}/`)).exitCode, 0, 'The sandbox reached the internet directly');
  const blocked = await run(`curl --fail --silent --max-time 10 https://${refused}/`);
  assert.notEqual(blocked.exitCode, 0, 'The gateway let a refused host through');
  assert.deepEqual(blocked.blocked_domains, [refused]);
  await passes(`curl --fail --silent --show-error --retry 3 --max-time 25 --output /dev/null https://${allowed}/is-number/latest`);
  step('downloads work only through the gateway and only from an allowed host');

  await passes('echo kept > "$HOME/tool" && echo lost > /tmp/tool');
  await spawner.create(id, workspace, { ...owner, renew: true });
  assert.equal(await passes('cat "$HOME/tool"; test -e /tmp/tool || echo new; touch "$HOME/more"'), 'kept\nnew');
  step('a sandbox replaced for new packages keeps its home');
} finally {
  await spawner.stop(id);
  await rm(`${workspace}/smoke.txt`, { force: true });
}
await assert.rejects(spawner.exec(id, 'true', 5000), /Unknown sandbox/);
await spawner.create(id, workspace, owner);
try { assert.equal((await spawner.exec(id, 'cat "$HOME/tool" && touch "$HOME/again"', 5000)).stdout.trim(), 'kept', 'The home did not outlive its sandbox'); }
finally { await spawner.stop(id); }
step('a stopped sandbox is gone, and finds its home again when it is called back');
