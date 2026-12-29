import { createHash } from 'node:crypto';
import { HttpError, postTool } from './http.js';
import { readTextChars } from './read-memory.js';

type Json = Record<string, any>;
const [connection, phase] = process.argv.slice(2);
/** The result holds whole files and images, and must arrive entire to release the call: its ID comes after them. */
const inputLimit = (phase === 'before' ? 1 : 256) * 1024 * 1024;
/** The engine takes requests up to 1 MiB, and escaping can make a text much longer. */
const sentBytes = 768 * 1024;
class InputLimit extends Error {}

/** The characters of a result that reach the model, near enough to compare tools. Images and PDFs have none. */
function shownChars(name: string, response: any): number {
  if (typeof response === 'string') return response.length;
  if (name === 'Read') return typeof response?.file?.content === 'string' ? response.file.content.length : 0;
  if (name === 'Glob' || name === 'Grep') return typeof response?.content === 'string' && response.content ? response.content.length
    : Array.isArray(response?.filenames) ? response.filenames.join('\n').length : 0;
  // A write's result holds the file before and after; the model only gets a confirmation that names it.
  return `The file ${response?.filePath ?? response?.notebook_path ?? ''} has been updated successfully.`.length;
}
/** Only a plain text read in the documented shape. Anything else reaches the model as it is. */
function textRead(input: Json): Json | undefined {
  const { type, file } = input.tool_response ?? {};
  if (input.tool_name !== 'Read' || type !== 'text' || typeof file?.content !== 'string') return undefined;
  if (![file.startLine, file.numLines, file.totalLines].every(value => Number.isSafeInteger(value) && value >= 0)) return undefined;
  const fits = file.content.length <= readTextChars && Buffer.byteLength(JSON.stringify(file.content)) <= sentBytes;
  return { start: file.startLine, lines: file.numLines, total: file.totalLines, hash: createHash('sha256').update(file.content).digest('hex'), ...(fits ? { text: file.content } : {}) };
}
async function main(): Promise<void> {
  const { url, token, reads } = JSON.parse(Buffer.from(connection ?? '', 'base64').toString());
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > inputLimit) throw new InputLimit();
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
  // What a compaction hook prints would become instructions for the summary.
  if (phase === 'compact') { await postTool(url, token, { phase, session: input.session_id }, AbortSignal.timeout(10_000)); return; }
  const failed = input.hook_event_name === 'PostToolUseFailure', response = input.tool_response ?? input.error;
  const result = phase === 'after' && response !== undefined ? {
    chars: shownChars(input.tool_name, response),
    ...(reads && !failed && input.tool_name === 'Read' && typeof input.session_id === 'string' ? { session: input.session_id,
      range: JSON.stringify([input.tool_input?.offset ?? null, input.tool_input?.limit ?? null, input.tool_input?.pages ?? null]).slice(0, 200), read: textRead(input) } : {}),
  } : {};
  const reply = await postTool(url, token, { phase, id: input.tool_use_id, name: input.tool_name, path: input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path, failed, ...result }) as { note?: string; content?: string };
  // Claude shows a note beside the tool's result. A replacement must keep the shape of the tool's own result.
  const output = {
    ...(reply.note ? { additionalContext: reply.note } : {}),
    ...(typeof reply.content === 'string' ? { updatedToolOutput: { ...input.tool_response, file: { ...input.tool_response.file, content: reply.content } } } : {}),
  };
  process.stdout.write(`${JSON.stringify(Object.keys(output).length ? { hookSpecificOutput: { hookEventName: input.hook_event_name, ...output } } : {})}\n`);
}
const again = 'Try once more; if it fails again, stop and tell the user to check the Quotient server log';
/** Quotient's own reason for a refusal. Every other failure is named in fixed words, since its text could name the connection. */
function refusal(error: unknown): string {
  if (error instanceof InputLimit) return 'Not run: the arguments of this call are over 1 MiB. Make the change in smaller Write or Edit calls';
  if (error instanceof HttpError) {
    if (error.status < 400 || error.status > 499) return `Not run: Quotient had an internal error (HTTP ${error.status}) while checking this call. ${again}`;
    try {
      const reason = JSON.parse(error.message.replace(/^Service \d+: /, '')).error;
      // A schema error is a JSON list, which tells the model nothing.
      if (typeof reason === 'string' && reason && !reason.startsWith('[')) {
        const { token } = JSON.parse(Buffer.from(connection ?? '', 'base64').toString());
        return reason.replaceAll(token, '[hidden]').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]');
      }
    } catch {}
    return `Not run: Quotient refused this call (HTTP ${error.status}) without a readable reason. Check its arguments; if they are right, tell the user`;
  }
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  if (name === 'AbortError' || name === 'TimeoutError') return `Not run: Quotient did not answer in time. ${again}`;
  // A system code such as ECONNREFUSED names no address.
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return `Not run: the file hook lost its connection to Quotient (${code}). ${again}`;
  return `Not run: the file hook failed before Quotient could allow this call. ${again}`;
}
main().catch(error => {
  // The tool already ran, so its own result stands; failing here must not hide it.
  if (phase === 'after') { process.stdout.write('{}\n'); return; }
  // Compacting goes on without this; the run's own event reports it too.
  if (phase === 'compact') { process.exitCode = 1; return; }
  const reason = refusal(error);
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) + '\n');
  process.stderr.write(`${reason}\n`);
  process.exitCode = 2;
});
