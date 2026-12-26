// The desktop app's own backups (docs/19-backup.md): the data folder of its server, once a day, keeping 7.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { backupDue, readStatus, runBackup, type Settings, type Volume } from "./backup.ts";

/** Rebuilt or downloaded again when missing, project checkouts, and the running server's lock. */
const excluded = [
  "backups",
  "caches",
  "runtime",
  "tools",
  "worktrees",
  ...["userdata", "dev"].flatMap((state) =>
    [
      "logs",
      "speech",
      "server-browser",
      "antigravity-tmp",
      "docker-local/stacks",
      // Held locked for as long as the server runs, and worth nothing without it.
      "server-owner.sqlite",
      "server-owner.sqlite-journal",
      "server-owner.sqlite-wal",
      "server-owner.sqlite-shm",
    ].map((name) => `${state}/${name}`),
  ),
];

export const desktopVolumes = (baseDir: string): Volume[] => [
  { name: "desktop", path: baseDir, exclude: excluded, critical: true },
];

export const desktopSettings = (baseDir: string): Settings => ({
  enabled: true,
  directory: NodePath.join(baseDir, "backups"),
  intervalHours: 24,
  keep: 7,
});

/**
 * Backs up when one is due, which after the computer was off is at once. Returns whether it tried, so the caller
 * only has to ask now and then.
 */
export async function backupIfDue(
  baseDir: string,
  version: string,
  log: (message: string) => void,
  now = Date.now(),
): Promise<boolean> {
  const settings = desktopSettings(baseDir);
  if (backupDue(await readStatus(settings.directory), settings) > now) return false;
  // A fresh installation has no data folder yet.
  await NodeFSP.mkdir(settings.directory, { recursive: true, mode: 0o700 });
  await runBackup(settings, desktopVolumes(baseDir), log, version);
  return true;
}
