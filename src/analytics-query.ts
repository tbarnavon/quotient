import { DatabaseSync, constants } from 'node:sqlite';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export type QueryResult = { rows: Record<string, unknown>[]; truncated: boolean };
const tables = new Set(['calls', 'conversations', 'quota_snapshots', 'tool_results', 'start_costs', 'bug_reports']);
/** Tables a query may read only these columns of; their other columns hold text or session secrets. */
const readableColumns = new Map([
  ['prompts', new Set(['id', 'chat_id', 'ts', 'total_tokens', 'status', 'task_type'])],
  ['chats', new Set(['id', 'workspace', 'workspace_kind', 'created_at'])],
]);
const functions = new Set(['count', 'sum', 'avg', 'min', 'max', 'total', 'round', 'coalesce', 'nullif', 'ifnull', 'abs', 'lower', 'upper', 'length', 'substr', 'substring', 'date', 'time', 'datetime', 'julianday', 'strftime', 'unixepoch']);

function execute(path: string, sql: string): QueryResult {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    db.setAuthorizer((action, table, column, name) => {
      if (action === constants.SQLITE_SELECT) return constants.SQLITE_OK;
      if (action === constants.SQLITE_READ && ((tables.has(table ?? '') && (name === 'main' || (name === null && column === ''))) || (name === 'main' && readableColumns.get(table ?? '')?.has(column ?? '')))) return constants.SQLITE_OK;
      if (action === constants.SQLITE_FUNCTION && functions.has((column ?? '').toLowerCase())) return constants.SQLITE_OK;
      return constants.SQLITE_DENY;
    });
    const rows: Record<string, unknown>[] = [];
    let bytes = 0;
    for (const row of db.prepare(`SELECT * FROM (${sql.trim().replace(/;$/, '')}) LIMIT 201`).iterate()) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (rows.length === 200 || bytes > 256 * 1024) return { rows, truncated: true };
      rows.push(row);
    }
    return { rows, truncated: false };
  } finally { db.close(); }
}

export async function readUsageSql(path: string, sql: string, signal?: AbortSignal): Promise<QueryResult> {
  if (!sql.trim() || sql.length > 10000 || sql.includes('\0')) throw new Error('SQL must contain 1–10000 characters');
  signal?.throwIfAborted();
  const child = fork(fileURLToPath(new URL('./analytics-query.js', import.meta.url)), ['--usage-query'], { execArgv: ['--max-old-space-size=32'], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  try {
    return await new Promise<QueryResult>((resolve, reject) => {
      const finish = (result?: QueryResult, error?: Error) => {
        if (settled) return; settled = true;
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(result!);
      };
      let settled = false;
      const abort = () => finish(undefined, new Error('Usage query cancelled'));
      const timer = setTimeout(() => finish(undefined, new Error('Usage query exceeded 2 seconds')), 2000);
      signal?.addEventListener('abort', abort, { once: true });
      child.once('message', (message: { result?: QueryResult; error?: string }) => finish(message.result, message.error ? new Error(message.error) : undefined));
      child.once('error', error => finish(undefined, error));
      child.once('exit', () => finish(undefined, new Error('Usage query exited without a result')));
      if (signal?.aborted) abort();
      else child.send({ path, sql }, error => { if (error) finish(undefined, error); });
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

if (process.argv[2] === '--usage-query' && process.send) {
  process.once('message', (message: { path: string; sql: string }) => {
    try { process.send!({ result: execute(message.path, message.sql) }); }
    catch { process.send!({ error: 'Query rejected: only bounded, read-only usage data and aggregate functions are permitted' }); }
  });
}
