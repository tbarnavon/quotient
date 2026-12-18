import { readFileSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

const absolutePath = z.string().refine(isAbsolute, 'must be an absolute path');
const model = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
  provider: z.enum(['claude', 'codex']),
  model: z.string().min(1).max(100),
  relative_cost: z.number().positive(),
  capabilities: z.array(z.enum(['text', 'code', 'vision'])).default(['text', 'code']),
}).strict();
export const configSchema = z.object({
  data_dir: absolutePath.default(resolve('.quotient')),
  workspace_roots: z.array(absolutePath).min(1),
  server: z.object({
    host: z.enum(['127.0.0.1', '0.0.0.0']).default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(4317),
  }).strict().default({ host: '127.0.0.1', port: 4317 }),
  orchestrator: z.object({
    model: z.string().default('claude-opus'),
    parallelism: z.object({ enabled: z.boolean(), max_workers: z.number().int().min(1).max(10), native_subagents: z.literal(false) }).strict()
      .default({ enabled: false, max_workers: 1, native_subagents: false }),
  }).strict().default({ model: 'claude-opus', parallelism: { enabled: false, max_workers: 1, native_subagents: false } }),
  models: z.array(model).min(1).default([
    { id: 'claude-opus', provider: 'claude', model: 'opus', relative_cost: 3, capabilities: ['text', 'code'] },
    { id: 'claude-sonnet', provider: 'claude', model: 'sonnet', relative_cost: 1, capabilities: ['text', 'code'] },
    { id: 'claude-haiku', provider: 'claude', model: 'haiku', relative_cost: 0.3, capabilities: ['text', 'code'] },
  ]),
  budget: z.object({
    max_tokens: z.number().int().min(100).default(100000),
    max_delegations: z.number().int().min(0).max(10).default(3),
    timeout_ms: z.number().int().min(1000).max(3600000).default(600000),
    max_tool_calls: z.number().int().min(1).max(1000).default(100),
  }).strict().default({ max_tokens: 100000, max_delegations: 3, timeout_ms: 600000, max_tool_calls: 100 }),
  sessions: z.object({
    launcher: absolutePath.default('/usr/local/bin/quotient-session'),
    home_root: absolutePath.default('/sessions'),
    credential_home: absolutePath.default('/home/node'),
  }).strict().default({ launcher: '/usr/local/bin/quotient-session', home_root: '/sessions', credential_home: '/home/node' }),
  usage_lookup: z.object({
    qoder: z.string().min(1).max(1024).default('qodercli'),
    kimi: z.string().min(1).max(1024).default('kimi'),
  }).strict().default({ qoder: 'qodercli', kimi: 'kimi' }),
  quota: z.object({
    step_percent: z.number().int().min(1).max(100).default(5),
    switch_percent: z.number().min(1).max(100).default(90),
  }).strict().default({ step_percent: 5, switch_percent: 90 }),
  spawner: z.object({
    url: z.url().refine(v => ['http:', 'https:'].includes(new URL(v).protocol)),
    host: z.enum(['127.0.0.1', '0.0.0.0']).default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(4318),
    image: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9/_.:@-]*$/).default('quotient-sandbox:0.0.1'),
    network: z.literal('none').default('none'),
    uid: z.number().int().min(1).default(1000),
    gid: z.number().int().min(1).default(1000),
  }).strict().default({ url: 'http://127.0.0.1:4318', host: '127.0.0.1', port: 4318, image: 'quotient-sandbox:0.0.1', network: 'none', uid: 1000, gid: 1000 }),
}).strict().superRefine((c, ctx) => {
  if (new Set(c.models.map(m => m.id)).size !== c.models.length) ctx.addIssue({ code: 'custom', message: 'model ids must be unique' });
  if (!c.models.some(m => m.id === c.orchestrator.model)) ctx.addIssue({ code: 'custom', message: 'orchestrator model must exist' });
});
export type Config = z.infer<typeof configSchema>;
export type Model = Config['models'][number];
export function loadConfig(path = process.env.QUOTIENT_CONFIG ?? 'quotient.yaml'): Config {
  return configSchema.parse(parse(readFileSync(path, 'utf8')));
}
export function secret(name: string): string {
  const value = process.env[name];
  if (!value || value.length < 32) throw new Error(`${name} must contain at least 32 characters`);
  return value;
}
