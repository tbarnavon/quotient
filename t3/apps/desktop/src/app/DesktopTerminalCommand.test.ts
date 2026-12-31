// oxlint-disable effecttsgo/node-builtin-import -- Runs the command against a real local socket and a stand-in app.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { appEnvironment, runTerminalCommand, startArguments } from "./DesktopTerminalCommand.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- The stand-in app and socket are Unix ones.
const platform = process.platform;
const userId = process.getuid?.();

describe.skipIf(platform === "win32")("quotient", () => {
  let root = "";
  const servers: Array<NodeNet.Server> = [];
  beforeEach(() => {
    root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "quotient-command-")),
    );
    NodeFS.mkdirSync(NodePath.join(root, "my app"));
  });
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  });

  const address = (home = NodePath.join(root, ".quotient", "t3")) => {
    const target = resolveDesktopAppControlAddress({
      stateDir: NodePath.join(home, "userdata"),
      platform,
      tempDir: root,
      userId,
      joinPath: NodePath.join,
    });
    return { address: target.address, directory: target.directory! };
  };

  const listen = (respond: (request: Record<string, unknown>) => unknown) => {
    const requests: Array<Record<string, unknown>> = [];
    const target = address();
    NodeFS.mkdirSync(target.directory, { recursive: true, mode: 0o700 });
    const server = NodeNet.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("data", (chunk) => {
        const request = JSON.parse(chunk.toString());
        requests.push(request);
        socket.end(`${JSON.stringify(respond(request))}\n`);
      });
    });
    servers.push(server);
    return new Promise<typeof requests>((resolve) =>
      server.listen(target.address, () => resolve(requests)),
    );
  };
  const accept = (request: Record<string, unknown>) => ({
    version: 1,
    requestId: request.requestId,
    ok: true,
  });

  /** An app that only notes that it was started. */
  const standIn = (script = "") => {
    const app = NodePath.join(root, "app.sh");
    NodeFS.writeFileSync(app, `#!/bin/sh\necho started >>'${root}/started'\n${script}\n`, {
      mode: 0o755,
    });
    return app;
  };
  const started = () => {
    const file = NodePath.join(root, "started");
    return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "";
  };

  const run = async (args: ReadonlyArray<string>, options: { app?: string; env?: object } = {}) => {
    const out: Array<string> = [];
    const error: Array<string> = [];
    const code = await runTerminalCommand({
      args,
      app: options.app ?? standIn(),
      version: "1.2.3",
      env: { PATH: process.env.PATH, ...options.env },
      cwd: root,
      home: root,
      tempDir: root,
      platform,
      userId,
      startTimeoutMs: 1_500,
      out: (text) => out.push(text),
      error: (text) => error.push(text),
    });
    return { code, out: out.join("\n"), error: error.join("\n") };
  };

  it("answers --help and --version without the app", async () => {
    expect(await run(["--version"])).toEqual({ code: 0, out: "1.2.3", error: "" });
    expect((await run(["--help"])).out).toContain("Usage: quotient [folder]");
    expect(started()).toBe("");
  });

  it("refuses what it does not know", async () => {
    expect(await run(["--port", "1"])).toMatchObject({ code: 2, out: "" });
    expect((await run(["-x"])).error).toContain("Unknown option: -x");
    expect(await run(["one", "two"])).toMatchObject({ code: 2 });
    expect(await run(["missing"])).toMatchObject({ code: 1, error: "missing is not a folder." });
    expect((await run([], { env: { SSH_TTY: "/dev/pts/1" } })).error).toContain("over SSH");
    expect(started()).toBe("");
  });

  it("opens a folder in the running app without starting another", async () => {
    const requests = await listen(accept);
    const folder = NodePath.join(root, "my app");
    expect(await run(["./my app/"])).toEqual({
      code: 0,
      out: `Opened ${folder} in Quotient.`,
      error: "",
    });
    expect(requests).toMatchObject([
      { version: 1, type: "open-workspace", workspaceRoot: folder, platform },
    ]);
    expect(started()).toBe("");
  });

  it("starts the app again to bring a running one to the front", async () => {
    const requests = await listen(accept);
    expect(await run([])).toMatchObject({ code: 0, error: "" });
    await expect.poll(started).toBe("started\n");
    expect(requests).toEqual([]);
  });

  it("passes on why the app refused a folder", async () => {
    await listen((request) => ({
      version: 1,
      requestId: request.requestId,
      ok: false,
      code: "invalid-request",
      message: "Projects must be in /home/me/Quotient.",
    }));
    expect(await run(["my app"])).toEqual({
      code: 1,
      out: "",
      error: "Projects must be in /home/me/Quotient.",
    });
  });

  it("starts the app, waits for its socket and sends the request once", async () => {
    // A crashed app leaves its socket file behind.
    const target = address();
    NodeFS.mkdirSync(target.directory, { recursive: true, mode: 0o700 });
    const server = NodePath.join(root, "server.cjs");
    NodeFS.writeFileSync(
      server,
      `const fs = require("node:fs");
       fs.rmSync(${JSON.stringify(target.address)}, { force: true });
       require("node:net").createServer((socket) => socket.on("error", () => {}).on("data", (chunk) => {
         fs.appendFileSync(${JSON.stringify(NodePath.join(root, "requests"))}, chunk);
         socket.end(JSON.stringify({ requestId: JSON.parse(chunk).requestId, ok: true }) + "\\n");
         setTimeout(() => process.exit(), 50);
       })).listen(${JSON.stringify(target.address)});
       setTimeout(() => process.exit(), 5000);`,
    );
    NodeChildProcess.spawnSync(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(target.address)}, () => process.kill(process.pid, "SIGKILL"))`,
    ]);
    expect(NodeFS.existsSync(target.address)).toBe(true);
    const app = standIn(`sleep 0.3; exec '${process.execPath}' '${server}'`);
    expect(await run(["my app"], { app })).toMatchObject({ code: 0, error: "Starting Quotient…" });
    const sent = NodeFS.readFileSync(NodePath.join(root, "requests"), "utf8").trim().split("\n");
    expect(sent).toHaveLength(1);
    expect(started()).toBe("started\n");
  });

  it("says so when the app does not start", async () => {
    const failed = await run(["my app"], { app: standIn("exit 1") });
    expect(failed.code).toBe(1);
    expect(failed.error).toContain("could not be started");
    expect((await run([], { app: NodePath.join(root, "gone") })).error).toContain(
      "could not be started",
    );
    expect((await run(["my app"])).error).toContain("did not start in time");
  });

  it("does not use a socket folder others can write to", async () => {
    await listen(accept);
    NodeFS.chmodSync(address().directory, 0o777);
    expect(await run(["my app"])).toMatchObject({ code: 1 });
    expect(started()).toBe("");
  });
});

describe("starting the app", () => {
  it("drops the command's own mode and AppImage mount from the app's environment", () => {
    const mounted = {
      ELECTRON_RUN_AS_NODE: "1",
      QUOTIENT_APP: "/apps/Quotient.AppImage",
      APPIMAGE: "/apps/Quotient.AppImage",
      APPDIR: "/tmp/.mount_Q",
      OWD: "/home/me",
      PATH: "/tmp/.mount_Q:/tmp/.mount_Q/usr/sbin:/usr/bin",
      LD_LIBRARY_PATH: "/tmp/.mount_Q/usr/lib",
      LANG: "fr_FR.UTF-8",
    };
    expect(appEnvironment(mounted)).toEqual({ PATH: "/usr/bin", LANG: "fr_FR.UTF-8" });
    // A terminal that is itself an AppImage is not ours to clean up.
    const foreign = { APPIMAGE: "/apps/Terminal.AppImage", APPDIR: "/tmp/.mount_T", PATH: "/bin" };
    expect(appEnvironment({ ...foreign, QUOTIENT_APP: "/opt/Quotient/quotient" })).toEqual(foreign);
  });

  it("goes through the bundle on macOS", () => {
    const app = "/Applications/Quotient (Beta).app/Contents/MacOS/Quotient (Beta)";
    const bundle = "/Applications/Quotient (Beta).app";
    expect(startArguments(app, "darwin", undefined)).toEqual(["/usr/bin/open", bundle]);
    expect(startArguments(app, "darwin", "/x")).toEqual([
      "/usr/bin/open",
      "--env",
      "T3CODE_HOME=/x",
      bundle,
    ]);
    expect(startArguments("/opt/Quotient/quotient", "linux", "/x")).toEqual([
      "/opt/Quotient/quotient",
    ]);
  });

  it("repairs the quote cmd leaves at the end of a folder", async () => {
    const error: Array<string> = [];
    await runTerminalCommand({
      args: ['C:\\missing folder"'],
      app: "",
      version: "",
      env: {},
      cwd: "/",
      home: "/",
      tempDir: "/",
      platform: "win32",
      userId: undefined,
      out: () => undefined,
      error: (text) => error.push(text),
    });
    expect(error).toEqual(["C:\\missing folder is not a folder."]);
  });
});
