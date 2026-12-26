// Runs the desktop backups beside the main process, which must not stall while a database is copied.
import * as NodeWorkerThreads from "node:worker_threads";

import { backupIfDue } from "./desktopBackup.ts";

const { baseDir, version } = NodeWorkerThreads.workerData as { baseDir: string; version: string };
const log = (message: string) => console.log(`[desktop-backup] ${message}`);
let busy = false;
const check = async () => {
  if (busy) return;
  busy = true;
  try {
    await backupIfDue(baseDir, version, log);
  } catch (error) {
    log(`Backup could not run: ${(error as Error).message}`);
  } finally {
    busy = false;
  }
};
// Not at the very start, when the server is opening its database. A wall clock check, so sleep counts too.
setTimeout(() => void check(), 60_000);
setInterval(() => void check(), 5 * 60_000);
