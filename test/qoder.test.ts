import assert from 'node:assert/strict';
import test from 'node:test';
import { qoderArgs } from '../src/qoder.js';
import type { RunRequest } from '../src/types.js';

test('Qoder may use the Quotient tools, which its dont_ask mode refuses unless they are allowed by name', () => {
  const args = qoderArgs({ isolatedHome: '/sessions/1', cwd: '/projects/x', model: 'efficient', instructions: 'Work' } as RunRequest);
  const values = (flag: string) => args.flatMap((arg, index) => arg === flag ? [args[index + 1]] : []);
  assert.deepEqual(values('--permission-mode'), ['dont_ask']);
  assert.deepEqual(values('--allowed-tools'), ['mcp__quotient__*', 'mcp_list', 'mcp_get', 'mcp_call', 'WebSearch', 'WebFetch']);
  // mcp_call reaches every server it can see, so there must be only ours.
  assert.deepEqual(values('--allowed-mcp-server-names'), ['quotient']);
  assert.ok(args.includes('--strict-mcp-config'));
  // --tools takes every value up to the next option.
  assert.deepEqual(args.slice(-4), ['--tools', 'WebSearch', 'WebFetch', '--print']);
});
