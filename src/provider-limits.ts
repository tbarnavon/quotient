const limitMessage = /(?:rate|usage)[\s_.-]*limit|too many requests|(?:exceeded|exhausted|insufficient)[\s_.-]+(?:your\s+)?quota|quota[\s_.-]*(?:exceeded|exhausted)|resource[\s_.-]*exhausted|credit(?:s| balance)?\s+(?:exhausted|depleted)|(?:out of|insufficient) credits|(?:http|status(?: code)?)\s*[:=]?\s*429\b/i;
const record = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {};

export function futureReset(value: unknown, now = Date.now()): number | undefined {
  const ms = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value)
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > now && ms <= 8.64e15 ? ms : undefined;
}

export function providerLimit(message: string, value?: unknown): { rateLimited: boolean; resetAt?: number } {
  const data = record(value);
  const code = data.code ?? data.type;
  const rateLimited = [data.status, data.statusCode, code].some(value => value === 429 || value === '429') ||
    (typeof code === 'string' && limitMessage.test(code)) || limitMessage.test(message);
  if (!rateLimited) return { rateLimited };
  const now = Date.now();
  const reset = data.resetAt ?? data.resetsAt ?? data.reset_at ?? data.resets_at;
  const delay = data.retryAfterMs ?? data.retry_after_ms;
  const seconds = data.retryAfterSeconds ?? data.retry_after;
  const resetAt = futureReset(reset, now) ??
    (typeof delay === 'number' && delay > 0 ? futureReset(now + delay, now) : undefined) ??
    (typeof seconds === 'number' && seconds > 0 ? futureReset(now + seconds * 1000, now) : undefined) ??
    futureReset(/\b(?:resets?(?: at)?|retry (?:at|after))\s*[:=]?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i.exec(message)?.[1], now);
  return { rateLimited, ...(resetAt === undefined ? {} : { resetAt }) };
}
