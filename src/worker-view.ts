const field = (input: unknown, name: string): string => {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>)[name] : undefined;
  return Array.isArray(value) ? value.map(String).join(name === 'packages' ? ', ' : ' ') : typeof value === 'string' ? value : '';
};
const firstLine = (text: string, limit: number): string => {
  const line = text.trim().split('\n', 1)[0]!.trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
};
const labels: Record<string, readonly [verb: string, ...fields: string[]]> = {
  exec: ['Run', 'command'], Read: ['Read', 'file_path'], Write: ['Write', 'file_path'], Edit: ['Edit', 'file_path'],
  NotebookEdit: ['Edit', 'notebook_path'], Glob: ['Find files', 'pattern'], Grep: ['Search for', 'pattern'],
  WebSearch: ['Search the web for', 'query'], WebFetch: ['Open', 'url'], github: ['Run gh', 'args'], github_git: ['Git', 'action', 'repo'],
  install_packages: ['Install', 'packages'], start_worker: ['Start worker', 'title'], get_usage: ['Check usage'], read_sql: ['Query usage'],
};
/** What a tool call does, in words; a tool Quotient does not know keeps its own name. */
export function toolTitle(name: string, input: unknown): string {
  const own = name.replace(/^mcp__quotient__/, '');
  if (Object.hasOwn(labels, own)) {
    const [verb, ...fields] = labels[own]!;
    return [verb, firstLine(fields.map(key => field(input, key)).filter(Boolean).join(' '), 100)].filter(Boolean).join(' ');
  }
  if (own === name && !/^[a-z]+(?:_[a-z]+)+$/.test(name)) return name;
  const words = own.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
export function workerTitle(title: unknown, task: unknown): string {
  const text = (value: unknown) => typeof value === 'string' ? value : '';
  return firstLine(text(title), 80) || firstLine(text(task).replace(/^[\s#*>-]+/, ''), 72) || 'Worker';
}
const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`;
/** One line of totals; zero tokens means that the provider has not reported any. */
export function workerStats({ tokens, steps, files }: { tokens: number; steps: number; files?: number }): string {
  const short = tokens < 1000 ? String(tokens) : tokens < 999_500 ? `${Math.round(tokens / 1000)}k` : `${(tokens / 1e6).toFixed(1)}M`;
  return [...(tokens ? [`${short} tokens`] : []), count(steps, 'step'), ...(files ? [`${count(files, 'file')} changed`] : [])].join(' · ');
}
