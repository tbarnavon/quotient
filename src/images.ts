import { constants } from 'node:fs';
import { open, readdir, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { modelKeyOf, modelKeyString, type ModelCheatSheet } from './cheat-sheet.js';
import type { Model } from './config.js';
import { HttpError } from './http.js';
import { imageLimits, type PromptImage, type Provider } from './types.js';

export const generatedImageMaxBytes = 16 * 1024 * 1024;
export const imageInstructions = 'You make one image. Call your built-in image generation tool exactly once, for the request below, wait until it is finished, then answer with one short sentence. Attached images are what the request refers to: edit them or use them as references, as it says. Do nothing else. If the image cannot be made, say why in one sentence.';
const extensions: Record<PromptImage['mimeType'], string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

export function readsImages(providers: Record<string, Provider>, cheatSheet: ModelCheatSheet, model: Pick<Model, 'provider' | 'model'>): boolean {
  const key = modelKeyOf(model);
  return Boolean(providers[model.provider]?.capabilities.image) && cheatSheet.promptContext([key], null).get(modelKeyString(key))?.vision !== false;
}
/** The attached images a worker does not have yet, as far as its session can take more; `over` counts the rest. */
export function newImages(held: readonly PromptImage[], attached: readonly PromptImage[]): { images: PromptImage[]; over: number } {
  const known = new Set(held.map(image => image.data)), images: PromptImage[] = [];
  let count = held.length, size = held.reduce((sum, image) => sum + image.data.length, 0), over = 0;
  for (const image of attached) {
    if (known.has(image.data)) continue;
    known.add(image.data);
    if (count >= imageLimits.count || size + image.data.length > imageLimits.total) { over++; continue; }
    count++; size += image.data.length; images.push(image);
  }
  return { images, over };
}
/** The type its first bytes show, whatever the file is called. */
export function imageType(data: Buffer): PromptImage['mimeType'] | undefined {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (/^GIF8[79]a/.test(data.toString('latin1', 0, 6))) return 'image/gif';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}
/** `path` with the extension its content calls for. */
export function imageName(path: string, data: Buffer): string {
  const type = imageType(data);
  if (!type) throw new HttpError(502, 'The model saved something that is not an image');
  const current = /\.(png|jpe?g|gif|webp)$/i.exec(path)?.[1]!.toLowerCase().replace('jpeg', 'jpg');
  return current === extensions[type] ? path : `${path.replace(/\.(png|jpe?g|gif|webp)$/i, '')}.${extensions[type]}`;
}
/** Reads a regular file that really lies in `folder`, whatever links the path goes through. */
async function readInside(folder: string, path: string, limit: number): Promise<{ data: Buffer; modified: number }> {
  const canonical = await realpath(path);
  const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const inside = relative(folder, await realpath(`/proc/self/fd/${file.fd}`));
    if (!inside || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) throw new HttpError(403, 'Image is outside its folder');
    const stat = await file.stat();
    if (!stat.isFile()) throw new HttpError(400, 'Image must be a regular file');
    if (stat.size > limit) throw new HttpError(413, `Image exceeds ${Math.floor(limit / 1024 / 1024 * 10) / 10} MiB`);
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(data, 0, stat.size, 0);
    if (bytesRead !== stat.size) throw new HttpError(409, 'Image changed while being read');
    return { data, modified: stat.mtimeMs };
  } finally { await file.close(); }
}
export async function readWorkspaceImage(workspace: string, path: string): Promise<PromptImage> {
  const { data } = await readInside(workspace, resolve(workspace, path), Math.floor(imageLimits.each / 4) * 3)
    .catch((error: NodeJS.ErrnoException) => { throw error.code === 'ENOENT' ? new HttpError(404, `No such image: ${path}`) : error; });
  const mimeType = imageType(data);
  if (!mimeType) throw new HttpError(400, `Not a PNG, JPEG, GIF or WebP image: ${path}`);
  return { mimeType, data: data.toString('base64') };
}

const generated = (home: string) => join(home, '.codex', 'generated_images');
export const clearGeneratedImages = (home: string): Promise<void> => rm(generated(home), { recursive: true, force: true });
/** Codex has no option for where images go: it saves them in its home, in a folder per session. Returns the last one. */
export async function readGeneratedImage(home: string): Promise<Buffer | undefined> {
  let folder: string;
  try { folder = await realpath(generated(home)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (folder !== join(await realpath(home), '.codex', 'generated_images')) throw new Error('Unsafe generated image folder');
  let last: { data: Buffer; modified: number } | undefined;
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(png|jpe?g|webp)$/i.test(entry.name)) continue;
    const image = await readInside(folder, join(entry.parentPath, entry.name), generatedImageMaxBytes);
    if (!last || image.modified >= last.modified) last = image;
  }
  return last?.data;
}
