import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// Compiled tests run from dist/test, so the built modules are found from the repository root.
const built = (path: string) => pathToFileURL(join(process.cwd(), 'dist', path)).href;

test('link-phone runs the fork command on the given home without the core secrets or any write', () => {
  const directory = mkdtempSync(join(tmpdir(), 'quotient-link-phone-'));
  try {
    const entry = join(directory, 'bin.mjs'), record = join(directory, 'record.json'), home = join(directory, 'home');
    writeFileSync(entry, `import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), env: process.env }));
      console.log('invitation');
      process.exit(3);`);
    // Its own process: the command's output goes straight to the terminal it was started on.
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { linkPhone } from ${JSON.stringify(built('src/t3.js'))};
      process.exitCode = await linkPhone(${JSON.stringify(home)}, ${JSON.stringify(entry)});`],
    { encoding: 'utf8', env: { ...process.env, QUOTIENT_TOKEN: 'core-token', QUOTIENT_SPAWNER_TOKEN: 'spawner-token', T3CODE_HOME: '/elsewhere' } });
    assert.equal(result.status, 3);
    assert.equal(result.stdout, 'invitation\n');
    const seen = JSON.parse(readFileSync(record, 'utf8')) as { args: string[]; env: Record<string, string> };
    assert.deepEqual(seen.args, ['link-phone', '--base-dir', home]);
    assert.equal(seen.env.T3CODE_HOME, home);
    assert.equal(seen.env.QUOTIENT_TOKEN, undefined);
    assert.equal(seen.env.QUOTIENT_SPAWNER_TOKEN, undefined);
    assert.deepEqual(readdirSync(directory).sort(), ['bin.mjs', 'record.json']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('link-phone is in the help', () => {
  const env = { ...process.env };
  delete env.QUOTIENT_TOKEN;
  const cli = join(process.cwd(), 'dist/src/cli.js');
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', env });
  assert.match(help.stdout, /^ {2}link-phone /m);
});

test('link-phone passes Ctrl+C on and reports how the fork command ended', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'quotient-link-phone-'));
  try {
    const entry = join(directory, 'bin.mjs');
    writeFileSync(entry, `process.on('SIGINT', () => process.exit(130));
      setInterval(() => {}, 1000);
      console.log('waiting');`);
    const parent = spawn(process.execPath, ['--input-type=module', '-e',
      `import { linkPhone } from ${JSON.stringify(built('src/t3.js'))};
      process.exitCode = await linkPhone(${JSON.stringify(directory)}, ${JSON.stringify(entry)});`],
    { stdio: ['ignore', 'pipe', 'inherit'] });
    await once(parent.stdout, 'data');
    parent.kill('SIGINT');
    assert.equal((await once(parent, 'exit'))[0], 130);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
