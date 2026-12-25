// The T3 server is built apart from this package, so it carries copies of the link protocol.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

// Compiled tests run from dist/test, so the sources are found from the repository root.
const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');
/** Everything but where modules come from, which is all a copy may change. */
const body = (text: string) => text.replace(/^(import .* from )'[^']*';$/gm, "$1'';");

for (const file of ['link.ts', 'link-noise.ts']) {
  test(`the T3 server's copy of src/${file} has not drifted`, () => {
    const copy = read(`t3/apps/server/src/phoneLink/${file}`).split('\n');
    assert.match(copy[0]!, new RegExp(`^// COPY of src/${file.replace('.', '\\.')}`));
    // The two header lines are the only addition.
    assert.equal(body(copy.slice(2).join('\n')), body(read(`src/${file}`)));
  });
}
