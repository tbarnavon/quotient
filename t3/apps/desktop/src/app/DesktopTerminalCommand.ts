// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The terminal waits for this small script, so it runs on Node alone, without the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import {
  MACOS_SOCKET_RECLAIM_INTERVAL_MS,
  resolveDesktopAppControlAddress,
  type DesktopAppControlAddress,
} from "@t3tools/shared/desktopAppControl";

const HELP = `Usage: quotient [folder]

Opens the Quotient app, or brings it to the front. With a folder, opens that
folder as a project.

Options:
  --help     Show this help
  --version  Show the version`;

const RETRY_MS = 200;
const START_TIMEOUT_MS = 60_000;
// The app itself waits up to two and a half minutes for its local environment and window.
const RESPONSE_TIMEOUT_MS = 180_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface TerminalCommandInput {
  readonly args: ReadonlyArray<string>;
  /** The app to start: its executable, or the AppImage file. */
  readonly app: string;
  readonly version: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly home: string;
  readonly tempDir: string;
  readonly platform: NodeJS.Platform;
  readonly userId: number | undefined;
  readonly startTimeoutMs?: number;
  readonly out: (text: string) => void;
  readonly error: (text: string) => void;
}

class CommandError extends Error {}

/** An AppImage's own variables point into a mount that ends with this command. */
export function appEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { ELECTRON_RUN_AS_NODE: _node, QUOTIENT_APP: app, ...rest } = env;
  const mount = rest.APPDIR;
  if (!mount || rest.APPIMAGE === undefined || rest.APPIMAGE !== app) return rest;
  for (const name of ["APPIMAGE", "APPDIR", "ARGV0", "OWD"]) delete rest[name];
  for (const name of ["PATH", "XDG_DATA_DIRS", "LD_LIBRARY_PATH", "GSETTINGS_SCHEMA_DIR"]) {
    const kept = (rest[name] ?? "")
      .split(":")
      .filter((entry) => entry !== "" && entry !== mount && !entry.startsWith(`${mount}/`));
    if (kept.length > 0) rest[name] = kept.join(":");
    else delete rest[name];
  }
  return rest;
}

/** macOS starts or activates an app through its bundle; elsewhere the running app takes over. */
export function startArguments(
  app: string,
  platform: NodeJS.Platform,
  configuredHome: string | undefined,
): readonly [string, ...string[]] {
  const bundle = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(app)?.[1];
  if (platform !== "darwin" || bundle === undefined) return [app];
  // `open` does not pass this command's environment on.
  const home = configuredHome === undefined ? [] : ["--env", `T3CODE_HOME=${configuredHome}`];
  return ["/usr/bin/open", ...home, bundle];
}

function startApp(input: TerminalCommandInput, configuredHome: string | undefined) {
  const [command, ...args] = startArguments(input.app, input.platform, configuredHome);
  let failed = false;
  const child = NodeChildProcess.spawn(command, args, {
    cwd: input.home,
    detached: true,
    env: appEnvironment(input.env),
    stdio: "ignore",
  });
  child.once("error", () => (failed = true));
  // A second copy hands over to the running app and exits normally.
  child.once("exit", (code) => (failed ||= code !== 0));
  child.unref();
  return () => failed;
}

/** Nothing listens yet, as opposed to a socket that must not be trusted. */
const isNotRunning = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ECONNREFUSED");

async function connect(address: DesktopAppControlAddress, userId: number | undefined) {
  if (address.directory !== null) {
    const stat = await NodeFSP.lstat(address.directory);
    if (!stat.isDirectory() || stat.uid !== userId || (stat.mode & 0o077) !== 0) {
      throw new CommandError(`${address.directory} is not private to you, so it was not used.`);
    }
  }
  return new Promise<NodeNet.Socket>((resolve, reject) => {
    const socket = NodeNet.createConnection(address.address);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
  });
}

function request(socket: NodeNet.Socket, workspaceRoot: string, platform: NodeJS.Platform) {
  const requestId = NodeCrypto.randomUUID();
  return new Promise<string | undefined>((resolve, reject) => {
    const fail = (message: string) => () => reject(new CommandError(message));
    const timeout = setTimeout(fail("Quotient did not answer in time."), RESPONSE_TIMEOUT_MS);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", fail("Lost the connection to Quotient."));
    socket.on("close", () => clearTimeout(timeout));
    socket.on("end", fail("Quotient closed before it opened the folder."));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        if (buffer.length > MAX_RESPONSE_BYTES) fail("Quotient sent an unexpected answer.")();
        return;
      }
      try {
        const response = JSON.parse(buffer.slice(0, newline));
        if (response.requestId !== requestId || typeof response.ok !== "boolean") throw new Error();
        resolve(response.ok ? undefined : String(response.message));
      } catch {
        fail("Quotient sent an unexpected answer.")();
      }
    });
    socket.write(
      `${JSON.stringify({ version: 1, requestId, type: "open-workspace", workspaceRoot, platform })}\n`,
    );
  }).finally(() => socket.destroy());
}

async function open(input: TerminalCommandInput, folder: string | undefined) {
  if (input.env.SSH_CONNECTION || input.env.SSH_TTY) {
    throw new CommandError(
      "`quotient` opens the app on the computer it runs on, so it does not work over SSH.",
    );
  }
  let workspaceRoot: string | undefined;
  if (folder !== undefined) {
    workspaceRoot = NodePath.resolve(input.cwd, folder);
    const stat = await NodeFSP.stat(workspaceRoot).catch(() => undefined);
    if (folder === "" || !stat?.isDirectory()) {
      throw new CommandError(`${folder || '""'} is not a folder.`);
    }
  }

  const configuredHome = input.env.T3CODE_HOME?.trim() || undefined;
  const baseDir = configuredHome ?? NodePath.join(input.home, ".quotient", "t3");
  const address = resolveDesktopAppControlAddress({
    // As in DesktopAppActivation.ts, or the two would use different sockets.
    stateDir: NodePath.resolve(NodePath.join(baseDir, "userdata")),
    platform: input.platform,
    tempDir: input.tempDir,
    userId: input.userId,
    joinPath: NodePath.join,
  });
  const tryConnect = () =>
    connect(address, input.userId).catch((error: unknown) => {
      if (isNotRunning(error)) return undefined;
      throw error;
    });

  let socket = await tryConnect();
  if (socket === undefined && input.platform === "darwin") {
    // A running app puts back a socket that macOS cleaned up, but only looks every second.
    await NodeTimersPromises.setTimeout(MACOS_SOCKET_RECLAIM_INTERVAL_MS + RETRY_MS);
    socket = await tryConnect();
  }
  if (workspaceRoot === undefined || socket === undefined) {
    if (socket === undefined) input.error("Starting Quotient…");
    const failed = startApp(input, configuredHome);
    const deadline = performance.now() + (input.startTimeoutMs ?? START_TIMEOUT_MS);
    while (socket === undefined) {
      if (failed()) throw new CommandError(`Quotient could not be started (${input.app}).`);
      if (performance.now() > deadline) {
        throw new CommandError("Quotient did not start in time. Open the app and try again.");
      }
      await NodeTimersPromises.setTimeout(RETRY_MS);
      socket = await tryConnect();
    }
  }
  if (workspaceRoot === undefined) {
    socket.destroy();
    return;
  }
  const problem = await request(socket, workspaceRoot, input.platform);
  if (problem !== undefined) throw new CommandError(problem);
  input.out(`Opened ${workspaceRoot} in Quotient.`);
}

/** Runs the `quotient` terminal command and returns its exit code. */
export async function runTerminalCommand(input: TerminalCommandInput): Promise<number> {
  // cmd turns "C:\My folder\" into a path that ends with the quote.
  const args =
    input.platform === "win32" ? input.args.map((arg) => arg.replace(/"$/, "")) : input.args;
  const options = args.filter((arg) => arg.startsWith("-"));
  const unknown = options.find((option) => option !== "--help" && option !== "--version");
  if (unknown !== undefined || args.length > 1) {
    const problem = unknown === undefined ? "Give one folder." : `Unknown option: ${unknown}`;
    input.error(`${problem}\nRun \`quotient --help\` for help.`);
    return 2;
  }
  if (options.length > 0) {
    input.out(options[0] === "--help" ? HELP : input.version);
    return 0;
  }
  try {
    await open(input, args[0]);
    return 0;
  } catch (error) {
    input.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
