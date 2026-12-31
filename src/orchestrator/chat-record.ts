import { Store } from '../store.js';

type Recorded = { type?: string; role?: string; text?: string; name?: string; input?: unknown; exec?: { output?: string }; detail?: string; summary?: unknown; model?: string; status?: string; changedFiles?: unknown; conversationId?: string; compacted?: boolean; carried?: boolean; accepted?: boolean; session?: string; tasks?: { title?: string; content?: string; status?: string }[] };
/** Below this, rereading the conversation costs less than what a summary loses. */
export const compactAboveTokens = 50_000;
export const recordLimit = 160_000;

/** The chat's events up to the last summary, which stands for everything before it. */
function events(store: Store, chatId: string): { promptId: string; event: Recorded }[] {
  const all = store.chatEvents(chatId) as { promptId: string; event: Recorded }[];
  const last = all.findLastIndex(item => summarises(item.event));
  return last < 0 ? all : all.slice(last);
}

/** A summary written from the record. A carried one only repeats an earlier summary. */
const summarises = (event: Recorded): boolean => event.type === 'handoff_summary' && !event.carried;

function line(event: Recorded): string | undefined {
  const cut = (value: unknown, limit: number) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '').slice(0, limit);
  if (summarises(event)) return `Earlier summary: ${event.text}`;
  if (event.type === 'text' && event.role === 'orchestrator') return event.text;
  if (event.type === 'tool' && event.role === 'orchestrator') return `\n[tool ${event.name}: ${cut(event.input, 500)}]\n`;
  if (event.type === 'tool_result' && event.role === 'orchestrator') return `\n[result: ${cut(event.exec?.output ?? event.detail ?? 'done', 500)}]\n`;
  if (event.type === 'worker_done') return `\n[worker ${event.model} ${event.status}: ${cut(event.summary, 2000)}]\n`;
  return undefined;
}

/** What the user typed: T3 puts an excerpt of earlier sessions before it, which would push it out of a cut. */
export function ownWords(text: string): string {
  const marker = '\n\nUser message:\n', from = text.indexOf('Context handoff ('), at = text.lastIndexOf(marker);
  return from >= 0 && at > from ? text.slice(at + marker.length) : text;
}

/** Everything said and done in these chats, oldest first, as plain text that keeps its start and its newest part. */
export function transcript(store: Store, chatIds: readonly string[], currentPrompt: string): string {
  let text = '';
  for (const chatId of chatIds) {
    const texts = new Map(store.transcript(chatId).map(prompt => [prompt.id, prompt.original_text]));
    let seen: string | undefined;
    for (const { promptId, event } of events(store, chatId)) {
      // The request being started now follows the summary in full.
      if (promptId === currentPrompt && event.type === 'start') break;
      if (promptId !== seen) { seen = promptId; text += `\n\nUser: ${ownWords(texts.get(promptId) ?? '').slice(0, 8000)}\nAssistant: `; }
      text += line(event) ?? '';
    }
  }
  return text.length <= recordLimit ? text : `${text.slice(0, 20_000)}\n[… earlier work left out …]\n${text.slice(-(recordLimit - 20_000))}`;
}

/** Roughly the tokens of all that was recorded since the last summary, tool results in full. */
function recordedTokens(store: Store, chatId: string, currentPrompt: string): number {
  const texts = new Map(store.transcript(chatId).map(prompt => [prompt.id, prompt.original_text]));
  let length = 0, seen: string | undefined;
  for (const { promptId, event } of events(store, chatId)) {
    if (promptId === currentPrompt && event.type === 'start') break;
    if (promptId !== seen) { seen = promptId; length += texts.get(promptId)?.length ?? 0; }
    if (summarises(event) || (event.type === 'text' && event.role === 'orchestrator')) length += event.text?.length ?? 0;
    if (event.type === 'tool' && event.role === 'orchestrator') length += JSON.stringify(event.input)?.length ?? 0;
    if (event.type === 'tool_result' && event.role === 'orchestrator') length += (event.exec?.output ?? event.detail ?? '').length;
    if (event.type === 'worker_done') length += typeof event.summary === 'string' ? event.summary.length : 0;
  }
  return Math.ceil(length / 4);
}

/**
 * How many tokens the conversation holds: what the provider reported for its session, else an estimate from what
 * the chat recorded since its last summary.
 */
export function contextTokens(store: Store, chatId: string, sessionId: string | undefined, currentPrompt: string): number {
  const cached = store.cacheState(chatId);
  const exact = cached && cached.session === sessionId ? cached.context : 0;
  // Claude reports each request. Other CLIs give a lower bound at best.
  if (exact && store.lastCoordinator(chatId, sessionId!)?.provider === 'claude') return exact;
  return Math.max(exact, recordedTokens(store, chatId, currentPrompt));
}

/** Facts a summary must not lose, taken from the record itself: the open tasks and the changed files. */
export function workState(store: Store, chatIds: readonly string[]): string {
  const open = (chatIds.map(id => store.latestTasks(id)).findLast(tasks => tasks) ?? []).filter(task => task.status !== 'completed');
  const files = new Set<string>();
  for (const { event } of chatIds.flatMap(id => store.chatEvents(id)) as { event: Recorded }[]) {
    if (event.type === 'tool' && /^(?:Write|Edit|NotebookEdit)$/.test(event.name ?? '')) {
      const input = event.input as { file_path?: unknown; notebook_path?: unknown } | undefined;
      const path = input?.file_path ?? input?.notebook_path;
      if (typeof path === 'string') files.add(path);
    }
    if (event.type === 'worker_done' && Array.isArray(event.changedFiles)) for (const path of event.changedFiles) files.add(String(path));
  }
  return [
    ...(open.length ? [`Open tasks recorded by Quotient: ${JSON.stringify(open)}`] : []),
    ...(files.size ? [`Files changed in this chat: ${[...files].slice(-60).join(', ')}`] : []),
  ].join('\n');
}

/**
 * Whether a summary or compaction has stood in for part of these chats, which recent history alone would lose, and
 * the newest text of one. Compactions saved before their text was kept have none.
 */
export function earlierSummary(store: Store, chatIds: readonly string[]): { text?: string } | undefined {
  const found = chatIds.flatMap(id => store.chatEvents(id) as { event: Recorded }[])
    .filter(({ event }) => summarises(event) || (event.type === 'idle_compaction' && event.accepted));
  if (!found.length) return undefined;
  const text = found.map(({ event }) => event.type === 'handoff_summary' ? event.text : event.summary).findLast(value => typeof value === 'string');
  return typeof text === 'string' ? { text } : {};
}

/** The summary still waiting for a session to take it: none has started since it was written. */
export function pendingSummary(store: Store, chatId: string): string | undefined {
  const all = store.chatEvents(chatId) as { event: Recorded }[];
  const last = all.findLastIndex(item => item.event.type === 'handoff_summary');
  if (last < 0 || all.slice(last + 1).some(item => item.event.type === 'session' && item.event.role === 'orchestrator')) return undefined;
  return all[last]!.event.text;
}

/** Some model of this chat has answered since: it has the request that call was given. */
const answered = (events: { event: Recorded }[]): boolean =>
  events.some(({ event }) => event.role === 'orchestrator' && event.conversationId !== undefined && (event.type === 'text' || event.type === 'tool'));

/**
 * The summary of a /compact that the next message's new session starts from. It waits until a model has answered:
 * unlike after a move, a session that failed before that does not use it up.
 */
export function pendingCompaction(store: Store, chatId: string): string | undefined {
  const all = store.chatEvents(chatId) as { event: Recorded }[];
  const last = all.findLastIndex(item => item.event.type === 'handoff_summary');
  return last < 0 || !all[last]!.event.compacted || answered(all.slice(last + 1)) ? undefined : all[last]!.event.text;
}

/** Goes with the next message to a session that was asked for a summary and stays in use. */
export function askedNote(store: Store, chatId: string, session: string): string {
  const all = store.chatEvents(chatId) as { event: Recorded }[];
  const last = all.findLastIndex(item => item.event.type === 'compaction_asked' && item.event.session === session);
  return last < 0 || answered(all.slice(last + 1)) ? ''
    : '\n\n[Quotient: the request for a summary before this message was Quotient’s own, for a compaction that did not happen. It is not part of the task, and its limits are over: answer the user as usual, with tools.]';
}
