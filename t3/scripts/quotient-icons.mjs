import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import sharp from "sharp";
import { BRAND_ASSET_PATHS } from "./lib/brand-assets.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const svg = await NodeFSP.readFile(NodePath.resolve(root, "assets/quotient.svg"));
for (const path of new Set([...Object.values(BRAND_ASSET_PATHS), "assets/quotient.png"])) {
  if (path.endsWith(".png")) {
    const size = Number(/(16|32|180|192|512)(?:x\d+)?\.png$/.exec(path)?.[1] ?? 1024);
    await sharp(svg).resize(size, size).png().toFile(NodePath.resolve(root, path));
  }
  if (path.endsWith(".ico")) {
    const png = await sharp(svg).resize(256, 256).png().toBuffer();
    const header = Buffer.alloc(22);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(1, 4);
    header.writeUInt16LE(1, 10);
    header.writeUInt16LE(32, 12);
    header.writeUInt32LE(png.length, 14);
    header.writeUInt32LE(22, 18);
    await NodeFSP.writeFile(NodePath.resolve(root, path), Buffer.concat([header, png]));
  }
}
const mark = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 80 80"><path d="M32 6a24 24 0 1 0 0 48 24 24 0 0 0 0-48Zm0 10a14 14 0 1 1 0 28 14 14 0 0 1 0-28Zm4 20 22 22-7 7-22-22Z" transform="translate(8 8)" fill="white" fill-rule="evenodd"/></svg>',
);
await sharp(mark)
  .png()
  .toFile(NodePath.resolve(root, "apps/mobile/assets/android-notification-icon.png"));
