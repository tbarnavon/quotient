// oxlint-disable effecttsgo/node-builtin-import -- Resolves real folders and links.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { DesktopAppActivationRequest } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  type LocalEnvironmentStatus,
  mapActivationRequest,
  projectPath,
} from "./DesktopActivationFolder.ts";

describe("projectPath", () => {
  it("maps Windows folders with any case and separators", () => {
    const map = (folder: string) =>
      projectPath({ projects: "C:\\Users\\Me\\Quotient", folder, path: NodePath.win32 });
    expect(map("C:\\Users\\Me\\Quotient\\My App\\src")).toBe("/projects/My App/src");
    expect(map("c:/users/me/QUOTIENT/App")).toBe("/projects/App");
    expect(map("C:\\Users\\Me\\Quotient")).toBeNull();
    expect(map("C:\\Users\\Me\\Quotient\\App\\..\\..\\Other")).toBeNull();
    expect(map("C:\\Users\\Me\\Quotient2\\App")).toBeNull();
    expect(map("D:\\Users\\Me\\Quotient\\App")).toBeNull();
    expect(map("\\\\server\\share\\App")).toBeNull();
  });

  it("maps Unix folders, also those with dots or backslashes in their names", () => {
    const map = (folder: string) =>
      projectPath({ projects: "/home/me/Quotient", folder, path: NodePath.posix });
    expect(map("/home/me/Quotient/app")).toBe("/projects/app");
    expect(map("/home/me/Quotient/..app\\x")).toBe("/projects/..app\\x");
    expect(map("/home/me/Other")).toBeNull();
    expect(map("/home/me")).toBeNull();
  });
});

describe("mapActivationRequest", () => {
  let root = "";
  beforeEach(async () => {
    root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quotient-folder-")),
    );
    await NodeFSP.mkdir(NodePath.join(root, "Quotient", "app"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(root, "outside"));
  });
  afterEach(() => NodeFSP.rm(root, { recursive: true, force: true }));

  const ready: LocalEnvironmentStatus = { enabled: true, ready: true, phase: "ready", failure: "" };
  const map = (
    folder: string,
    status: () => LocalEnvironmentStatus = () => ready,
    options: { startTimeoutMs?: number; signal?: AbortSignal } = {},
  ) => {
    const request: DesktopAppActivationRequest = {
      version: 1,
      requestId: "request-1",
      type: "open-workspace",
      workspaceRoot: NodePath.join(root, folder),
      platform: "win32",
    };
    return mapActivationRequest(request, {
      configFile: NodePath.join(root, "config.json"),
      defaultProjects: NodePath.join(root, "Quotient"),
      status: async () => status(),
      signal: options.signal ?? new AbortController().signal,
      startTimeoutMs: options.startTimeoutMs ?? 60_000,
    });
  };

  it("opens a folder by its path in the local environment", async () => {
    expect(await map("Quotient/app")).toMatchObject({
      requestId: "request-1",
      workspaceRoot: "/projects/app",
      platform: "linux",
    });
  });

  it("follows links into and out of the projects folder", async () => {
    await NodeFSP.symlink(NodePath.join(root, "Quotient", "app"), NodePath.join(root, "link"));
    await NodeFSP.symlink(NodePath.join(root, "outside"), NodePath.join(root, "Quotient", "out"));
    expect(await map("link")).toMatchObject({ workspaceRoot: "/projects/app" });
    expect(await map("Quotient/out")).toMatchObject({ ok: false, code: "invalid-request" });

    await NodeFSP.symlink(NodePath.join(root, "Quotient"), NodePath.join(root, "projects-link"));
    await NodeFSP.writeFile(
      NodePath.join(root, "config.json"),
      JSON.stringify({ folder: NodePath.join(root, "projects-link") }),
    );
    expect(await map("Quotient/app")).toMatchObject({ workspaceRoot: "/projects/app" });
  });

  it("names the chosen projects folder when it refuses a folder", async () => {
    const chosen = NodePath.join(root, "outside");
    await NodeFSP.writeFile(NodePath.join(root, "config.json"), JSON.stringify({ folder: chosen }));
    const refused = await map("Quotient/app");
    expect(refused).toMatchObject({ ok: false, code: "invalid-request" });
    expect("message" in refused && refused.message).toContain(`Projects must be in ${chosen}.`);
    expect(await map("outside")).toMatchObject({ ok: false, code: "invalid-request" });
    expect(await map("missing")).toMatchObject({ ok: false, code: "invalid-request" });
  });

  it("says where projects belong when the local environment is off or failed", async () => {
    for (const status of [
      { enabled: false, ready: false, phase: "off", failure: "" },
      { enabled: true, ready: false, phase: "off", failure: "daemon" },
    ]) {
      const off = await map("Quotient/app", () => status);
      expect(off).toMatchObject({ ok: false, code: "environment-unavailable" });
      expect("message" in off && off.message).toContain(NodePath.join(root, "Quotient"));
    }
  });

  it("waits while the local environment starts, but not for ever or for a stopped command", async () => {
    const starting = { enabled: true, ready: false, phase: "off", failure: "" };
    let calls = 0;
    expect(await map("Quotient/app", () => (++calls > 1 ? ready : starting))).toMatchObject({
      workspaceRoot: "/projects/app",
    });
    expect(await map("Quotient/app", () => starting, { startTimeoutMs: 0 })).toMatchObject({
      code: "environment-unavailable",
    });
    await expect(
      map("Quotient/app", () => starting, { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
  });
});
