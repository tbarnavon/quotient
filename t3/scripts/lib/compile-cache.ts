// oxlint-disable effecttsgo/node-builtin-import -- The desktop and CLI enable caching before importing Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const maxIdleMs = 14 * 24 * 60 * 60 * 1_000;
const engineDirectory = /^v\d+\.\d+\.\d+-\w+-[a-f0-9]+(?:-\d+)?$/;

async function pruneEngines(directory: string, active: string, now: Date) {
  const cutoff = now.getTime() - maxIdleMs;
  const names = await NodeFSP.readdir(directory).catch(() => []);
  for (const name of names) {
    if (!engineDirectory.test(name)) continue;
    const candidate = NodePath.join(directory, name);
    try {
      const stat = await NodeFSP.lstat(candidate);
      if (!stat.isDirectory()) continue;
      if (candidate === active) {
        // Cache hits leave the directory mtime unchanged.
        await NodeFSP.utimes(active, now, now);
      } else if (stat.mtimeMs < cutoff) {
        await NodeFSP.rm(candidate, { recursive: true, force: true });
      }
    } catch {
      // Another launch may have removed this cache.
    }
  }
}

async function maintainCompileCache(root: string, active: string) {
  if (!(await NodeFSP.lstat(root)).isDirectory()) return;
  // oxlint-disable-next-line effecttsgo/global-date -- The Effect clock isn't available during bootstrap.
  return pruneEngines(root, active, new Date());
}

export function enableRuntimeCompileCache(root: string) {
  const result = NodeModule.enableCompileCache(root);
  const active = NodeModule.getCompileCacheDir();
  // NODE_COMPILE_CACHE can enable this directory or an unrelated one before startup.
  if (
    active &&
    !process.env.APPIMAGE &&
    NodePath.dirname(active) === NodePath.resolve(root)
  ) {
    void maintainCompileCache(NodePath.resolve(root), active).catch(() => {});
  }
  return result.status === NodeModule.constants.compileCacheStatus.ENABLED ? active : undefined;
}
