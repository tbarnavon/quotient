import { lstat } from 'node:fs/promises';
import { relative, join } from 'node:path';
import { z } from 'zod';
import type { Config, Model } from '../config.js';
import { ModelCheatSheet, modelKeyOf, modelKeyString } from '../cheat-sheet.js';
import { HttpError } from '../http.js';
import { Readable } from 'node:stream';
import { sessionIdentity } from '../sessions.js';
import { pathInside, saveAttachedFile, saveNewFile } from '../attached-files.js';
import { imageInstructions, imageName, readWorkspaceImage } from '../images.js';
import { futureReset } from '../provider-limits.js';
import { Store } from '../store.js';
import { budgetUsage, emptyUsage, imageLimits, type PromptImage, type Provider } from '../types.js';
import { stopReason, unquoted } from '../call-reason.js';
import { workspaceOf, type Context, type Host } from './types.js';
import { TurnLog } from './turn-log.js';
import { Approvals, Budgets } from './approvals.js';
import { QuotaRouting } from './quota-room.js';
import { Workers } from './workers.js';
import { toolSchemas } from './tool-schemas.js';

export class ImageGeneration {
  constructor(private readonly config: Config, private readonly store: Store, private readonly providers: Record<string, Provider>,
    private readonly cheatSheet: ModelCheatSheet, private readonly quota: QuotaRouting, private readonly approvals: Approvals, private readonly budgets: Budgets,
    private readonly workers: Workers, private readonly log: TurnLog, private readonly host: Host) {}
  /** Models whose CLI can make images. Which one runs matters little: the picture comes from the provider's image model. */
  models(): Model[] {
    const blocked = this.cheatSheet.blocked();
    return this.config.models.filter(model => this.providers[model.provider]?.capabilities.generatesImages && !blocked.has(modelKeyString(modelKeyOf(model))))
      .sort((a, b) => a.relative_cost - b.relative_cost);
  }
  async generate(ctx: Context, args: z.output<typeof toolSchemas.generate_image>) {
    const t = ctx.turn, root = workspaceOf(t, ctx.worker), gid = this.config.spawner.gid;
    const model = this.models().find(candidate => !this.quota.blocking(candidate).length);
    if (!model) throw new HttpError(409, 'The subscription that makes images is at its limit. Tell the user, or try again after it resets');
    const target = args.path === undefined ? undefined : pathInside(root, args.path);
    // Found out now rather than after the image has been paid for.
    if (target && await lstat(join(root, target)).then(() => true, () => false)) throw new HttpError(409, `${target} already exists. Choose another path`);
    const images = [...(args.use_attached_images ? t.attached.images : [])];
    if (args.use_attached_images && !images.length) throw new HttpError(400, 'The user attached no image to this message');
    for (const path of args.reference_paths ?? []) images.push(await readWorkspaceImage(root, path));
    if (images.length > imageLimits.count || images.reduce((sum, image) => sum + image.data.length, 0) > imageLimits.total) throw new HttpError(413, 'Too many or too large reference images');
    const waited = await this.approvals.toolPermission(ctx, 'generate_image', { prompt: args.prompt, ...(target ? { path: target } : {}), ...(args.reference_paths?.length ? { reference_paths: args.reference_paths } : {}), ...(args.use_attached_images ? { use_attached_images: true } : {}) }, true);
    if (ctx.worker) this.workers.progress(t, ctx.worker, 'generate_image');
    const data = await this.run(ctx, model, args.prompt, images, waited);
    const name = imageName(target ?? 'image', data);
    let path = name, note: string | undefined;
    this.log.markEffect(ctx, 'generate_image');
    let saved = false;
    try {
      const keep = async () => relative(root, await saveAttachedFile(root, name.split('/').at(-1)!, Readable.from([data]), gid));
      if (!target) path = await keep();
      else try { await saveNewFile(root, name, data, gid); }
      catch (error) { note = `Not saved as ${name}: ${error instanceof HttpError ? error.message : 'the file could not be written there'}`; path = await keep(); }
      saved = true;
    } finally { this.log.markEffect(ctx, undefined, !saved); }
    if (ctx.worker) this.workers.progress(t, ctx.worker, 'generate_image');
    // A project chat resolves paths from its project folder; a chat without one has no such folder in the client.
    const shown = t.chat.workspace_kind === 'project' && root === t.chat.workspace ? path : join(root, path);
    return { path, bytes: data.length, ...(note ? { note } : {}), markdown: `![image](${shown.split('/').map(encodeURIComponent).join('/').replace(/[()]/g, c => c === '(' ? '%28' : '%29')})` };
  }
  /** One call of its own, with no tools. Its usage counts towards the turn. */
  async run(ctx: Context, model: Model, prompt: string, images: PromptImage[], waited = 0): Promise<Buffer> {
    const t = ctx.turn, subscription = model.account ? `${model.provider}/${model.account}` : model.provider;
    // An image can take minutes. Only Claude's tool client waits longer than 5 of them, see workerWaitMs.
    const timeout = AbortSignal.timeout(ctx.provider === 'claude' ? this.host.imageMs : Math.min(this.host.imageMs, Math.max(30_000, 285_000 - waited))), signal = AbortSignal.any([ctx.signal, timeout]);
    const id = this.store.conversation(t.id, model.provider, model.model, 'worker', model.account, 'general', model.id);
    const started = Date.now();
    let usage = emptyUsage(), hasUsage = false, session: string | undefined, status = 'error', text = '', failure: string | undefined, data: Buffer | undefined, reason: string | undefined;
    try {
      for await (const event of this.providers[model.provider].run({ model: model.model, prompt, ...(images.length ? { images } : {}), instructions: imageInstructions, cwd: workspaceOf(t, ctx.worker),
        provider: model.provider, account: model.account, identity: sessionIdentity(`${ctx.worker?.snapshot.id ?? t.chat.id}/images`, model.provider, model.account),
        generateImage: true, mcpUrl: this.host.toolUrl, mcpToken: '', role: 'worker', signal })) {
        if (event.type === 'session') session = event.id;
        if (event.type === 'text') text += event.text;
        if (event.type === 'image') data = event.data;
        if (event.type === 'usage') {
          hasUsage = true;
          for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) { usage[key] += event.usage[key]; t.measuredUsage[key] += event.usage[key]; }
          this.budgets.account(t, budgetUsage(event.usage));
          if (ctx.worker) this.workers.usage(t, ctx.worker, budgetUsage(event.usage));
        }
        if (event.type === 'error') {
          failure = event.message;
          if (event.rateLimited) {
            status = 'quota_hit';
            this.store.quota({ subscription, window: 'unknown', percent: null, resetsAt: futureReset(event.resetAt) ?? null, limited: true, source: 'cli_error' });
          }
        }
      }
      ctx.signal.throwIfAborted();
      // Codex also reports a dropped connection it recovers from as an error.
      if (!data) throw new HttpError(502, failure ? `No image was made: ${failure.slice(0, 500)}` : `No image was made. ${text.trim() ? `The model said: ${text.trim().slice(0, 500)}` : 'The model gave no reason'}`);
      status = 'ok';
      return data;
    } catch (error) {
      if (ctx.signal.aborted) { status = 'cancelled'; reason = stopReason(ctx.signal, ctx.worker?.snapshot.status); throw error; }
      // The error thrown for a missing image can quote the model, so only the provider’s own message is kept.
      reason = timeout.aborted ? 'The image took too long and was stopped' : failure !== undefined ? unquoted(failure, prompt, text)
        : error instanceof HttpError ? 'No image was made' : unquoted(error instanceof Error ? error.message : String(error), prompt, text);
      throw timeout.aborted ? new HttpError(504, 'The image took too long and was stopped') : error;
    } finally { this.store.finishConversation(id, status, session, usage, Date.now() - started, hasUsage, undefined, reason); }
  }
}
