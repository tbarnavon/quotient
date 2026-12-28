import { unifiedDiff } from './line-diff.js';

/** What a file read returned, as the hook reports it. `text` is left out when it is too large to keep. */
export type ReadResult = { start: number; lines: number; total: number; hash: string; text?: string | undefined };
type Seen = { hash: string; total: number; at: number; text?: string | undefined; shortened: boolean };
type Session = { reads: Map<string, Seen>; chars: number; context: number };

const minLines = 40, maxChanged = 0.3;
/** Longest text the hook sends, which is also the longest kept. */
export const readTextChars = 128 * 1024;
const sessionChars = 512 * 1024, sessionReads = 500, maxSessions = 50;
/** Claude silently clears old tool results after an hour without a request, so an older read may be gone from its context. */
const trustMs = 55 * 60_000;
/** A context that shrinks by more than this lost tool results. Dropped thinking makes smaller dips. */
const clearedTokens = 5000;

/**
 * What each model session was shown of the files it read, so that reading one again costs less. Kept in memory only:
 * losing it costs the saving, while a wrong "unchanged" would leave the model without the text. Everything of a
 * session is therefore forgotten whenever its context may have lost something.
 */
export class ReadMemory {
  private readonly sessions = new Map<string, Session>();
  private key(role: string, session: string): string { return `${role}:${session}`; }
  private session(role: string, id: string): Session {
    const key = this.key(role, id), session = this.sessions.get(key) ?? { reads: new Map(), chars: 0, context: 0 };
    this.sessions.delete(key); this.sessions.set(key, session);
    if (this.sessions.size > maxSessions) this.sessions.delete(this.sessions.keys().next().value!);
    return session;
  }
  forget(role: string, session: string): void { this.sessions.delete(this.key(role, session)); }
  /** The size of a request. No hook tells when Claude clears old tool results, but the next request is smaller. */
  request(role: string, id: string, tokens: number): void {
    if (!tokens) return;
    if (tokens < (this.sessions.get(this.key(role, id))?.context ?? 0) - clearedTokens) this.forget(role, id);
    this.session(role, id).context = tokens;
  }
  /** Notes a read and returns the shorter text the model gets instead, if any. Without a result, only the older one is dropped. */
  see(role: string, id: string, path: string, range: string, read?: ReadResult, now = Date.now()): string | undefined {
    const session = this.session(role, id), key = JSON.stringify([path, range]), before = session.reads.get(key);
    if (before) { session.reads.delete(key); session.chars -= before.text?.length ?? 0; }
    if (!read) return undefined;
    const reply = before && now - before.at < trustMs && read.lines >= minLines ? this.shorter(path, before, read) : undefined;
    const text = read.text !== undefined && read.text.length <= readTextChars ? read.text : undefined;
    // A shortened answer leans on the older read, so it does not make that one younger.
    session.reads.set(key, { hash: read.hash, total: read.total, at: reply ? before!.at : now, text, shortened: Boolean(reply) });
    session.chars += text?.length ?? 0;
    for (const seen of session.reads.values()) {
      if (session.chars <= sessionChars) break;
      session.chars -= seen.text?.length ?? 0; seen.text = undefined;
    }
    if (session.reads.size > sessionReads) {
      const [oldest, seen] = session.reads.entries().next().value!;
      session.reads.delete(oldest); session.chars -= seen.text?.length ?? 0;
    }
    return reply;
  }
  private shorter(path: string, before: Seen, read: ReadResult): string | undefined {
    if (before.hash === read.hash) {
      // Asking again right after a shortened answer means the text itself is needed.
      if (before.shortened || before.total !== read.total) return undefined;
      return this.saves(`[Quotient: ${path} is unchanged since your earlier read of the same lines in this conversation, so the text is not repeated. If you no longer have it, read the same lines once more to get them in full.]`, read);
    }
    if (before.text === undefined || read.text === undefined) return undefined;
    const diff = unifiedDiff(before.text, read.text, read.start, maxChanged);
    return diff && this.saves(`[Quotient: ${path} changed since your earlier read of the same lines in this conversation. This is a unified diff from that read to the file as it is now, not the file itself; everything else in these lines is unchanged. The @@ lines give the file's line numbers; ignore the numbers at the left. For the full text, read the same lines once more.]\n--- ${path} (earlier read)\n+++ ${path} (now)\n${diff}`, read);
  }
  /** Claude numbers every line, so more lines cost more too. */
  private saves(reply: string, read: ReadResult): string | undefined {
    return read.text !== undefined && (reply.length >= read.text.length || reply.split('\n').length > read.lines) ? undefined : reply;
  }
}
