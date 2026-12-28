/**
 * A resumed Claude session keeps the system prompt it started with until it is compacted, which keeps the prompt
 * cache. Changed instructions reach the model as a note with the next message instead.
 */
export type HeldInstructions = {
  /** The text of the session's system prompt. */
  held: string;
  /** The newest version the model was given, in the system prompt or in notes. */
  told: string;
  /**
   * The CLI may have recorded an older prompt than `held`, so until a compaction the snapshot stays off and `held` is
   * passed again. That rebuilds the same prompt, so the cache stays.
   */
  fresh: boolean;
};

/** A larger change is not worth a note: the prompt is rebuilt instead. */
const noteShare = 0.3;
const removedLength = 160;

// Lines, sentences and catalog entries, so that one changed number does not repeat a whole paragraph.
const parts = (text: string): string[] => text.split(/\n+|(?<=[.!?;]) (?=[A-Z“"])|(?<=\},)(?=\{"id":)/).map(part => part.trim()).filter(Boolean);
/** The parts of `from` that `other` does not have, counted. */
function missing(from: string[], other: string[]): string[] {
  const left = new Map<string, number>();
  for (const part of other) left.set(part, (left.get(part) ?? 0) + 1);
  return from.filter(part => {
    const count = left.get(part) ?? 0;
    if (count) left.set(part, count - 1);
    return !count;
  });
}
const size = (list: string[]): number => list.reduce((sum, part) => sum + part.length, 0);

/** What to tell a model that holds `told` about `current`; undefined when the change is too large for a note. */
export function instructionNote(told: string, current: string): string | undefined {
  const before = parts(told), after = parts(current);
  const added = missing(after, before), removed = missing(before, after);
  if (Math.max(size(added), size(removed)) > current.length * noteShare) return undefined;
  if (!added.length && !removed.length) return '';
  const list = (items: string[]) => items.map(item => `- ${item}`).join('\n');
  return `\n\n[Quotient: your instructions changed. These parts replace the earlier version; everything else still applies.${added.length ? `\nNew or changed:\n${list(added)}` : ''}${removed.length ? `\nRemoved, no longer valid:\n${list(removed.map(part => part.length > removedLength ? `${part.slice(0, removedLength)}…` : part))}` : ''}]`;
}

/** What one call passes as the system prompt, what it adds to its message, and what the session holds afterwards. */
export function planInstructions(saved: HeldInstructions | undefined, resumed: boolean, current: string): { system: string; fresh: boolean; note: string; next: HeldInstructions } {
  const rebuild = (fresh: boolean) => ({ system: current, fresh, note: '', next: { held: current, told: current, fresh } });
  if (!resumed) return rebuild(false);
  const note = saved ? saved.told === current ? '' : instructionNote(saved.told, current) : undefined;
  // An unknown baseline or a large change.
  if (!saved || note === undefined) return rebuild(true);
  return { system: saved.fresh ? saved.held : current, fresh: saved.fresh, note, next: { ...saved, told: current } };
}

/** After a compaction the session's prompt is the one the compacting run passed. */
export const compactedInstructions = (system: string): HeldInstructions => ({ held: system, told: system, fresh: false });

/** After this many messages Codex and Kimi get the full text again, whatever is known about their session. */
export const maxHeldMessages = 10;
/** For Kimi, which reports neither its compactions nor its context, so a lost text would go unnoticed. */
export const blindHeldMessages = 3;
const droppedShare = 0.6;
const usualLimit = 200_000;

/**
 * What a Codex or Kimi session was given. These CLIs hold the instructions as an ordinary early message, which their
 * own compaction may drop without saying so. Whenever that may have happened there is no record, and the next message
 * brings the full text.
 */
export type SentInstructions = HeldInstructions & {
  /** Messages since the full text, the one that brought it included. */
  messages: number;
  /** Roughly the tokens of one request in the last call, and the thread's running total after it, where the CLI says. */
  context?: number | undefined; total?: number | undefined;
};

/** The note for a session that still holds its instructions; undefined when the full text has to go again. */
export function heldNote(saved: SentInstructions | undefined, current: string, limit = maxHeldMessages): string | undefined {
  if (!saved || saved.messages >= limit) return undefined;
  return saved.told === current ? '' : instructionNote(saved.told, current);
}

/** What the session holds after a call that ended well; undefined when it may have lost the instructions on the way. */
export function afterSending(saved: SentInstructions | undefined, current: string, call: { held: boolean; resumed: boolean; compacted: boolean; total?: number | undefined; requests: number; compactAt?: number }): SentInstructions | undefined {
  if (call.compacted) return undefined;
  const before = call.resumed ? saved?.total : 0, spent = call.total === undefined || before === undefined ? -1 : call.total - before;
  const context = spent < 0 ? undefined : Math.floor(spent / call.requests);
  // The average request says little about the last one: from half the limit on, a compaction may have come in between.
  if (context !== undefined && context > (call.compactAt || usualLimit) / 2) return undefined;
  if (saved?.context !== undefined && (context === undefined || context < saved.context * droppedShare)) return undefined;
  return { held: call.held && saved ? saved.held : current, told: current, fresh: false, messages: call.held && saved ? saved.messages + 1 : 1, context, total: call.total };
}
