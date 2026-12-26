import { realpath } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { z } from 'zod';
import type { Config } from './config.js';
import { HttpError } from './http.js';
import type { Store } from './store.js';
import { workspace } from './spawner.js';
import { accessDomains, domainError, networkSources, type NetworkAccess, type NetworkPolicy } from './network-rules.js';

/**
 * Behaviour the operator tunes in Settings. quotient.yaml only supplies the starting values; once saved
 * here, the database wins. Deployment wiring (paths, ports, binaries, credential folders) stays in the file.
 */
export const userSettingsSchema = z.object({
  auto_model_research: z.boolean().optional(),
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
  workers: z.object({ idle_timeout_ms: z.number().int().min(1000).max(3600000), max_messages: z.number().int().min(1).max(100),
    cpus: z.number().int().min(1).max(64), memory_gb: z.number().int().min(1).max(256) }).strict(),
  permissions: z.object({
    default_mode: z.enum(['supervised', 'auto-edits', 'full-access']),
    approval_timeout_ms: z.number().int().min(1000).max(3600000),
  }).strict(),
  runtime: z.object({ idle_timeout_ms: z.number().int().min(1000).max(3600000),
    cpus: z.number().int().min(1).max(64), memory_gb: z.number().int().min(1).max(256) }).strict(),
}).strict();
export type UserSettings = z.infer<typeof userSettingsSchema>;

export function settingsOf(config: Config): UserSettings {
  return structuredClone({
    auto_model_research: config.auto_model_research,
    budget: config.budget, quota: config.quota, parallelism: config.orchestrator.parallelism,
    workers: config.workers, permissions: config.permissions, runtime: config.runtime,
  });
}
function apply(config: Config, settings: UserSettings): void {
  const next = structuredClone(settings);
  config.auto_model_research = next.auto_model_research ?? config.auto_model_research;
  config.budget = next.budget; config.quota = next.quota; config.orchestrator.parallelism = next.parallelism;
  config.workers = next.workers; config.permissions = next.permissions; config.runtime = next.runtime;
}

const key = 'user_settings';
export class UserSettingsStore {
  private readonly defaults: UserSettings;
  constructor(private readonly store: Store, private readonly config: Config) {
    this.defaults = settingsOf(config);
    this.raiseOldApprovalDefault();
    const saved = this.saved();
    if (saved) apply(config, saved);
  }
  /**
   * Saving any setting stored all of them, so installs hold the old 60 s approval default although nobody chose it.
   * Only exactly that value is raised, and only once, so that 60 s chosen afterwards stays.
   */
  private raiseOldApprovalDefault(): void {
    const marker = 'approval_timeout_default_raised';
    const read = this.store.db.prepare('SELECT value FROM server_preferences WHERE key=?');
    if (read.get(marker)) return;
    const value = read.get(key)?.value;
    const settings = value === undefined ? undefined : JSON.parse(String(value));
    if (settings?.permissions?.approval_timeout_ms === 60_000) {
      settings.permissions.approval_timeout_ms = 600_000;
      this.store.db.prepare('UPDATE server_preferences SET value=? WHERE key=?').run(JSON.stringify(settings), key);
    }
    this.store.db.prepare('INSERT INTO server_preferences(key,value) VALUES(?,?)').run(marker, '1');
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
    const settings = { ...parsed.data, auto_model_research: parsed.data.auto_model_research ?? this.config.auto_model_research };
    this.store.db.prepare('INSERT INTO server_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(settings));
    apply(this.config, settings);
    return this.view();
  }
  reset() {
    this.store.db.prepare('DELETE FROM server_preferences WHERE key=?').run(key);
    apply(this.config, this.defaults);
    return this.view();
  }
}

export const networkDomain = z.string().max(255).superRefine((domain, context) => {
  const message = domainError(domain);
  if (message) context.addIssue({ code: 'custom', message });
});
export const networkSourceId = z.enum(networkSources.map(source => source.id) as [string, ...string[]]);
const maxDomains = 100;
const accessFields = { sources: z.array(networkSourceId).max(20), domains: z.array(networkDomain).max(maxDomains) };
const savedAccess = z.object(accessFields).strict();
const savedNetwork = z.object({ global: savedAccess, projects: z.record(z.string(), savedAccess) }).strict();
const accessUpdate = z.object({ project: z.string().min(1).max(4096).nullable(), ...accessFields }).strict();

/** All scratch chats share one entry, like their project image. The spawner keys sandboxes the same way. */
export async function projectKey(path: string, config: Config): Promise<string> {
  try {
    const rel = relative(await realpath(config.scratch_root), path);
    if (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) return 'scratch';
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return path;
}

/** Which hosts sandboxes may download from. Nothing is allowed until the user says so. */
export class NetworkStore {
  constructor(private readonly store: Store, private readonly config: Config) {}
  private load(): z.infer<typeof savedNetwork> {
    const value = this.store.db.prepare('SELECT value FROM server_preferences WHERE key=?').get('network_access')?.value;
    const parsed = value === undefined ? undefined : savedNetwork.safeParse(JSON.parse(String(value)));
    if (parsed && !parsed.success) console.error(`Ignoring saved network access that no longer validates: ${parsed.error.message}`);
    return parsed?.success ? parsed.data : { global: { sources: [], domains: [] }, projects: {} };
  }
  private save(project: string | null, access: NetworkAccess): void {
    const next = this.load(), clean = { sources: [...new Set(access.sources)], domains: [...new Set(access.domains)] };
    // Approvals add up. One entry over the limit would make everything saved here unreadable.
    if (clean.domains.length > maxDomains) throw new HttpError(400, `At most ${maxDomains} domains can be allowed here. Remove some in Settings → Providers → Quotient first`);
    if (project === null) next.global = clean;
    else if (clean.sources.length || clean.domains.length) next.projects[project] = clean;
    else delete next.projects[project];
    this.store.db.prepare('INSERT INTO server_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('network_access', JSON.stringify(next));
  }
  add(project: string, access: NetworkAccess): void {
    const current = this.load().projects[project] ?? { sources: [], domains: [] };
    this.save(project, { sources: [...current.sources, ...access.sources], domains: [...current.domains, ...access.domains] });
  }
  /** Every domain pattern a project's sandboxes may reach. */
  domains(project: string): string[] {
    const { global, projects } = this.load();
    return [...new Set([...accessDomains(global), ...(projects[project] ? accessDomains(projects[project]) : [])])];
  }
  policy(): NetworkPolicy {
    const { global, projects } = this.load();
    return { global: accessDomains(global), projects: Object.fromEntries(Object.entries(projects).map(([project, access]) => [project, accessDomains(access)])) };
  }
  view(available: boolean) {
    const { global, projects } = this.load();
    return { available, sources: networkSources, global, projects: Object.entries(projects).sort(([a], [b]) => a.localeCompare(b)).map(([project, access]) => ({ project, ...access })) };
  }
  async update(raw: unknown): Promise<void> {
    const parsed = accessUpdate.safeParse(raw);
    if (!parsed.success) throw new HttpError(400, `Invalid network access: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
    let { project, sources, domains } = parsed.data;
    // A project already listed can be changed even when its folder no longer exists.
    if (project !== null && project !== 'scratch' && (sources.length || domains.length) && !Object.hasOwn(this.load().projects, project)) {
      let path: string;
      try { path = await workspace(project, [...this.config.workspace_roots, this.config.scratch_root]); }
      catch { throw new HttpError(400, 'Choose an existing project folder inside the workspace roots'); }
      project = await projectKey(path, this.config);
    }
    this.save(project, { sources, domains });
  }
}

function merge(base: unknown, override: unknown): unknown {
  if (!base || typeof base !== 'object' || Array.isArray(base) || !override || typeof override !== 'object' || Array.isArray(override)) return override ?? base;
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [name, value] of Object.entries(override as Record<string, unknown>)) result[name] = merge(result[name], value);
  return result;
}
