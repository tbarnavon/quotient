import { createHash } from 'node:crypto';
import { z } from 'zod';
import { boundOutput } from './providers.js';
import type { Event, ExecOutput } from './types.js';

const pageBytes = 64 * 1024, pageEntries = 64;
const logBytes = 256 * 1024, logEntries = 256;
const batchMs = 300;
const inputBytes = 16 * 1024;
const shortened = '\n[… shortened …]';
const clip = (value: string, limit: number) => value.length <= limit ? value
  : value.slice(0, limit - shortened.length).replace(/[\uD800-\uDBFF]$/, '') + shortened;
const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const callKey = (call: unknown) => typeof call !== 'string' ? undefined
  : call.length <= 256 ? 'id:' + call : 'hash:' + createHash('sha256').update(call).digest('hex');

export const activityCursor = z.number().int().nonnegative();
const seq = activityCursor.min(1);
const worker = { role: z.literal('worker'), seq };
const inputFits = (input: unknown, depth = 0): boolean => {
  if (input === null || typeof input === 'string' || typeof input === 'boolean' || Number.isFinite(input)) return true;
  if (depth >= 12 || !input || typeof input !== 'object') return false;
  return Object.values(input).every(value => inputFits(value, depth + 1));
};
const entry = z.discriminatedUnion('type', [
  z.strictObject({ ...worker, type: z.literal('text'), text: z.string().max(8000) }),
  z.strictObject({ ...worker, type: z.literal('tool'), name: z.string().min(1).max(200),
    input: z.unknown().refine(value => value === undefined || (inputFits(value) && sizeOf(value) <= inputBytes)).optional() }),
  z.strictObject({ ...worker, type: z.literal('tool_result'), call: seq.optional(), error: z.boolean(), detail: z.string().max(2000).optional(),
    exec: z.strictObject({ output: z.string().max(8000), exitCode: z.number().int().optional(), failed: z.boolean() }).optional() }),
]);
type Entry = z.infer<typeof entry>;
export const activityPage = z.strictObject({
  task: z.uuid(), last: activityCursor, progress: activityCursor, skipped: activityCursor, entries: z.array(entry).max(pageEntries),
}).refine(value => sizeOf(value) <= pageBytes);

/** A page covers a contiguous range after the request cursor, including any entries discarded before it. */
export function activityMatches(page: z.infer<typeof activityPage>, task: string, after: number): boolean {
  const start = after + page.skipped;
  return page.task === task && page.progress <= page.last && start + page.entries.length <= page.last
    && page.entries.every((entry, index) => entry.seq === start + index + 1
      && (entry.type !== 'tool_result' || entry.call === undefined || entry.call < entry.seq));
}

function boundInput(input: unknown): unknown {
  if (input === undefined) return undefined;
  const json = JSON.stringify(input);
  if (json === undefined) return undefined;
  if (Buffer.byteLength(json) <= inputBytes && inputFits(input)) return input;
  // Even an input made entirely of escaped control characters fits as a preview.
  const limit = Math.floor(inputBytes / 6) - shortened.length;
  return json.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') + shortened;
}

/** The running computer keeps only a short tail until the starting computer acknowledges it. */
export class RemoteActivity {
  private last = 0;
  private progressAt = 0;
  private bytes = 0;
  private entries: { entry: Entry; bytes: number }[] = [];
  private calls: { seq: number; scope: string; call: string | undefined }[] = [];
  private timer: NodeJS.Timeout | undefined;
  private readyAt = 0;
  private closed = false;

  constructor(private readonly task: string, private readonly changed: () => void) {}

  record(event: Event): void {
    if (this.closed || event.role !== 'worker') return;
    const seq = this.last + 1, common = { role: 'worker' as const, seq };
    const scope = typeof event.conversationId === 'string' ? event.conversationId.slice(0, 100) : '';
    let entry: Entry;
    switch (event.type) {
      case 'text':
        if (typeof event.text !== 'string' || !event.text) return;
        entry = { ...common, type: 'text', text: clip(event.text, 8000) };
        break;
      case 'tool':
        this.calls.push({ seq, scope, call: callKey(event.call) });
        if (this.calls.length > logEntries) this.calls.shift();
        entry = { ...common, type: 'tool', name: clip(String(event.name), 200) || 'Tool', input: boundInput(event.input) };
        break;
      case 'tool_result': {
        const key = callKey(event.call), index = this.calls.findIndex(call => call.scope === scope && call.call === key);
        const call = index < 0 ? undefined : this.calls.splice(index, 1)[0]!.seq;
        const exec = event.exec as ExecOutput | undefined;
        entry = { ...common, type: 'tool_result', call, error: event.error === true,
          ...(typeof event.detail === 'string' ? { detail: clip(event.detail, 2000) } : {}),
          ...(exec ? { exec: { output: exec.output.length > 8000 ? boundOutput(exec.output) : exec.output, failed: exec.failed,
            ...(Number.isSafeInteger(exec.exitCode) ? { exitCode: exec.exitCode } : {}) } } : {}) };
        break;
      }
      default: return;
    }
    const bytes = sizeOf(entry) + 1;
    this.last = seq;
    this.entries.push({ entry, bytes });
    this.bytes += bytes;
    while (this.entries.length > logEntries || this.bytes > logBytes) this.dropFirst();
    this.timer ??= setTimeout(() => { this.timer = undefined; this.changed(); }, batchMs).unref();
  }

  private dropFirst(): void { this.bytes -= this.entries.shift()!.bytes; }

  progress(): void { this.progressAt = this.last; }

  acknowledge(after: number): void {
    if (after > this.last) throw new Error('Invalid activity cursor');
    while (this.entries.length && this.entries[0]!.entry.seq <= after) this.dropFirst();
  }

  /** Delay between live pages, even if frequent progress or usage reports wake the status poll. */
  wait(after: number, running: boolean): number | undefined {
    if (after < this.last) return running ? Math.max(0, this.readyAt - Date.now()) : 0;
    return undefined;
  }

  page(after: number, running: boolean): z.infer<typeof activityPage> {
    const page = { task: this.task, last: this.last, progress: this.progressAt, skipped: 0, entries: [] as Entry[] };
    if (this.wait(after, running) !== 0) return page;
    page.skipped = (this.entries[0]?.entry.seq ?? this.last + 1) - after - 1;
    let bytes = sizeOf(page);
    for (const item of this.entries) {
      if (page.entries.length >= pageEntries || bytes + item.bytes > pageBytes) break;
      page.entries.push(item.entry);
      bytes += item.bytes;
    }
    this.readyAt = Date.now() + batchMs;
    return page;
  }

  finishRound(): void { this.calls = []; clearTimeout(this.timer); this.timer = undefined; }
  discard(): void { this.finishRound(); this.entries = []; this.bytes = 0; }
  close(): void { this.closed = true; this.discard(); }
}
