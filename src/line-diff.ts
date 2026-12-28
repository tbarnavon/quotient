type Line = { mark: ' ' | '-' | '+'; text: string };
const context = 3, maxEdits = 1000;

/** The shortest edit from `a` to `b` (Myers), or undefined when it takes more than `limit` added and removed lines. */
function edits(a: string[], b: string[], limit: number): Line[] | undefined {
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail, m = b.length - head - tail, zero = limit + 1;
  const reach = new Int32Array(2 * limit + 3), rounds: Int32Array[] = [];
  /** Whether round d enters diagonal k by adding a line of `b` instead of removing one of `a`. */
  const adds = (v: Int32Array, d: number, k: number) => k === -d || (k !== d && v[zero + k - 1]! < v[zero + k + 1]!);
  const found = (() => {
    for (let d = 0; d <= limit; d++) {
      rounds.push(reach.slice());
      for (let k = -d; k <= d; k += 2) {
        let x = adds(reach, d, k) ? reach[zero + k + 1]! : reach[zero + k - 1]! + 1, y = x - k;
        while (x < n && y < m && a[head + x] === b[head + y]) { x++; y++; }
        reach[zero + k] = x;
        if (x >= n && y >= m) return true;
      }
    }
    return false;
  })();
  if (!found) return undefined;
  const middle: Line[] = [];
  let x = n, y = m;
  for (let d = rounds.length - 1; d > 0; d--) {
    const v = rounds[d]!, k = x - y, added = adds(v, d, k), from = v[zero + (added ? k + 1 : k - 1)]!, fromY = from - (added ? k + 1 : k - 1);
    while (x > from && y > fromY) { middle.push({ mark: ' ', text: a[head + --x]! }); y--; }
    middle.push(added ? { mark: '+', text: b[head + fromY]! } : { mark: '-', text: a[head + from]! });
    x = from; y = fromY;
  }
  while (x > 0) middle.push({ mark: ' ', text: a[head + --x]! });
  const same = (text: string): Line => ({ mark: ' ', text });
  return [...a.slice(0, head).map(same), ...middle.reverse(), ...a.slice(a.length - tail).map(same)];
}

/**
 * The hunks of a unified diff, or undefined when nothing changed or more than `share` of the lines did.
 * `start` is the number of the first line of both texts in their file.
 */
export function unifiedDiff(before: string, after: string, start: number, share: number): string | undefined {
  const a = before.split('\n'), b = after.split('\n'), allowed = Math.floor(Math.max(a.length, b.length) * share);
  const lines = edits(a, b, Math.min(maxEdits, allowed * 2));
  if (!lines) return undefined;
  const count = (list: Line[], mark: Line['mark']) => list.reduce((sum, line) => sum + Number(line.mark === mark), 0);
  const changed = Math.max(count(lines, '-'), count(lines, '+'));
  if (!changed || changed > allowed) return undefined;
  const out: string[] = [];
  let old = start, now = start, done = 0;
  const pass = (to: number) => { for (; done < to; done++) { if (lines[done]!.mark !== '+') old++; if (lines[done]!.mark !== '-') now++; } };
  for (let at = 0; at < lines.length; at++) {
    if (lines[at]!.mark === ' ') continue;
    // Changes whose surrounding lines touch share a hunk.
    let last = at;
    for (let next = at + 1; next < lines.length && next <= last + 2 * context + 1; next++) if (lines[next]!.mark !== ' ') last = next;
    const from = Math.max(done, at - context), to = Math.min(lines.length, last + context + 1), hunk = lines.slice(from, to), same = count(hunk, ' ');
    pass(from);
    out.push(`@@ -${old},${same + count(hunk, '-')} +${now},${same + count(hunk, '+')} @@`, ...hunk.map(line => line.mark + line.text));
    pass(to); at = to - 1;
  }
  return out.join('\n');
}
