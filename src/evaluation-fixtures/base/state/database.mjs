import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { requireThat, wholeNumber } from '../lib/errors.mjs';
import { settings } from './settings.mjs';

const collections = ['rooms', 'events', 'coupons', 'bookings', 'ledger', 'checkIns'];

export function emptyState(overrides) {
  return {
    version: 1,
    nextBooking: 1,
    settings: settings(overrides),
    ...Object.fromEntries(collections.map(name => [name, []])),
  };
}

export function decodeState(text) {
  const data = JSON.parse(text);
  requireThat(data && data.version === 1, 'state-version', 'Unsupported database version');
  wholeNumber(data.nextBooking, 'nextBooking', 1);
  data.settings = settings(data.settings);
  for (const name of collections) {
    requireThat(Array.isArray(data[name]), 'invalid-state', 'Missing database collection', { name });
  }
  return data;
}

export async function readState(path) {
  try {
    return decodeState(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
}

export async function writeState(path, state) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
