import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { listBackups, readStatus, verifyArchive } from "./backup.ts";
import { backupIfDue, desktopSettings } from "./desktopBackup.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0))
    await NodeFSP.rm(folder, { recursive: true, force: true });
});

describe("desktop backups", () => {
  it("copies a database in use, keeps 7, and catches up once a day has passed", async () => {
    const baseDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quotient-desktop-"));
    folders.push(baseDir);
    await NodeFSP.mkdir(NodePath.join(baseDir, "userdata/logs"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(baseDir, "userdata/logs/server.log"), "not state");
    const database = new NodeSqlite.DatabaseSync(
      NodePath.join(baseDir, "userdata/statev2.sqlite"),
    );
    database.exec("PRAGMA journal_mode=WAL; CREATE TABLE chats(n); INSERT INTO chats VALUES(1)");
    // As the running server holds it.
    const lock = new NodeSqlite.DatabaseSync(
      NodePath.join(baseDir, "userdata/server-owner.sqlite"),
    );
    lock.exec("BEGIN EXCLUSIVE");
    const log = () => {};
    const directory = desktopSettings(baseDir).directory;
    try {
      expect(await backupIfDue(baseDir, "1.0.0", log)).toBe(true);
      expect((await readStatus(directory)).error).toBeUndefined();
      expect(await backupIfDue(baseDir, "1.0.0", log)).toBe(false);
      for (let day = 1; day <= 8; day++) {
        expect(await backupIfDue(baseDir, "1.0.0", log, Date.now() + day * 86400_000)).toBe(true);
      }
    } finally {
      database.close();
      lock.close();
    }
    const backups = await listBackups(directory);
    expect(backups).toHaveLength(7);
    const manifest = await verifyArchive(
      NodePath.join(directory, backups[0]!.name),
      new Map([["desktop", "/desktop"]]),
    );
    const paths = manifest.entries.map((entry) => entry.path);
    expect(paths).toContain("desktop/userdata/statev2.sqlite");
    expect(paths.some((path) => /logs|server-owner|backups/.test(path))).toBe(false);
  });
});
