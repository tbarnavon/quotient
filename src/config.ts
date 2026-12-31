import { readFileSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { orchestratorSelection } from './types.js';
import { maxDirectory } from './gateway.js';
import { tokenFeaturesSchema } from './token-features.js';

const absolutePath = z.string().refine(isAbsolute, 'must be an absolute path');
export const executionProvider = z.enum(['claude', 'codex', 'qoder', 'kimi']);
const modelFields = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
  name: z.string().min(1).max(100).optional(),
  provider: executionProvider,
  account: z.string().regex(/^[a-zA-Z0-9._-]+$/).optional(),
  context_tokens: z.number().int().positive().optional(),
  model: z.string().min(1).max(100),
  relative_cost: z.number().positive(),
}).strict();
// Strengths and capabilities now live in the model cheat sheet. Older saved catalogs and
// configuration files still carry them, so drop them instead of rejecting the model.
export const modelSchema = z.preprocess(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { strengths: _strengths, capabilities: _capabilities, ...rest } = value as Record<string, unknown>;
  return rest;
}, modelFields);
const explicitCostModels = new WeakSet<z.infer<typeof modelFields>>();
export const hasExplicitModelCost = (model: Model) => explicitCostModels.has(model);

const imageName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9/_.:@-]*$/);
export const configSchema = z.object({
  data_dir: absolutePath.default(resolve('.quotient')),
  knowledge_dir: absolutePath.default(resolve('knowledge')),
  // Prompting guides are edited in the Prompting tab now; say so instead of a bare "unrecognized key".
  knowledge_sources: z.never({ error: 'knowledge_sources was removed: prompting guides are managed in the Prompting tab of the model cheat sheet. Delete this key.' }).optional(),
  scratch_root: absolutePath.default(resolve('.quotient-scratch')),
  runtime: z.object({ idle_timeout_ms: z.number().int().min(1000).max(3600000).default(300000),
    cpus: z.number().int().min(1).max(64).default(1), memory_gb: z.number().int().min(1).max(256).default(1) }).strict()
    .default({ idle_timeout_ms: 300000, cpus: 1, memory_gb: 1 }),
  workspace_roots: z.array(absolutePath).min(1),
  server: z.object({
    host: z.enum(['127.0.0.1', '0.0.0.0']).default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(4317),
  }).strict().default({ host: '127.0.0.1', port: 4317 }),
  auto_model_research: z.boolean().default(false),
  orchestrator: z.object({
    provider: executionProvider.optional(),
    model: z.string().default('claude-opus'),
    /** Takes over when `model` cannot run. Settings override it. */
    backup_model: z.string().optional(),
    parallelism: z.object({ enabled: z.boolean(), max_workers: z.number().int().min(1).max(10), native_subagents: z.boolean() }).strict()
      .default({ enabled: false, max_workers: 1, native_subagents: false }),
  }).strict().default(() => ({ model: 'claude-opus', parallelism: { enabled: false, max_workers: 1, native_subagents: false } })),
  models: z.array(modelSchema).min(1).transform(models => {
    for (const model of models) explicitCostModels.add(model);
    return models;
  }).default((): z.infer<typeof modelFields>[] => ([
    { id: 'claude-opus', provider: 'claude', model: 'opus', relative_cost: 2 },
    { id: 'claude-sonnet', provider: 'claude', model: 'sonnet', relative_cost: 1 },
    { id: 'claude-haiku', provider: 'claude', model: 'haiku', relative_cost: 0.1 },
  ])),
  accounts: z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9._-]+$/), provider: executionProvider, credential_home: absolutePath }).strict()).default([]),
  workers: z.object({ idle_timeout_ms: z.number().int().min(1000).max(3600000).default(60000), max_messages: z.number().int().min(1).max(100).default(10),
    cpus: z.number().int().min(1).max(64).default(1), memory_gb: z.number().int().min(1).max(256).default(1) }).strict()
    .default({ idle_timeout_ms: 60000, max_messages: 10, cpus: 1, memory_gb: 1 }),
  permissions: z.object({
    default_mode: z.enum(['supervised', 'auto-edits', 'full-access']).default('supervised'),
    approval_timeout_ms: z.number().int().min(1000).max(3600000).default(600000),
  }).strict().default({ default_mode: 'supervised', approval_timeout_ms: 600000 }),
  budget: z.object({
    max_tokens: z.number().int().min(100).default(100000),
    max_delegations: z.number().int().min(0).max(10).default(3),
    timeout_ms: z.number().int().min(1000).max(3600000).default(600000),
    max_tool_calls: z.number().int().min(1).max(1000).default(500),
  }).strict().default({ max_tokens: 100000, max_delegations: 3, timeout_ms: 600000, max_tool_calls: 500 }),
  sessions: z.object({
    launcher: absolutePath.default('/usr/local/bin/quotient-session'),
    codex_binary: absolutePath.optional(),
    qoder_entry: absolutePath.optional(),
    kimi_entry: absolutePath.optional(),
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
    budget_thresholds: z.array(z.number().int().min(1).max(99)).default([50, 80]),
  }).strict().default(() => ({ step_percent: 5, switch_percent: 90, budget_thresholds: [50, 80] })),
  compaction: z.object({
    /** Claude and Codex compact near this many context tokens; 0 leaves the CLI's default. */
    auto_tokens: z.number().int().min(0).max(1_000_000).refine(n => n === 0 || n >= 100_000, 'must be 0 or at least 100000').default(200_000),
    /** Compacts a large idle Claude chat while its prompt cache is still warm. */
    idle: z.boolean().default(true),
    idle_minutes: z.number().int().min(1).max(55).default(50),
    idle_tokens: z.number().int().min(1000).default(150_000),
  }).strict().default(() => ({ auto_tokens: 200_000, idle: true, idle_minutes: 50, idle_tokens: 150_000 })),
  token_features: tokenFeaturesSchema.default(() => tokenFeaturesSchema.parse({})),
  // Download-only internet access for sandboxes. Absent means none.
  gateway: z.object({ directory: absolutePath.max(maxDirectory) }).strict().optional(),
  spawner: z.object({
    url: z.url().refine(v => ['http:', 'https:'].includes(new URL(v).protocol)),
    host: z.enum(['127.0.0.1', '0.0.0.0']).default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(4318),
    image: imageName.default('quotient-sandbox:0.0.1'),
    network: z.literal('none').default('none'),
    gid: z.number().int().min(1).default(1000),
  }).strict().default({ url: 'http://127.0.0.1:4318', host: '127.0.0.1', port: 4318, image: 'quotient-sandbox:0.0.1', network: 'none', gid: 1000 }),
}).strict().superRefine((c, ctx) => {
  if (new Set(c.models.map(m => m.id)).size !== c.models.length) ctx.addIssue({ code: 'custom', message: 'model ids must be unique' });
  if (c.models.some(m => m.id === orchestratorSelection)) ctx.addIssue({ code: 'custom', path: ['models'], message: 'The Orchestrator selection ID is reserved' });
  const selected = c.models.find(m => m.id === c.orchestrator.model || (c.orchestrator.provider === m.provider && m.model === c.orchestrator.model));
  if (!selected) ctx.addIssue({ code: 'custom', message: 'orchestrator model must exist' });
  if (selected && c.orchestrator.provider && selected.provider !== c.orchestrator.provider) ctx.addIssue({ code: 'custom', message: 'orchestrator provider must match its model' });
  const backup = c.orchestrator.backup_model;
  if (backup && !c.models.some(m => m.id === backup)) ctx.addIssue({ code: 'custom', message: 'backup orchestrator model must exist' });
  if (backup && backup === selected?.id) ctx.addIssue({ code: 'custom', message: 'backup orchestrator model must differ from the orchestrator model' });
  if (new Set(c.accounts.map(a => a.id)).size !== c.accounts.length) ctx.addIssue({ code: 'custom', message: 'account ids must be unique' });
  if (!c.sessions.codex_binary && [...c.models, ...c.accounts].some(entry => entry.provider === 'codex')) {
    ctx.addIssue({ code: 'custom', path: ['sessions', 'codex_binary'], message: 'Codex requires an explicitly configured native executable' });
  }
  for (const provider of ['qoder', 'kimi'] as const) {
    const entry = `${provider}_entry` as const;
    if (!c.sessions[entry] && [...c.models, ...c.accounts].some(model => model.provider === provider)) {
      ctx.addIssue({ code: 'custom', path: ['sessions', entry], message: `${provider} requires its explicitly configured official CLI entry` });
    }
  }
  for (const m of c.models) if (m.account && !c.accounts.some(a => a.id === m.account && a.provider === m.provider)) ctx.addIssue({ code: 'custom', message: `model ${m.id} must reference an account for ${m.provider}` });
}).transform(c => {
  const selected = c.models.find(m => m.id === c.orchestrator.model || (c.orchestrator.provider === m.provider && m.model === c.orchestrator.model))!;
  return { ...c, orchestrator: { ...c.orchestrator, provider: selected.provider, model: selected.id } };
});
export type Config = z.infer<typeof configSchema>;
export type Model = Config['models'][number];
export function loadConfig(path = process.env.QUOTIENT_CONFIG ?? 'quotient.yaml'): Config {
  let contents: string;
  try { contents = readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EISDIR') throw new Error(`Quotient configuration path ${path} is a directory. Mount a YAML file at that path or remove the mount to use the image configuration.`, { cause: error });
    throw error;
  }
  const config = configSchema.parse(parse(contents));
  config.spawner.gid = workspaceGid(process.env.QUOTIENT_WORKSPACE_GID, config.spawner.gid);
  // A local stack runs the sandbox image published with it.
  if (process.env.QUOTIENT_SANDBOX_IMAGE) config.spawner.image = imageName.parse(process.env.QUOTIENT_SANDBOX_IMAGE);
  return config;
}
/**
 * The group agents run in. A local stack passes the group of the user who owns the projects folder, so both can edit
 * each other's files. System groups (and root) are refused; the launcher takes ids up to 265535.
 */
export function workspaceGid(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const gid = Number(value);
  if (Number.isInteger(gid) && gid >= 100 && gid <= 265535) return gid;
  console.error(`Agents keep group ${fallback}: group ${value} cannot be used`);
  return fallback;
}
export function secret(name: string): string {
  const value = process.env[name];
  if (!value || value.length < 32) throw new Error(`${name} must contain at least 32 characters`);
  return value;
}
