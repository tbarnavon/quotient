// oxlint-disable effecttsgo/node-builtin-import -- Runs the rendered launcher in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Option from "effect/Option";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { type CliShimTarget, renderCliShim } from "./DesktopCliShim.ts";

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const tempRoot = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-shim-"));
  directories.push(root);
  return root;
};

const writeExecutable = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode: 0o755 });
};

const writeShim = (root: string, target: CliShimTarget, t3Home = Option.none<string>()) => {
  const shim = NodePath.join(root, "bin", "quotient");
  writeExecutable(shim, renderCliShim({ target, t3Home }));
  return shim;
};

const run = (shim: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
  NodeChildProcess.spawnSync(shim, args, {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });

const REPORTER =
  '#!/bin/sh\necho "node=$ELECTRON_RUN_AS_NODE app=$QUOTIENT_APP home=$T3CODE_HOME"\nprintf "%s\\n" "$@"\nexit 3\n';

describe("renderCliShim", () => {
  it("keeps the app's own T3 home, unless one is set", () => {
    const root = tempRoot();
    const app = NodePath.join(root, "app");
    writeExecutable(app, REPORTER);
    const target = { kind: "direct", executable: app, entry: "/command.cjs" } as const;
    expect(run(writeShim(root, target), []).stdout).toContain("home=\n");
    const shim = writeShim(root, target, Option.some(`${root}/it's home`));
    expect(run(shim, []).stdout).toContain(`home=${root}/it's home`);
    expect(run(shim, [], { T3CODE_HOME: "/elsewhere" }).stdout).toContain("home=/elsewhere");
  });

  it("runs an installed app's command and reports a removed app", () => {
    const root = tempRoot();
    const executable = NodePath.join(root, "opt", "Quotient", "quotient");
    writeExecutable(executable, REPORTER);
    const entry = "/opt/Quotient's/app.asar/command.cjs";
    const shim = writeShim(root, { kind: "direct", executable, entry });
    const result = run(shim, ["my folder", "--help"]);
    expect(result.status).toBe(3);
    expect(result.stdout.split("\n")).toEqual([
      `node=1 app=${executable} home=`,
      entry,
      "my folder",
      "--help",
      "",
    ]);
    NodeFS.rmSync(executable);
    const removed = run(shim, []);
    expect(removed.status).toBe(127);
    expect(removed.stderr).toContain("moved or been removed");
  });

  // The stand-in does what electron-builder's AppRun does: it puts --no-sandbox, which Node
  // refuses, in front unless the arguments have one.
  it("runs the command inside the AppImage in a single mount", () => {
    const root = tempRoot();
    const mount = NodePath.join(root, "mount");
    const entry = "resources/app.asar/apps/desktop/dist-electron/quotientCommand.cjs";
    writeExecutable(
      NodePath.join(mount, entry),
      "console.log(JSON.stringify([process.argv.slice(2), process.env.QUOTIENT_APP])); process.exitCode = 4;",
    );
    NodeFS.copyFileSync(process.execPath, NodePath.join(mount, "quotient"));
    const appImage = NodePath.join(root, "Quotient (1).AppImage");
    writeExecutable(
      appImage,
      [
        "#!/usr/bin/env bash",
        "sandbox=(--no-sandbox)",
        'for arg in "$@"; do [ "$arg" != --no-sandbox ] || sandbox=(); done',
        `echo mounted >>'${root}/mounts'`,
        `exec '${mount}/quotient' "\${sandbox[@]}" "$@"`,
        "",
      ].join("\n"),
    );
    const shim = writeShim(root, { kind: "appimage", appImage });
    const result = run(shim, ["a folder", "--version"]);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual([["a folder", "--version"], appImage]);
    expect(result.status).toBe(4);
    expect(NodeFS.readFileSync(NodePath.join(root, "mounts"), "utf8")).toBe("mounted\n");
  });

  it("writes a Windows launcher that keeps cmd from reinterpreting paths", () => {
    const executable = "C:\\Program Files (x86)\\R&whoami&X 100%\\!CHANNEL!\\Quotient.exe";
    const render = (t3Home: Option.Option<string>) =>
      renderCliShim({
        target: { kind: "windows", executable, entry: "C:\\Apps\\app.asar\\command.cjs" },
        t3Home,
      }).split("\r\n");
    const lines = render(Option.some("C:\\Users\\José\\100%"));
    expect(lines).toContain("setlocal EnableExtensions DisableDelayedExpansion");
    expect(lines).toContain("chcp 65001 >nul");
    expect(lines).toContain(
      'if exist "C:\\Program Files (x86)\\R&whoami&X 100%%\\!CHANNEL!\\Quotient.exe" goto run',
    );
    const bare = lines.filter(
      (line) => line.includes("whoami") && !/"[^"]*whoami[^"]*"/.test(line),
    );
    expect(bare).toEqual([]);
    expect(lines).toContain(
      'if not defined T3CODE_HOME set "T3CODE_HOME=C:\\Users\\José\\100%%"',
    );
    expect(render(Option.none()).join("\n")).not.toMatch(/T3CODE_HOME|chcp/);
  });
});
