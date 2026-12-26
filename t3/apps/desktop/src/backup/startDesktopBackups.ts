import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

/** A failure here never stops the app; the next start tries again. */
export function startDesktopBackups(baseDir: string, version: string): void {
  try {
    const worker = new NodeWorkerThreads.Worker(
      NodePath.join(__dirname, "backup", "DesktopBackupWorker.cjs"),
      { workerData: { baseDir, version } },
    );
    worker.on("error", (error) => console.error(`[desktop-backup] ${String(error)}`));
    worker.unref();
  } catch (error) {
    console.error(`[desktop-backup] ${String(error)}`);
  }
}
