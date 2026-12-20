import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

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
