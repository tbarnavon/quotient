/**
 * Removes the saved login of a Claude account entry that was deleted in the app without signing out.
 * The app says which entries it has; nothing else is known about them.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { NativeAuth } from './native-auth.js';
import { nativeInstance } from './native-auth.js';
import type { Orchestrator } from './orchestrator.js';

const instanceList = z.array(nativeInstance).max(1000);
const base = { provider: z.literal('claude'), instances: instanceList.min(1) };
/**
 * `removed` are entries that disappeared between two lists the app read; `named` is what its settings file named at
 * startup. An empty list is refused: it is how a list that could not be read looks, not "delete everything".
 */
export const accountList = z.union([
  z.object({ ...base, removed: instanceList.min(1) }).strict(),
  z.object({ ...base, named: instanceList }).strict(),
]);
const stored = z.array(z.object({ provider: z.string(), instance: z.string(), account: z.string().nullable() }));

export async function removeDeletedAccounts(engine: Orchestrator, nativeAuth: NativeAuth, raw: unknown): Promise<{ removed: string[] }> {
  const list = accountList.parse(raw);
  const { provider, instances } = list;
  // Throws when the core's own list cannot be read, and then nothing happens.
  const known = stored.parse(engine.store.nativeAccounts()).filter(entry => entry.provider === provider);
  const present = new Set(instances);
  const used = new Set(known.filter(entry => present.has(entry.instance)).map(entry => entry.account));
  if ('named' in list) {
    // A settings file that names none of the added accounts was probably reset, so it proves no deletion.
    const added = known.filter(entry => entry.account !== null);
    if (added.length && !added.some(entry => list.named.includes(entry.instance))) {
      console.log('No saved logins removed: the settings name none of the added accounts.');
      return { removed: [] };
    }
  }
  const gone = 'removed' in list ? new Set(list.removed) : undefined;
  const removed: string[] = [];
  for (const entry of known) {
    // No account is the main login, which is never removed.
    if (present.has(entry.instance) || (gone && !gone.has(entry.instance)) || entry.account === null || used.has(entry.account)) continue;
    const account = engine.nativeAccount(provider, entry.instance);
    // Only a login this core made for an entry, never one from the configuration file.
    if (!account || resolve(account.credential_home) !== join(resolve(engine.config.sessions.credential_home), '.quotient-accounts', entry.account)) continue;
    if (!existsSync(account.credential_home)) continue;
    try {
      // A sign-in under way refuses; the next list takes it.
      await nativeAuth.handle(provider, { action: 'logout', instance: entry.instance, owner: '' }, account);
      engine.signedOut(provider, account.id);
      removed.push(entry.instance);
    } catch (error) { console.error(`The login of a deleted account entry could not be removed: ${(error as Error).message}`); }
  }
  return { removed };
}
