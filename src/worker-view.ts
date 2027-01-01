const field = (input: unknown, name: string): string => {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>)[name] : undefined;
  return Array.isArray(value) ? value.map(item => item && typeof item === 'object' ? JSON.stringify(item) : String(item)).join(['packages', 'sources', 'domains'].includes(name) ? ', ' : ' ') : typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
};
const firstLine = (text: string, limit: number): string => {
  const line = text.trim().split('\n', 1)[0]!.trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
};
/** The first line that says what a command does, past comments, shell options and the change of directory before it. */
const commandLine = (command: string): string => command.split('\n').map(line => line.trim()
  .replace(/^(?:(?:set(?:\s+(?:[-+][a-zA-Z]+|pipefail|errexit|nounset|xtrace))+|cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+))\s*(?:&&|;|(?=#)|$)\s*)+/, ''))
  .find(line => line && !line.startsWith('#')) ?? command;
const labels: Record<string, readonly [verb: string, ...fields: string[]]> = {
  exec: ['Run', 'command'], Read: ['Read', 'file_path'], Write: ['Write', 'file_path'], Edit: ['Edit', 'file_path'],
  NotebookEdit: ['Edit', 'notebook_path'], Glob: ['Find files', 'pattern'], Grep: ['Search for', 'pattern'],
  set_github_secret: ['Set GitHub secret', 'name', 'repo'], WebSearch: ['Search the web for', 'query'], WebFetch: ['Open', 'url'], github: ['Run gh', 'args'], wait_github_run: ['Wait for GitHub run', 'repo', 'run_id', 'branch', 'commit', 'workflow'], github_git: ['Git', 'action', 'repo'],
  generate_image: ['Make image:', 'prompt'], install_packages: ['Install', 'packages'], request_network: ['Request network access to', 'sources', 'domains'], start_worker: ['Start worker', 'title'], resume_worker: ['Resume worker'], start_remote_worker: ['Start remote worker', 'title'], list_environments: ['List environments'], get_usage: ['Check usage'], read_sql: ['Query usage'], read_output: ['Read stored output', 'pattern'],
  read_changes: ['Read changes', 'path'], accept_changes: ['Accept changes'], deny_changes: ['Deny changes'],
};
export const ownToolName = (name: string): string => name.replace(/^mcp__quotient__/, '');
// Edit tools and WebSearch stay 'other': T3's file change and web search rows drop the reason a call failed.
const kinds: Record<string, readonly [kind: 'execute' | 'read' | 'search' | 'fetch', field: string]> = {
  exec: ['execute', 'command'], Read: ['read', 'file_path'], Glob: ['search', 'pattern'], Grep: ['search', 'pattern'], WebFetch: ['fetch', 'url'],
};
/** The ACP kind of a tool's row. A call without the input that kind displays keeps 'other', and with it its title. */
export function toolKind(name: string, input: unknown): string {
  const own = ownToolName(name);
  return Object.hasOwn(kinds, own) && field(input, kinds[own]![1]).trim() ? kinds[own]![0] : 'other';
}
/** What a tool call does, in words; a tool Quotient does not know keeps its own name. */
export function toolTitle(name: string, input: unknown): string {
  const own = ownToolName(name);
  if (Object.hasOwn(labels, own)) {
    const [verb, ...fields] = labels[own]!;
    if (own === 'exec') {
      const description = firstLine(field(input, 'description'), 100);
      if (description) return description;
    }
    const text = fields.map(key => field(input, key)).filter(Boolean).join(own === 'request_network' ? ', ' : ' ');
    return [verb, firstLine(own === 'exec' ? commandLine(text) : text, 100)].filter(Boolean).join(' ');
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
/** The row of a worker's diff. */
export const changesTitle = (files: number): string => `Changes: ${count(files, 'file')}`;
/** One line of totals; zero tokens means that the provider has not reported any. */
export function workerStats({ tokens, steps, files }: { tokens: number; steps: number; files?: number }): string {
  const short = tokens < 1000 ? String(tokens) : tokens < 999_500 ? `${Math.round(tokens / 1000)}k` : `${(tokens / 1e6).toFixed(1)}M`;
  return [...(tokens ? [`${short} tokens`] : []), count(steps, 'step'), ...(files ? [`${count(files, 'file')} changed`] : [])].join(' · ');
}
const approvalTitles: Record<string, string> = {
  exec: 'Run this command?', github: 'Run this GitHub command?', 'git clone': 'Clone from GitHub?', 'git fetch': 'Fetch from GitHub?', 'git push': 'Push to GitHub?',
  Write: 'Write this file?', Edit: 'Edit this file?', NotebookEdit: 'Edit this notebook?', install_packages: 'Install packages?', generate_image: 'Make this image?', request_network: 'Allow network access?',
  start_remote_worker: 'Run a worker on another environment?', send_worker_images: 'Send images to another environment?', set_github_secret: 'Set this GitHub secret?', accept_changes: 'Apply these changes to the project?',
};
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const plain = (value: unknown): string => typeof value === 'string' ? value : Array.isArray(value) ? value.map(plain).join(', ')
  : typeof value === 'boolean' ? (value ? 'yes' : 'no') : value && typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
const label = (key: string): string => (key.charAt(0).toUpperCase() + key.slice(1)).replaceAll('_', ' ');
const fenced = (text: string): string => {
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(run => run.length + 1)));
  return `${fence}\n${text}\n${fence}`;
};
const budgetLabels: Record<string, string> = { max_tokens: 'Tokens per turn', max_tool_calls: 'Tool calls per turn', max_delegations: 'Delegations per turn' };
/**
 * An approval request in words; nothing of what is approved is left out or shortened. `content` is markdown.
 * `text` is what T3 shows: its card ignores the title and content and prints `rawInput.command` as plain text.
 */
export function approvalView(kind: unknown, detail: unknown): { title: string; kind: 'edit' | 'other'; text: string; content: string } {
  const data = record(detail);
  if (kind === 'budget') {
    const current = record(data.current), proposed = record(data.proposed), title = 'Increase prompt budget?';
    const body = [...Object.keys(proposed).map(key => `${budgetLabels[key] ?? label(key)}: ${current[key] === proposed[key] ? `${plain(proposed[key])} (unchanged)` : `${plain(current[key])} → ${plain(proposed[key])}`}`),
      ...(data.reason === undefined ? [] : [`Reason: ${plain(data.reason)}`])].join('\n');
    return { title, kind: 'other', text: `${title}\n\n${body}`, content: body };
  }
  const operation = typeof data.operation === 'string' ? data.operation : '';
  const title = operation === 'git push' && record(data.detail).force ? 'Force push to GitHub?' : approvalTitles[operation] ?? `Allow ${operation || 'this operation'}?`;
  const fields = data.detail && typeof data.detail === 'object' ? Object.entries(record(data.detail)) : data.detail === undefined ? [] : [['detail', data.detail] as [string, unknown]];
  // A command on its own is shown exactly as it will run.
  if (operation === 'exec' && fields.length === 1 && fields[0]![0] === 'command') {
    const command = plain(fields[0]![1]);
    return { title, kind: 'other', text: command, content: fenced(command) };
  }
  const lines = (markdown: boolean) => fields.map(([key, value]) => {
    const text = plain(value), block = text.includes('\n') || (markdown && key === 'command');
    return `${label(key)}:${block ? `\n${markdown ? fenced(text) : text}` : ` ${text}`}`;
  }).join('\n');
  return { title, kind: ['Write', 'Edit', 'NotebookEdit'].includes(operation) ? 'edit' : 'other', text: `${title}\n\n${lines(false)}`, content: (operation === 'install_packages' || operation === 'request_network') && record(data.detail).environment !== undefined ? fenced(lines(false)) : lines(true) };
}
