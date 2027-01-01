import { constants } from 'node:fs';
import { mkdir, lstat, open, realpath, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from './http.js';
import type { Artifact, Store } from './store.js';

export const maxArtifactBytes = 16 * 1024 * 1024;
const mimeTypes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.html': 'text/html', '.htm': 'text/html', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/plain', '.json': 'application/json', '.csv': 'text/csv', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.zip': 'application/zip' };
async function boundedRead(file: FileHandle, size: number): Promise<Buffer> {
  if (size > maxArtifactBytes) throw new HttpError(413, 'File exceeds 16 MiB');
  const buffer = Buffer.alloc(size + 1);
  let bytes = 0;
  while (bytes < buffer.length) {
    const result = await file.read(buffer, bytes, buffer.length - bytes, bytes);
    if (!result.bytesRead) break;
    bytes += result.bytesRead;
  }
  if (bytes !== size) throw new HttpError(409, 'File changed while being read');
  return buffer.subarray(0, bytes);
}
/** The users `Store.sessionIdentity` gives to CLI sessions. */
export function isSessionUid(uid: number): boolean { return uid > 200000 && uid <= 265535; }
function filename(name: string): void {
  if (!name || name.length > 255 || /[/\\\x00-\x1f\x7f]/.test(name) || name === '.' || name === '..') throw new HttpError(400, 'Invalid filename');
}
export class Artifacts {
  constructor(private store: Store) {}
  private async put(chatId: string, name: string, data: Buffer, kind: Artifact['kind']): Promise<Artifact> {
    if (!this.store.chat(chatId)) throw new HttpError(404, 'Unknown chat');
    filename(name);
    if (data.length > maxArtifactBytes) throw new HttpError(413, 'File exceeds 16 MiB');
    const root = join(dirname(this.store.path), 'artifacts');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || await realpath(root) !== root) throw new HttpError(403, 'Unsafe artifact storage');
    const artifact: Artifact = { id: randomUUID(), chat_id: chatId, filename: name, mime: mimeTypes[extname(name).toLowerCase()] ?? 'application/octet-stream', size: data.length, sha256: createHash('sha256').update(data).digest('hex'), created_at: Date.now(), kind };
    const target = join(root, artifact.id);
    await writeFile(target, data, { flag: 'wx', mode: 0o600 });
    try { this.store.addArtifact(artifact); }
    catch (error) { await unlink(target); throw error; }
    return artifact;
  }
  async upload(chatId: string, name: string, base64: string): Promise<Artifact> {
    if (base64.length > Math.ceil(maxArtifactBytes / 3) * 4 || (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64))) throw new HttpError(400, 'Invalid bounded base64 attachment');
    const data = Buffer.from(base64, 'base64');
    if (data.toString('base64') !== base64) throw new HttpError(400, 'Noncanonical base64 attachment');
    return await this.put(chatId, name, data, 'attachment');
  }
  /** `root` is the folder of a worker that has one of its own. */
  async publish(chatId: string, path: string, uid: number, root?: string): Promise<Artifact> {
    const chat = this.store.chat(chatId); if (!chat) throw new HttpError(404, 'Unknown chat');
    root ??= chat.workspace;
    if (/(?:^|[/\\])\.credentials\.json(?:$|[/\\])/.test(path)) throw new HttpError(403, 'Credential files cannot be published');
    const canonical = await realpath(resolve(root, path));
    if (basename(canonical) === '.credentials.json') throw new HttpError(403, 'Credential files cannot be published');
    const rel = relative(root, canonical);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new HttpError(403, 'Artifact is outside this chat workspace');
    const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (process.platform !== 'linux') throw new HttpError(503, 'Artifact ownership requires the Linux file-descriptor boundary');
      const actual = await realpath(`/proc/self/fd/${file.fd}`), owned = relative(root, actual);
      if (owned.startsWith('..') || isAbsolute(owned)) throw new HttpError(403, 'Artifact ownership changed');
      const stat = await file.stat(); if (!stat.isFile()) throw new HttpError(400, 'Artifact must be a regular file');
      // A file rebuilt in place keeps the user of the session that first made it.
      if (stat.uid !== uid && !isSessionUid(stat.uid)) throw new HttpError(403, 'Only files made by a Quotient session can be published. Write a copy of this file and publish the copy');
      return await this.put(chatId, basename(path), await boundedRead(file, stat.size), 'artifact');
    } finally { await file.close(); }
  }
  async read(id: string): Promise<{ artifact: Artifact; data: Buffer }> {
    const artifact = this.store.artifact(id); if (!artifact) throw new HttpError(404, 'Unknown artifact');
    const file = await open(join(dirname(this.store.path), 'artifacts', artifact.id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat(); if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size !== artifact.size) throw new HttpError(409, 'Stored artifact changed');
      const data = await boundedRead(file, artifact.size);
      if (createHash('sha256').update(data).digest('hex') !== artifact.sha256) throw new HttpError(409, 'Stored artifact checksum changed');
      return { artifact, data };
    } finally { await file.close(); }
  }
}
