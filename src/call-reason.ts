/** Why a model call did not succeed, made safe to keep in usage.db. */
const hidden = '[redacted]';
const secrets: readonly [RegExp, string][] = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${hidden}`],
  [/((?:api[_-]?key|token|secret|password|passwd|authorization|cookie|credential)s?["']?\s*[:=]\s*)(?!Bearer |Basic )("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, `$1${hidden}`],
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[a-z]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[a-z]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})/g, hidden],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, hidden],
  [/(:\/\/)[^\s/@]+@/g, `$1${hidden}@`],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, hidden],
  // Any other long run of letters and digits is taken for a key.
  [/(?=[A-Za-z_+=-]*\d)(?=[\d_+=-]*[A-Za-z])[A-Za-z0-9_+=-]{32,}/g, hidden],
];

/** One line of at most 300 characters without secrets, or null when nothing is known. */
export function cleanReason(reason: string | undefined): string | null {
  // eslint-disable-next-line no-control-regex
  let text = (reason ?? '').slice(0, 4000).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
  // A JSON parse error quotes what it could not read.
  text = text.replace(/Unexpected (?:token|non-whitespace).*(?:JSON.*)/i, 'invalid JSON');
  for (const [pattern, replacement] of secrets) text = text.replace(pattern, replacement);
  return text.replace(/\s+/g, ' ').trim().slice(0, 300).trim() || null;
}

/** An error of the CLI's own. Claude also streams these as the model's answer. */
const diagnostic = /^(?:API Error|Invalid API key|Please run \/login|Claude AI usage limit|You['’]ve hit your)\b/i;
/** Drops a message that quotes the prompt or the model's answer. Nothing is better than keeping their text. */
export function unquoted(message: string, prompt: string, answer: string): string | undefined {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const said = flat(message).slice(0, 600), window = 40;
  const sources = [flat(prompt), ...(diagnostic.test(said) ? [] : [flat(answer)])];
  for (let at = 0; said.length >= 24 && at <= Math.max(0, said.length - window); at++) {
    const part = said.slice(at, at + window);
    if (sources.some(source => source.includes(part))) return undefined;
  }
  return message;
}

/** Why a call was stopped. An escalating worker stops its call with its report, which is the model's text. */
export function stopReason(signal: AbortSignal, workerStatus?: string): string | undefined {
  if (workerStatus?.startsWith('escalated')) return workerStatus.replace(':', ': ');
  const reason: unknown = signal.reason;
  return reason instanceof Error || reason instanceof DOMException ? reason.message : typeof reason === 'string' ? reason : undefined;
}
