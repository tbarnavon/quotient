import { timingSafeEqual } from 'node:crypto';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';

// A turn that reaches a limit waits for the user's answer. Each layer waits longer than the one it calls, so the core
// always decides first. Claude runs a file tool unchecked when its hook times out, so the CLIs must be last.
const hour = 3_600_000;
export const budgetAnswerMs = 12 * hour, toolCallMs = 13 * hour, cliToolMs = 14 * hour;

export class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
export function authorized(req: IncomingMessage, token: string): boolean {
  const given = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
export async function body(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  let text = '', size = 0;
  req.setEncoding('utf8');
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > maxBytes) throw new HttpError(413, 'Request exceeds its size limit');
    text += chunk.toString('utf8');
  }
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'Invalid JSON'); }
}
export function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
}
export function failure(res: ServerResponse, error: unknown): void {
  if (res.headersSent) { res.end(); return; }
  const status = error instanceof HttpError ? error.status : (error as { name?: string })?.name === 'ZodError' ? 400 : 500;
  json(res, status, { error: error instanceof Error ? error.message : 'Internal error' });
}
export async function post<T>(url: string, token: string, value: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(value), signal });
  let text = '', size = 0;
  if (response.body) {
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      size += Buffer.byteLength(chunk);
      if (size > 2 * 1024 * 1024) throw new Error('Service response exceeds 2 MiB');
      text += chunk;
    }
  }
  if (!response.ok) throw new HttpError(response.status, `Service ${response.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text) as T;
}
/** Calls an endpoint that may take hours, such as a tool waiting for the user. fetch gives up after 5 minutes without response headers. */
export async function postTool(url: string, token: string, value: unknown, signal = AbortSignal.timeout(toolCallMs), maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const data = JSON.stringify(value);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(url, { method: 'POST', agent: false, signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, resolve);
    req.setSocketKeepAlive(true, 30_000);
    req.on('error', reject);
    req.end(data);
  });
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`Service response exceeds ${Math.round(maxBytes / 1024 ** 2)} MiB`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8'), status = response.statusCode ?? 500;
  if (status < 200 || status > 299) throw new HttpError(status, `Service ${status}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}
