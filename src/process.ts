import { spawn, execFile, type SpawnOptions } from 'node:child_process';

/** The CLI process itself failed, as opposed to reporting an error. */
export class ProcessFailure extends Error { constructor(readonly kind: 'launch' | 'crash', message: string) { super(message); } }
export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try { process.kill(process.platform === 'win32' ? pid : -pid, signal); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
}
/** An image or PDF the model reads comes back in one line, as base64. */
const maxLine = 32 * 1024 * 1024;
const tooLong = 'Provider event exceeded 32 MiB. A file or image the model opened was probably too large.';
export async function* lines(command: string, args: string[], options: SpawnOptions & { signal: AbortSignal }, input?: string | ((send: (line: string) => void) => void)): AsyncGenerator<string> {
  options.signal.throwIfAborted();
  const { signal, ...spawnOptions } = options;
  const child = spawn(command, args, { ...spawnOptions, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '', ended = false;
  let force: NodeJS.Timeout | undefined;
  const stop = () => {
    killGroup(child.pid, 'SIGTERM');
    force ??= setTimeout(() => killGroup(child.pid, 'SIGKILL'), 1500);
    force.unref();
  };
  signal.addEventListener('abort', stop, { once: true });
  child.stderr!.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
  child.stdin!.on('error', () => {});
  const exit = new Promise<{ code: number | null; error?: Error }>(resolve => {
    child.on('error', error => resolve({ code: null, error }));
    child.on('close', code => { ended = true; resolve({ code }); });
  });
  let buffer = '', bytes = 0;
  child.stdout!.setEncoding('utf8');
  try {
    if (typeof input === 'function') input(line => { child.stdin!.write(`${line}\n`); });
    else child.stdin!.end(input);
    for await (const chunk of child.stdout!) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 256 * 1024 * 1024) throw new Error('Provider output exceeded 256 MiB');
      // Only the new chunk is searched: searching a long line again for every chunk would take seconds.
      const parts: string[] = chunk.split('\n'), rest = parts.pop()!;
      for (const part of parts) {
        const line = buffer + part; buffer = '';
        if (line.length > maxLine) throw new Error(tooLong);
        if (line.trim()) yield line;
      }
      buffer += rest;
      if (buffer.length > maxLine) throw new Error(tooLong);
    }
    if (buffer.trim()) yield buffer;
    const result = await exit;
    signal.throwIfAborted();
    if (result.error) throw new ProcessFailure('launch', result.error.message);
    if (result.code !== 0) throw new ProcessFailure('crash', `${command} exited ${result.code}: ${stderr || 'no diagnostic output'}`);
  } finally {
    signal.removeEventListener('abort', stop);
    if (!ended) { stop(); await exit; }
    if (force) clearTimeout(force);
    killGroup(child.pid, 'SIGKILL');
  }
}
export async function capture(command: string, args: string[], timeout = 10000, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(command, args, { timeout, maxBuffer: 65536, ...(env ? { env } : {}) }, (error, stdout, stderr) => {
      if (error) reject(error); else resolve(`${stdout}${stderr}`.trim());
    });
  });
}
