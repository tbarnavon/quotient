import { z } from 'zod';
import type { Config } from './config.js';
import { HttpError } from './http.js';
import type { Store } from './store.js';

/**
 * Behaviour the operator tunes in Settings. quotient.yaml only supplies the starting values; once saved
 * here, the database wins. Deployment wiring (paths, ports, binaries, credential folders) stays in the file.
 */
export const userSettingsSchema = z.object({
  budget: z.object({
    max_tokens: z.number().int().min(100).max(100_000_000),
    max_delegations: z.number().int().min(0).max(10),
    timeout_ms: z.number().int().min(1000).max(3600000),
    max_tool_calls: z.number().int().min(1).max(1000),
  }).strict(),
  quota: z.object({
    step_percent: z.number().int().min(1).max(100),
    switch_percent: z.number().min(1).max(100),
    budget_thresholds: z.array(z.number().int().min(1).max(99)).max(5),
  }).strict(),
  parallelism: z.object({ enabled: z.boolean(), max_workers: z.number().int().min(1).max(10), native_subagents: z.boolean() }).strict(),
  workers: z.object({ idle_timeout_ms: z.number().int().min(1000).max(3600000), max_messages: z.number().int().min(1).max(100) }).strict(),
  permissions: z.object({
    default_mode: z.enum(['supervised', 'auto-edits', 'full-access']),
    approval_timeout_ms: z.number().int().min(1000).max(600000),
  }).strict(),
  runtime: z.object({ idle_timeout_ms: z.number().int().min(1000).max(3600000) }).strict(),
}).strict();
export type UserSettings = z.infer<typeof userSettingsSchema>;

export function settingsOf(config: Config): UserSettings {
  return structuredClone({
    budget: config.budget, quota: config.quota, parallelism: config.orchestrator.parallelism,
    workers: config.workers, permissions: config.permissions, runtime: config.runtime,
  });
}
function apply(config: Config, settings: UserSettings): void {
  const next = structuredClone(settings);
  config.budget = next.budget; config.quota = next.quota; config.orchestrator.parallelism = next.parallelism;
  config.workers = next.workers; config.permissions = next.permissions; config.runtime = next.runtime;
}

const key = 'user_settings';
export class UserSettingsStore {
  private readonly defaults: UserSettings;
  constructor(private readonly store: Store, private readonly config: Config) {
    this.defaults = settingsOf(config);
    const saved = this.saved();
    if (saved) apply(config, saved);
  }
  private saved(): UserSettings | undefined {
    const value = this.store.db.prepare('SELECT value FROM server_preferences WHERE key=?').get(key)?.value;
    if (value === undefined) return undefined;
    // Saved before a field existed: fill it from the file instead of dropping every saved value.
    const parsed = userSettingsSchema.safeParse(merge(this.defaults, JSON.parse(String(value))));
    if (!parsed.success) console.error(`Ignoring saved settings that no longer validate: ${parsed.error.message}`);
    return parsed.success ? parsed.data : undefined;
  }
  view() { return { values: settingsOf(this.config), defaults: structuredClone(this.defaults), customized: this.saved() !== undefined }; }
  update(raw: unknown) {
    const parsed = userSettingsSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(400, `Invalid settings: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
    this.store.db.prepare('INSERT INTO server_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(parsed.data));
    apply(this.config, parsed.data);
    return this.view();
  }
  reset() {
    this.store.db.prepare('DELETE FROM server_preferences WHERE key=?').run(key);
    apply(this.config, this.defaults);
    return this.view();
  }
}

function merge(base: unknown, override: unknown): unknown {
  if (!base || typeof base !== 'object' || Array.isArray(base) || !override || typeof override !== 'object' || Array.isArray(override)) return override ?? base;
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [name, value] of Object.entries(override as Record<string, unknown>)) result[name] = merge(result[name], value);
  return result;
}
