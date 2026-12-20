import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { HttpError } from './http.js';

const officialHosts = {
  'guides/anthropic.md': ['platform.claude.com', 'docs.anthropic.com'],
  'guides/openai.md': ['developers.openai.com', 'platform.openai.com'],
  'guides/google.md': ['ai.google.dev'],
  'guides/qoder.md': ['docs.qoder.com'],
  'guides/kimi.md': ['www.kimi.com', 'kimi.com', 'moonshotai.github.io'],
};
export const knowledgeSourceSchema = z.object({ file: z.enum(Object.keys(officialHosts) as [keyof typeof officialHosts, ...(keyof typeof officialHosts)[]]), url: z.url() }).strict().refine(source => {
  const url = new URL(source.url);
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash && !url.search && officialHosts[source.file].includes(url.hostname);
}, 'Knowledge sources must use an approved official HTTPS origin');
const week = 7 * 24 * 60 * 60 * 1000;
const marker = '\n\n## Reviewed official documentation\n\n';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type Proposal = { id: string; file: keyof typeof officialHosts; url: string; before_sha256: string; sha256: string; content: string; diff: string; created_at: number; status: string };

export class KnowledgeUpdates {
  private active?: Promise<{ proposals: string[]; errors: { file: string; error: string }[] }>;
  private timer?: NodeJS.Timeout;
  private controller = new AbortController();
  constructor(private readonly config: Pick<Config, 'knowledge_dir' | 'knowledge_sources'>, private readonly store: Store, private readonly fetchSource: typeof fetch = fetch) {}
  private read(file: string): { text: string; path: string; mode: number } {
    const root = this.config.knowledge_dir, path = join(root, file);
    if (realpathSync(root) !== root || realpathSync(dirname(path)) !== dirname(path) || realpathSync(path) !== path) throw new HttpError(403, 'Knowledge paths must not contain symlinks');
    const parent = statSync(dirname(path));
    if (parent.uid !== process.getuid?.() || (parent.mode & 0o022)) throw new HttpError(403, 'Knowledge directory must be owned and not writable by others');
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) || stat.size > 32768) throw new HttpError(403, 'Unsafe knowledge file');
      const text = readFileSync(fd, 'utf8');
      if (Buffer.byteLength(text) > 32768) throw new HttpError(413, 'Knowledge file exceeds its limit');
      return { text, path, mode: stat.mode & 0o777 };
    } finally { closeSync(fd); }
  }
  list(): Omit<Proposal, 'content' | 'diff'>[] { return this.store.db.prepare('SELECT id,file,url,before_sha256,sha256,created_at,status FROM knowledge_proposals ORDER BY created_at DESC,rowid DESC LIMIT 100').all() as Omit<Proposal, 'content' | 'diff'>[]; }
  proposal(id: string): Proposal {
    const proposal = this.store.db.prepare('SELECT * FROM knowledge_proposals WHERE id=?').get(id) as Proposal | undefined;
    if (!proposal) throw new HttpError(404, 'Unknown knowledge proposal');
    return proposal;
  }
  refresh(force = true): Promise<{ proposals: string[]; errors: { file: string; error: string }[] }> {
    if (this.active) throw new HttpError(409, 'Knowledge update already running');
    const last = this.store.db.prepare("SELECT value FROM knowledge_updates WHERE key='last_attempt'").get()?.value as number | undefined;
    if (!force && last !== undefined && Date.now() - last < week) return Promise.resolve({ proposals: [], errors: [] });
    this.active = this.collect().finally(() => { this.active = undefined; });
    return this.active;
  }
  private async collect(): Promise<{ proposals: string[]; errors: { file: string; error: string }[] }> {
    this.store.db.prepare("INSERT INTO knowledge_updates VALUES('last_attempt',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(Date.now());
    const proposals: string[] = [], errors: { file: string; error: string }[] = [];
    for (const input of this.config.knowledge_sources) {
      if (this.controller.signal.aborted) break;
      try {
        const source = knowledgeSourceSchema.parse(input), original = this.read(source.file);
        const response = await this.fetchSource(source.url, { redirect: 'error', headers: { Accept: 'text/markdown, text/plain, text/html' }, signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(30000)]) });
        if (!response.ok || !response.body) throw new Error(`Official source returned HTTP ${response.status}`);
        let bytes = 0, raw = '';
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          bytes += Buffer.byteLength(chunk);
          if (bytes > 1024 * 1024) throw new Error('Official source exceeds 1 MiB');
          raw += chunk;
        }
        const html = response.headers.get('content-type')?.includes('text/html');
        const text = (html ? raw.replace(/<(script|style|nav|header|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '').replace(/<[^>]*>/g, '\n').replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, entity => ({ '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" })[entity]!) : raw).replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
        if (!text) throw new Error('Official source contains no readable text');
        const excerpt = Buffer.from(text).subarray(0, 24000).toString('utf8').replace(/\uFFFD$/, '');
        const content = `${original.text.split(marker)[0].trimEnd()}${marker}Source: ${source.url}\n\n${excerpt}${Buffer.byteLength(text) > 24000 ? '\n\n[Bounded source excerpt]' : ''}\n`;
        if (Buffer.byteLength(content) > 32768) throw new Error('Proposed instructions exceed 32 KiB');
        const sha256 = hash(content), before = hash(original.text);
        if (sha256 === before || this.store.db.prepare("SELECT id FROM knowledge_proposals WHERE file=? AND before_sha256=? AND sha256=? AND status='pending'").get(source.file, before, sha256)) continue;
        const id = randomUUID();
        const oldLines = original.text ? original.text.replace(/\n$/, '').split('\n') : [], newLines = content.slice(0, -1).split('\n');
        const removed = oldLines.map(line => '-' + line).join('\n') + (oldLines.length ? '\n' : '') + (original.text && !original.text.endsWith('\n') ? '\\ No newline at end of file\n' : '');
        const diff = `--- a/${source.file}\n+++ b/${source.file}\n@@ -${oldLines.length ? 1 : 0},${oldLines.length} +1,${newLines.length} @@\n${removed}${newLines.map(line => '+' + line).join('\n')}\n`;
        this.store.db.prepare("INSERT INTO knowledge_proposals VALUES(?,?,?,?,?,?,?,?,'pending')").run(id, source.file, source.url, before, sha256, content, diff, Date.now());
        proposals.push(id);
      } catch (error) { errors.push({ file: input.file, error: (error as Error).message }); }
    }
    return { proposals, errors };
  }
  apply(id: string, sha256: string): { applied: true } {
    const proposal = this.proposal(id);
    if (proposal.status !== 'pending' || proposal.sha256 !== sha256 || hash(proposal.content) !== sha256) throw new HttpError(409, 'Approval does not match a pending proposal');
    if (!this.config.knowledge_sources.some(source => source.file === proposal.file && source.url === proposal.url)) throw new HttpError(409, 'Knowledge source is no longer approved');
    knowledgeSourceSchema.parse({ file: proposal.file, url: proposal.url });
    const original = this.read(proposal.file);
    if (hash(original.text) !== proposal.before_sha256) throw new HttpError(409, 'Knowledge changed since this proposal');
    const temporary = join(dirname(original.path), `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, proposal.content, { flag: 'wx', mode: original.mode });
      renameSync(temporary, original.path);
    } finally { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
    this.store.db.prepare("UPDATE knowledge_proposals SET status='applied' WHERE id=?").run(id);
    return { applied: true };
  }
  start(): void {
    if (!this.config.knowledge_sources.length || this.timer || this.controller.signal.aborted) return;
    const last = this.store.db.prepare("SELECT value FROM knowledge_updates WHERE key='last_attempt'").get()?.value as number | undefined;
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      try { const result = await this.refresh(false); if (result.errors.length) console.error('Knowledge update failed', result.errors); }
      catch (error) { console.error('Knowledge update failed', (error as Error).message); }
      if (!this.controller.signal.aborted) this.start();
    }, Math.max(0, (last ?? 0) + week - Date.now()));
    this.timer.unref();
  }
  async close(): Promise<void> { if (this.timer) clearTimeout(this.timer); this.controller.abort(); await this.active; }
}

const guides: Record<string, string> = { claude: 'anthropic', codex: 'openai', gemini: 'google', qoder: 'qoder', kimi: 'kimi' };
export function knowledgeInstructions(dir: string, provider: string, role: 'orchestrator' | 'worker'): string {
  const files = ['models.md', 'orchestrator/rewrite.md', 'orchestrator/delegate.md', ...(role === 'orchestrator' ? ['orchestrator/routing.md'] : []), ...(guides[provider] ? [`guides/${guides[provider]}.md`] : [])];
  let bytes = 0;
  return files.map(file => {
    const fd = openSync(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      bytes += stat.size;
      if (!stat.isFile() || stat.size > 32768 || bytes > 65536) throw new Error('Runtime knowledge exceeds its bounded instruction size');
      return readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  }).join('\n\n');
}
