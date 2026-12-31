import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Random from "effect/Random";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-cli-shim");

export const MARKER = "Written by Quotient: opens the desktop app.";
/** In the `t3` launcher of versions that ran the app's bundled server. */
export const OLD_MARKER = "Written by Quotient: runs the desktop app's bundled t3 CLI.";

const COMMAND_ENTRY = "apps/desktop/dist-electron/quotientCommand.cjs";

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
/** cmd.exe expands `%` even inside quotes; Windows paths cannot contain `"`. */
const cmdText = (value: string) => value.replaceAll("%", "%%");
const cmdWord = (value: string) => `"${cmdText(value)}"`;

const MOVED = "Quotient has moved or been removed. Open the app once to update this command.";

export type CliShimTarget =
  | { readonly kind: "appimage"; readonly appImage: string }
  | { readonly kind: "direct"; readonly executable: string; readonly entry: string }
  | { readonly kind: "windows"; readonly executable: string; readonly entry: string };

// Each AppImage run has its own mount, so Node finds the script beside the executable. AppRun puts
// `--no-sandbox` first where user namespaces are off, which Node refuses, unless it finds one
// already: the launcher adds it last and this removes it.
const APPIMAGE_SCRIPT = [
  "process.argv.pop()",
  'process.argv.splice(1,0,"quotient")',
  'const p=require("node:path")',
  `require(p.join(p.dirname(process.execPath),"resources/app.asar/${COMMAND_ENTRY}"))`,
].join(";");

export const renderCliShim = (input: {
  readonly target: CliShimTarget;
  /** The app's own T3CODE_HOME, so the command finds and starts the same app. */
  readonly t3Home: Option.Option<string>;
}) => {
  const { target } = input;
  const t3Home = Option.getOrUndefined(input.t3Home);
  if (target.kind === "windows") {
    const utf8 = [target.executable, target.entry, t3Home ?? ""].some((value) =>
      [...value].some((character) => character.codePointAt(0)! > 0x7f),
    );
    const restore = utf8 ? ["chcp %quotient_codepage% >nul"] : [];
    return [
      "@echo off",
      `rem ${MARKER}`,
      // Delayed expansion would rewrite `!name!` in paths and arguments.
      "setlocal EnableExtensions DisableDelayedExpansion",
      // Ctrl-C skips codepage restoration, so switch to UTF-8 only for non-ASCII install paths.
      ...(utf8
        ? [
            `for /f "tokens=2 delims=:." %%c in ('chcp') do set "quotient_codepage=%%c"`,
            "chcp 65001 >nul",
          ]
        : []),
      ...(t3Home === undefined
        ? []
        : [`if not defined T3CODE_HOME set "T3CODE_HOME=${cmdText(t3Home)}"`]),
      `set "QUOTIENT_APP=${cmdText(target.executable)}"`,
      'set "ELECTRON_RUN_AS_NODE=1"',
      // A goto, not a parenthesized block: "Program Files (x86)" would close the block early.
      `if exist ${cmdWord(target.executable)} goto run`,
      ...restore,
      `echo ${MOVED} 1>&2`,
      "exit /b 127",
      ":run",
      `${cmdWord(target.executable)} ${cmdWord(target.entry)} %*`,
      'set "quotient_exit=%ERRORLEVEL%"',
      ...restore,
      "exit /b %quotient_exit%",
      "",
    ].join("\r\n");
  }
  return [
    "#!/bin/sh",
    `# ${MARKER}`,
    ...(t3Home === undefined
      ? []
      : [`home=${shellWord(t3Home)}`, 'export T3CODE_HOME="${T3CODE_HOME:-$home}"']),
    `app=${shellWord(target.kind === "appimage" ? target.appImage : target.executable)}`,
    'if [ ! -x "$app" ]; then',
    `  echo "${MOVED}" >&2`,
    "  exit 127",
    "fi",
    'export QUOTIENT_APP="$app"',
    "export ELECTRON_RUN_AS_NODE=1",
    target.kind === "appimage"
      ? `exec "$app" -e ${shellWord(APPIMAGE_SCRIPT)} -- "$@" --no-sandbox`
      : `exec "$app" ${shellWord(target.entry)} "$@"`,
    "",
  ].join("\n");
};

const commandPath = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  name: string,
) =>
  environment.path.join(
    environment.baseDir,
    "bin",
    environment.platform === "win32" ? `${name}.cmd` : name,
  );

export const launcherPath = (environment: DesktopEnvironment.DesktopEnvironment["Service"]) =>
  commandPath(environment, "quotient");

export const oldLauncherPath = (environment: DesktopEnvironment.DesktopEnvironment["Service"]) =>
  commandPath(environment, "t3");

export const install = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!environment.isPackaged) return Option.none<string>();
  const fs = yield* FileSystem.FileSystem;
  const path = environment.path;
  const windows = environment.platform === "win32";
  const shimPath = launcherPath(environment);
  const entry = path.join(environment.appRoot, COMMAND_ENTRY);
  const target: CliShimTarget = windows
    ? { kind: "windows", executable: process.execPath, entry }
    : Option.match(environment.appImagePath, {
        onSome: (appImage) => ({ kind: "appimage" as const, appImage }),
        onNone: () => ({ kind: "direct" as const, executable: process.execPath, entry }),
      });
  const content = renderCliShim({
    target,
    t3Home: environment.configuredT3Home.pipe(
      Option.filter((home) => home.trim() !== ""),
      Option.map(() => path.resolve(environment.baseDir)),
    ),
  });

  return yield* Effect.gen(function* () {
    const existing = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isSome(existing) && !existing.value.includes(MARKER)) {
      yield* logWarning("leaving a launcher the app did not write", { shimPath });
      return Option.none<string>();
    }
    if (Option.getOrUndefined(existing) !== content) {
      yield* fs.makeDirectory(path.dirname(shimPath), { recursive: true });
      // Unique per call: a refresh at startup and an install from Settings can race here.
      const staging = `${shimPath}.${process.pid}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
      yield* fs.writeFileString(staging, content, { mode: 0o755 });
      yield* fs.rename(staging, shimPath);
      yield* logInfo("installed quotient launcher", { shimPath });
    }
    return Option.some(shimPath);
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("could not install quotient launcher", { shimPath, cause: Cause.pretty(cause) }).pipe(
        Effect.as(Option.none<string>()),
      ),
    ),
    Effect.withSpan("desktop.cliShim.install"),
  );
});
