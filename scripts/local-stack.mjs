#!/usr/bin/env node
// Writes what the desktop installer ships for the local environment into a folder:
//   QUOTIENT_LOCAL_IMAGES='{"orchestrator":"…@sha256:…",…}' node scripts/local-stack.mjs <output-dir>
// compose.local.yaml, and images.json with the ready-made images the app downloads. Without the variable, as in a
// developer build, images.json is left out and the app refuses the local environment.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const services = ['orchestrator', 'client', 'spawner', 'gateway', 'sandbox'];
// A tag alone can be moved; the digest makes every installation run the images of its release.
const pinned = /^[^\s@]+@sha256:[0-9a-f]{64}$/;

function images(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('QUOTIENT_LOCAL_IMAGES is not JSON'); }
  const keys = value && typeof value === 'object' ? Object.keys(value) : [];
  if (keys.length !== services.length || !services.every(name => keys.includes(name)))
    throw new Error(`QUOTIENT_LOCAL_IMAGES needs exactly these keys: ${services.join(', ')}`);
  const loose = services.filter(name => typeof value[name] !== 'string' || !pinned.test(value[name]));
  if (loose.length) throw new Error(`QUOTIENT_LOCAL_IMAGES does not pin with @sha256: ${loose.join(', ')}`);
  return Object.fromEntries(services.map(name => [name, value[name]]));
}

function main(output) {
  const target = resolve(output);
  const set = process.env.QUOTIENT_LOCAL_IMAGES;
  const list = set ? images(set) : null;
  // LF whatever the checkout uses, so every build platform gives the same stack version.
  const compose = readFileSync(join(root, 'compose.local.yaml'), 'utf8').replaceAll('\r\n', '\n');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'compose.local.yaml'), compose);
  if (list) writeFileSync(join(target, 'images.json'), `${JSON.stringify(list, null, 2)}\n`);
  else rmSync(join(target, 'images.json'), { force: true });
}

if (process.argv.length !== 3) { console.error('Usage: node scripts/local-stack.mjs <output-dir>'); process.exitCode = 2; }
else try { main(process.argv[2]); } catch (error) { console.error(error.message); process.exitCode = 1; }
