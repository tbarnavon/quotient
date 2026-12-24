import { constants } from 'node:fs';
import { mkdir, open, realpath, rm, type FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative } from 'node:path';
import { HttpError } from './http.js';

export const attachedFileMaxBytes = 100 * 1024 * 1024;
const folder = '.quotient-attachments';

/** Opens `name` inside an open directory. Agents can write here, so no step may follow a link they planted. */
async function openFolder(parent: FileHandle, name: string, gid: number, fresh: boolean, lenient: boolean): Promise<FileHandle> {
  const path = `/proc/self/fd/${parent.fd}/${name}`;
  let created = true;
  try { await mkdir(path, { mode: 0o775 }); }
  catch (error) { if (fresh || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; created = false; }
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    throw ['ELOOP', 'ENOTDIR'].includes(error.code ?? '') ? new HttpError(403, `${folder} in the project is not a folder`) : error;
  });
  try { if (created) await share(handle, gid, 0o2775, lenient); return handle; }
  catch (error) { await handle.close(); throw error; }
}
/** Agent sessions and sandboxes run as other users in this group. */
async function share(handle: FileHandle, gid: number, mode: number, lenient: boolean): Promise<void> {
  if (process.getuid?.() === 0) await handle.chown(0, gid).catch(ignoreUnsupported(lenient));
  await handle.chmod(mode).catch(ignoreUnsupported(lenient));
}
/** A folder shared from Windows or macOS may refuse or lack ownership and modes; such folders are already open. */
export const ignoreUnsupported = (lenient: boolean) => (error: NodeJS.ErrnoException): void => {
  if (!lenient || !['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'ENOSYS'].includes(error.code ?? '')) throw error;
};
const createOnly = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** Saves a file the user attached inside the workspace, the one place every model's tools can read. Returns its path. */
export async function saveAttachedFile(workspace: string, name: string, data: AsyncIterable<Uint8Array>, gid: number, bindRoot = process.env.QUOTIENT_BIND_WORKSPACE): Promise<string> {
  if (process.platform !== 'linux') throw new HttpError(503, 'Attached files require Linux');
  const cleaned = [...name.replace(/[/\\\x00-\x1f\x7f]/g, '_')].slice(-60).join('').trim();
  const filename = !cleaned || cleaned === '.' || cleaned === '..' ? 'file' : cleaned;
  const id = randomUUID().slice(0, 8), handles: FileHandle[] = [];
  const inside = bindRoot ? relative(bindRoot, workspace) : '..', lenient = inside !== '..' && !inside.startsWith('../') && !isAbsolute(inside);
  try {
    const root = await open(workspace, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(root);
    if (await realpath(`/proc/self/fd/${root.fd}`) !== workspace) throw new HttpError(403, 'Workspace identity changed');
    const shared = await openFolder(root, folder, gid, false, lenient); handles.push(shared);
    // Keeps attachments out of commits, diffs and checkpoints.
    const ignore = await open(`/proc/self/fd/${shared.fd}/.gitignore`, createOnly, 0o664).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    if (ignore) { handles.push(ignore); await ignore.writeFile('*\n'); await share(ignore, gid, 0o664, lenient); }
    const own = await openFolder(shared, id, gid, true, lenient); handles.push(own);
    try {
      const file = await open(`/proc/self/fd/${own.fd}/${filename}`, createOnly, 0o664); handles.push(file);
      let size = 0;
      for await (const chunk of data) {
        size += chunk.byteLength;
        if (size > attachedFileMaxBytes) throw new HttpError(413, `File exceeds ${attachedFileMaxBytes / 1024 / 1024} MiB`);
        await file.writeFile(chunk);
      }
      await share(file, gid, 0o664, lenient);
    } catch (error) { await rm(`/proc/self/fd/${shared.fd}/${id}`, { recursive: true, force: true }); throw error; }
    return join(workspace, folder, id, filename);
  } finally { for (const handle of handles.reverse()) await handle.close(); }
}
