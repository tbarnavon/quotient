/**
 * Makes command output smaller before a model sees it. Every gap is marked with its size, and the original is stored
 * whenever anything was left out, so nothing is lost and read_output can bring it back.
 */

/** Characters of the whole result as it is sent. A CLI moves a result of 50,000 to a file the model may not read. */
export const successLimit = 16_000, failureLimit = 40_000, hardLimit = 48_000;
/** One captured stream: the start and the end of what a command printed, in bounded memory. */
export const captureBytes = 4 * 1024 * 1024;

/** Keeps the first and last half of `limit` bytes. Errors are at the end, so it must never be the part dropped. */
export function boundedOutput(limit = captureBytes): { push(data: Buffer): void; text(): string; dropped(): boolean } {
  const half = Math.floor(limit / 2), head: Buffer[] = [], tail: Buffer[] = [];
  let headBytes = 0, tailBytes = 0, total = 0;
  return {
    push(data) {
      total += data.length;
      const room = half - headBytes;
      if (room > 0) { const part = data.subarray(0, room); head.push(part); headBytes += part.length; data = data.subarray(part.length); }
      if (!data.length) return;
      tail.push(data); tailBytes += data.length;
      while (tailBytes - tail[0]!.length >= half) tailBytes -= tail.shift()!.length;
      // One huge chunk must not stay whole in memory.
      if (tailBytes > 2 * half) { const rest = Buffer.from(Buffer.concat(tail).subarray(-half)); tail.length = 0; tail.push(rest); tailBytes = rest.length; }
    },
    dropped: () => total > limit,
    text() {
      if (total <= limit) return Buffer.concat([...head, ...tail]).toString('utf8');
      let start = Buffer.concat(head), end = Buffer.concat(tail).subarray(-half);
      // Neither cut may split a UTF-8 character.
      let cut = start.length - 1;
      while (cut >= 0 && (start[cut]! & 0xc0) === 0x80) cut--;
      if (cut >= 0 && start[cut]! >= 0xc0 && start.length - cut < (start[cut]! >= 0xf0 ? 4 : start[cut]! >= 0xe0 ? 3 : 2)) start = start.subarray(0, cut);
      let from = 0;
      while (from < end.length && (end[from]! & 0xc0) === 0x80) from++;
      end = end.subarray(from);
      return `${start.toString('utf8')}\n[… ${total - start.length - end.length} bytes not captured …]\n${end.toString('utf8')}`;
    },
  };
}

/** Colour codes, window titles and other terminal control, and lines a program drew over with a carriage return. */
export function stripControl(text: string): string {
  const plain = text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '').replace(/\r\n/g, '\n');
  return plain.includes('\r') ? plain.split('\n').map(line => line.includes('\r') ? line.split('\r').findLast(part => part !== '') ?? '' : line).join('\n') : plain;
}

// Each pattern names one tool's progress report. Anything that could carry an error or a result stays.
const progress = [
  /^\s+(?:Compiling|Checking|Downloading|Downloaded|Fresh|Documenting) [\w-]+ v\d\S*(?: \([^)]*\))?$/,
  /^\s*(?:Downloading|Downloaded) \d+ crates?\b/,
  /^\s*(?:Collecting|Obtaining) [\w.\[\],-]+(?:[<>=!~;].*)?(?: \(from .*\))?$/,
  /^\s*(?:Downloading|Using cached) \S+(?:\.whl|\.tar\.gz|\.zip|\.metadata)(?: \([\d.]+ ?[kMG]?B\))?$/,
  /^\s*(?=\S)[|━╸╺█▏▎▍▌▋▊▉# -]{8,}\s*[\d.]+\/[\d.]+ ?[kMG]?B\b.*$/,
  /^(?:Get|Hit|Ign):\d+ \S+:\/\//,
  /^(?:Selecting previously unselected package |Preparing to unpack |Unpacking \S+ |Setting up \S+ \(|Processing triggers for )/,
  /^(?:\(Reading database \.\.\.|Reading (?:package lists|database|state information)|Building dependency tree)/,
  /^[a-f0-9]{12}: (?:Pulling fs layer|Waiting|Downloading|Extracting|Verifying Checksum|Download complete|Pull complete)\b/,
  /^(?:remote: )?(?:Enumerating|Counting|Compressing|Receiving|Resolving|Writing|Unpacking) (?:objects|deltas|files):\s+\d+%/,
  /^(?:\s*[\[|])?[=#>.\s█▓▒░━╸╺-]{10,}(?:[\]|]\s*)?\d{1,3}(?:\.\d+)?%\s*$/,
  /^\s*[⠁-⣿]\s/,
  /^npm (?:http fetch|timing|sill) /,
  /^go: downloading \S+ v\S+$/,
  /^\[INFO\] Download(?:ing|ed) from \S+: /,
];
export function dropProgress(text: string): string {
  const out: string[] = [];
  let dropped = 0;
  const flush = () => { if (dropped) out.push(`[… ${dropped} progress line${dropped === 1 ? '' : 's'} omitted …]`); dropped = 0; };
  for (const line of text.split('\n')) {
    if (line.length < 500 && progress.some(pattern => pattern.test(line))) { dropped++; continue; }
    flush(); out.push(line);
  }
  flush();
  return out.join('\n');
}

const high = /[\uD800-\uDBFF]$/, low = /^[\uDC00-\uDFFF]/;
export function capLines(text: string, max = 4000): string {
  return text.split('\n').map(line => {
    if (line.length <= max) return line;
    const head = line.slice(0, max * 3 / 4).replace(high, ''), tail = line.slice(-max / 4).replace(low, '');
    return `${head}[… ${line.length - head.length - tail.length} characters of this line omitted …]${tail}`;
  }).join('\n');
}

/** What a string costs inside JSON. */
export const escaped = (text: string): number => JSON.stringify(text).length - 2;
/** The longest start, or end, of a text that costs at most `budget`. */
export function longest(text: string, budget: number, end = false, cost = escaped): string {
  let min = 0, max = Math.min(text.length, Math.max(0, budget));
  while (min < max) {
    const middle = Math.ceil((min + max) / 2);
    if (cost(end ? text.slice(text.length - middle) : text.slice(0, middle)) <= budget) min = middle; else max = middle - 1;
  }
  const part = end ? text.slice(text.length - min) : text.slice(0, min);
  return end ? part.replace(low, '') : part.replace(high, '');
}
/** The start and end of a text within `budget`, with the size of the gap between them. */
export function fit(text: string, budget: number, headShare = 0.5, cost = escaped): string {
  if (cost(text) <= budget) return text;
  const room = Math.max(0, budget - 100);
  let head = longest(text, Math.floor(room * headShare), false, cost);
  let tail = longest(text.slice(head.length), room - cost(head), true, cost);
  // Whole lines read better, when that does not cost much of a part.
  const last = head.lastIndexOf('\n'), first = tail.indexOf('\n');
  if (last > head.length / 2) head = head.slice(0, last);
  if (first >= 0 && first < tail.length / 2) tail = tail.slice(first + 1);
  const gap = text.slice(head.length, text.length - tail.length);
  return `${head}\n[… ${gap.split('\n').length - 1} lines, ${gap.length} characters omitted …]\n${tail}`;
}

export type Streams = { stdout: string; stderr: string };
/** A command's own filter: it replaces the streams it understood and leaves the others to the generic rules. */
export type OutputFilter = (output: Streams, exitCode: number | null) => Partial<Streams> | undefined;
type Output = Streams & { exitCode: number | null; timedOut: boolean; truncated?: boolean };

export const isCommandResult = (value: unknown): value is Streams & { exitCode: number | null } => typeof value === 'object' && value !== null
  && typeof (value as Streams).stdout === 'string' && typeof (value as Streams).stderr === 'string' && 'exitCode' in value;
/**
 * A command's result as plain text, which spares the escaping of JSON. The first line holds the exit code and every
 * other field, unknown ones included, so that nothing a command prints can be taken for them.
 */
export function plainResult<T extends Streams & { exitCode: number | null }>(result: T): string {
  const { stdout, stderr, exitCode, timedOut, truncated, ...fields } = result as Streams & Record<string, unknown>;
  const head = [`exit ${exitCode}`, ...(timedOut ? ['timed out'] : []), ...(truncated ? ['truncated'] : []),
    ...Object.entries(fields).filter(([, value]) => value !== undefined).map(([name, value]) =>
      `${name}: ${typeof value === 'string' && /^[\w.-]+$/.test(value) ? value : JSON.stringify(value)}`)].join(', ');
  const text = stdout ? `${head}\n${stdout}` : head;
  return stderr ? `${text}${text.endsWith('\n') ? '' : '\n'}[stderr]\n${stderr}` : text;
}

/**
 * The result as the model sees it. The exit code and every other field stay; `keep` stores the original and returns
 * its id. A result that would not be smaller than the raw one is returned as it was.
 */
export function shapeOutput<T extends Output>(raw: T, keep: (original: string) => string, filter?: OutputFilter, plain = false): T & { output_id?: string; shortened?: string } {
  const failed = raw.exitCode !== 0 || raw.timedOut, limit = failed ? failureLimit : successLimit;
  // Limits count what is really sent: plain text, or JSON with its escapes.
  const sizeOf = (result: Output): number => (plain ? plainResult(result) : JSON.stringify(result)).length;
  const cost = plain ? (text: string) => text.length : escaped;
  const rawSize = sizeOf(raw);
  const clean = { stdout: stripControl(raw.stdout), stderr: stripControl(raw.stderr) };
  // A cut or interrupted output is not complete enough to be parsed.
  const filtered = !raw.timedOut && !raw.truncated ? safely(filter, clean, raw.exitCode) : undefined;
  let stdout = filtered?.stdout ?? dropProgress(clean.stdout), stderr = filtered?.stderr ?? dropProgress(clean.stderr);
  // The id and the note below, and the fields a caller adds, need room too.
  const room = limit - sizeOf({ ...raw, stdout: '', stderr: '' }) - 600;
  if (cost(stdout) + cost(stderr) > room) {
    stdout = capLines(stdout); stderr = capLines(stderr);
    const half = Math.floor(room / 2), share = failed ? 0.25 : 0.5;
    const out = Math.min(cost(stdout), Math.max(half, room - cost(stderr)));
    stderr = fit(stderr, room - out, share, cost);
    stdout = fit(stdout, out, share, cost);
  }
  if (stdout === raw.stdout && stderr === raw.stderr && rawSize <= hardLimit) return raw;
  const total = raw.stdout.length + raw.stderr.length, lines = (text: string) => text ? text.split('\n').length : 0;
  const hidden = Math.max(0, total - stdout.length - stderr.length), hiddenLines = Math.max(0, lines(raw.stdout) + lines(raw.stderr) - lines(stdout) - lines(stderr));
  const note = `Shortened: about ${hidden} of ${total} characters (${hiddenLines} lines) left out. read_output with this output_id pages or searches the original.`;
  const shaped = { ...raw, stdout, stderr, output_id: '00000000-0000-0000-0000-000000000000', shortened: note };
  if (sizeOf(shaped) >= rawSize && rawSize <= limit) return raw;
  shaped.output_id = keep(originalText(raw));
  return shaped;
}
export const originalText = ({ stdout, stderr }: Streams): string => !stderr ? stdout : `${stdout}${stdout && !stdout.endsWith('\n') ? '\n' : ''}[stderr]\n${stderr}`;
/** A filter that fails must cost nothing but its saving. */
function safely(filter: OutputFilter | undefined, output: Streams, exitCode: number | null): Partial<Streams> | undefined {
  try { return filter?.(output, exitCode); }
  catch (error) { console.error(`Output filter failed: ${String(error)}`); return undefined; }
}

const pageLimit = 40_000, pageLine = 4000;
export type Page = { id: string; total_lines: number; lines: string; next_offset?: number; matches?: number };
/**
 * Pages a stored output by line, never filtering it. Very long lines are split into several, so that every part can be
 * reached. `pattern` is a literal text, which no input can make slow.
 */
export function readPage(id: string, text: string, offset = 1, limit = 500, pattern?: string): Page {
  const rows: { text: string; next: string }[] = [];
  for (const line of text.replace(/\n$/, '').split('\n')) {
    let from = 0;
    do {
      let to = Math.min(line.length, from + pageLine);
      if (to < line.length && high.test(line.slice(from, to))) to--;
      // The start of the next part, so that a match across the split is found.
      rows.push({ text: line.slice(from, to), next: pattern ? line.slice(to, to + pattern.length - 1) : '' });
      from = to;
    } while (from < line.length);
  }
  const found = pattern ? rows.flatMap((row, index) => (row.text + row.next).includes(pattern) ? [index] : []) : undefined;
  const indexes = found ? found.filter(index => index >= offset - 1) : Array.from({ length: Math.max(0, rows.length - offset + 1) }, (_, i) => offset - 1 + i);
  const shown: string[] = [];
  let used = 0, next: number | undefined;
  for (const index of indexes) {
    const line = `${index + 1}\t${rows[index]!.text}`, cost = escaped(line) + 2;
    if (shown.length === limit || (shown.length && used + cost > pageLimit)) { next = index + 1; break; }
    shown.push(line); used += cost;
  }
  return { id, total_lines: rows.length, ...(found ? { matches: found.length } : {}), ...(next ? { next_offset: next } : {}), lines: shown.join('\n') };
}
