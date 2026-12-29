import { type mSource, msg } from "gt-i18n";

import {
  commandDisplayText,
  splitFirstShellCommand,
  tokenizeShellCommand,
} from "./commandLabel.ts";

/**
 * A short line saying what a shell command does, for a row whose call has no
 * description. It only names commands it knows; anything ambiguous returns
 * null, and the row keeps naming the program.
 */
type Message = NonNullable<Parameters<typeof mSource>[0]>;

export interface ShellCommandSummary {
  /** For a call that succeeded. */
  readonly done: Message;
  /** For a call that is running or did not succeed, so it claims no result. */
  readonly action: Message;
}

type Summary = ShellCommandSummary | null;

const summary = (done: Message, action: Message) => ({
  done,
  action,
});

const MAX_DEPTH = 3;
const MAX_SEGMENTS = 16;
const MAX_ARGUMENT_LENGTH = 40;

// A title is shown without being opened, so anything that could be a credential stays out of it.
const SECRET =
  /(?:token|secret|passw(?:or)?d|authorization|bearer|api[-_]?key|private[-_]?key)|\b(?:gh[opsur]_|github_pat_|sk-|xox[abpr]-|AKIA)|[A-Za-z0-9+/_-]{24,}/iu;

function shown(value: string): string | null {
  const line = value.trim().replace(/\s+/gu, " ");
  if (!line || SECRET.test(line)) return null;
  return line.length > MAX_ARGUMENT_LENGTH
    ? `${line.slice(0, MAX_ARGUMENT_LENGTH - 1).trimEnd()}…`
    : line;
}

const baseName = (path: string) => path.replace(/\/+$/u, "").split("/").at(-1) ?? path;

/** Whether a command sends its output to a file. */
function writesFile(segment: string): boolean {
  const unquoted = segment.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/gu, "_");
  return unquoted.replace(/\d?>&\d|(?:\d|&)?>>?\s*\/dev\/null/gu, "").includes(">");
}

/** The words before the first redirection. */
function withoutRedirections(tokens: ReadonlyArray<string>): string[] {
  const end = tokens.findIndex((token) => /^(?:\d|&)?[<>]/u.test(token));
  return end === -1 ? [...tokens] : tokens.slice(0, end);
}

/** Drops assignments and the wrappers that only run the command after them. */
function unwrapped(tokens: ReadonlyArray<string>): string[] {
  let index = 0;
  const skipOptions = (withValue: ReadonlySet<string>) => {
    while (tokens[index]?.startsWith("-")) index += withValue.has(tokens[index]!) ? 2 : 1;
  };
  for (;;) {
    const token = tokens[index];
    if (token === undefined) break;
    if (/^[A-Za-z_]\w*\+?=/u.test(token)) index += 1;
    else if (token === "sudo") {
      index += 1;
      skipOptions(new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T"]));
    } else if (token === "timeout") {
      index += 1;
      skipOptions(new Set(["-k", "-s", "--kill-after", "--signal"]));
      index += 1;
    } else if (token === "nice") {
      index += 1;
      skipOptions(new Set(["-n"]));
    } else if (token === "env") {
      index += 1;
      skipOptions(new Set(["-u", "-C"]));
    } else if (token === "time" || token === "nohup") {
      index += 1;
      skipOptions(new Set());
    } else break;
  }
  return tokens.slice(index);
}

/** The arguments that are not options, or null when an option's meaning is unknown. */
function operands(
  args: ReadonlyArray<string>,
  withValue: ReadonlySet<string> = new Set(),
): string[] | null {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return [...values, ...args.slice(index + 1)];
    if (withValue.has(arg)) index += 1;
    else if (arg.startsWith("--") && !arg.includes("=")) return null;
    else if (!arg.startsWith("-") || arg === "-") values.push(arg);
  }
  return values;
}

const SEARCHED_FILES = summary(msg("Searched files"), msg("Search files"));
const LISTED_FILES = summary(msg("Listed files"), msg("List files"));

const SEARCH_OPTIONS_WITH_VALUE = new Set([
  ..."ABCMdDfgjmtTE".split("").map((letter) => `-${letter}`),
  "--glob",
  "--type",
  "--type-not",
  "--max-count",
  "--max-depth",
  "--context",
  "--after-context",
  "--before-context",
]);
const SEARCH_FLAGS = new Set([
  "--fixed-strings",
  "--ignore-case",
  "--line-number",
  "--recursive",
  "--word-regexp",
  "--files-with-matches",
  "--hidden",
  "--no-ignore",
  "--multiline",
  "--count",
  "--only-matching",
  "--extended-regexp",
  "--quiet",
  "--cached",
  "--untracked",
]);

function search(program: string, args: ReadonlyArray<string>): Summary {
  if (program === "rg" && args.includes("--files")) return LISTED_FILES;
  const flagged = args.findIndex((arg) => arg === "-e" || arg === "--regexp");
  const values =
    flagged >= 0
      ? [args[flagged + 1] ?? ""]
      : operands(
          args.filter((arg) => !SEARCH_FLAGS.has(arg)),
          // git grep takes no value for most of these letters.
          program === "git grep" ? new Set(["-A", "-B", "-C", "-f"]) : SEARCH_OPTIONS_WITH_VALUE,
        );
  const pattern = values?.[0] === undefined ? null : shown(values[0]);
  return pattern === null
    ? SEARCHED_FILES
    : summary(msg`Searched for “${{ pattern }}”`, msg`Search for “${{ pattern }}”`);
}

function read(files: ReadonlyArray<string> | null): Summary {
  if (!files || files.length === 0) return null;
  const file = files.length === 1 ? shown(baseName(files[0]!)) : null;
  return file === null
    ? summary(msg("Read files"), msg({ context: "imperative" })`Read files`)
    : summary(msg`Read ${{ file }}`, msg({ context: "imperative" })`Read ${{ file }}`);
}

function git(args: ReadonlyArray<string>): Summary {
  let index = 0;
  while (args[index]?.startsWith("-"))
    index += args[index] === "-C" || args[index] === "-c" ? 2 : 1;
  const rest = args.slice(index + 1);
  switch (args[index]) {
    case "status":
      return summary(msg("Checked git status"), msg("Check git status"));
    case "commit":
      return rest.includes("--dry-run")
        ? null
        : summary(msg("Committed changes"), msg("Commit changes"));
    case "log":
      return summary(msg("Viewed git history"), msg("View git history"));
    case "diff":
      return summary(msg("Viewed changes"), msg("View changes"));
    case "show":
      return summary(msg("Viewed git details"), msg("View git details"));
    case "grep":
      return search("git grep", rest);
    case "add":
      return summary(msg("Staged changes"), msg("Stage changes"));
    case "push":
      return rest.some((arg) => /^(?:-d|--delete|--dry-run|-n|:.)/u.test(arg))
        ? null
        : summary(msg("Pushed to remote"), msg("Push to remote"));
    case "pull":
      return summary(msg("Pulled changes"), msg("Pull changes"));
    case "fetch":
      return summary(msg("Fetched from remote"), msg("Fetch from remote"));
    default:
      return null;
  }
}

const TESTS = summary(msg("Ran tests"), msg("Run tests"));
const TYPES = summary(msg("Checked types"), msg("Check types"));
const BUILD = summary(msg("Built the project"), msg("Build the project"));
const LINT = summary(msg("Ran linter"), msg("Run linter"));
const INSTALL = summary(msg("Installed dependencies"), msg("Install dependencies"));

function script(name: string): Summary {
  if (/^test(?::|$)/u.test(name)) return TESTS;
  if (/^(?:typecheck|type-check|tsc)(?::|$)/u.test(name)) return TYPES;
  if (/^build(?::|$)/u.test(name)) return BUILD;
  if (/^lint(?::|$)/u.test(name)) return name.includes("fix") ? null : LINT;
  return null;
}

function packageManager(program: string, args: ReadonlyArray<string>): Summary {
  let index = 0;
  while (args[index]?.startsWith("-")) {
    index += ["-C", "--dir", "--filter", "-F", "--prefix", "--cwd"].includes(args[index]!) ? 2 : 1;
  }
  const [command, name] = args.slice(index);
  if (command === undefined) return program === "yarn" ? INSTALL : null;
  if (command === "install" || command === "ci" || command === "i" || command === "add") {
    return INSTALL;
  }
  if (command === "run" || command === "run-script") return name ? script(name) : null;
  if (command === "exec" || command === "dlx") return tool(name ?? "", args.slice(index + 2));
  return script(command) ?? (program === "npm" ? null : tool(command, args.slice(index + 1)));
}

/** The development tools a package runner starts by name. */
function tool(program: string, args: ReadonlyArray<string>): Summary {
  if (args.some((arg) => arg === "--version" || arg === "--help" || arg === "-v")) return null;
  switch (program) {
    case "vitest":
    case "jest":
    case "pytest":
      return args[0] === "list" || args.includes("--collect-only") ? null : TESTS;
    case "tsc":
    case "tsgo":
      return args.includes("--noEmit") || args.length === 0 ? TYPES : null;
    case "eslint":
    case "oxlint":
      return args.some((arg) => arg.startsWith("--fix")) ? null : LINT;
    default:
      return null;
  }
}

function webRequest(args: ReadonlyArray<string>): Summary {
  let host: string | null = null;
  const url = args.find((arg) => /^https?:\/\//iu.test(arg));
  try {
    // `host` leaves out user names, passwords, paths and queries.
    host = url === undefined ? null : new URL(url).host;
  } catch {
    host = null;
  }
  if (host === null || /[$`{}]/u.test(host) || SECRET.test(host)) {
    return summary(msg("Sent a web request"), msg("Send a web request"));
  }
  return summary(msg`Requested ${{ host }}`, msg`Request ${{ host }}`);
}

function known(program: string, args: ReadonlyArray<string>): Summary {
  switch (program) {
    case "git":
      return git(args);
    case "grep":
    case "rg":
      return search(program, args);
    case "cat":
      return read(operands(args));
    case "head":
    case "tail":
      return read(operands(args, new Set(["-n", "-c"])));
    case "sed": {
      // Only a plain print of numbered lines is a read.
      const [option, lines, ...files] = args;
      return option === "-n" && /^[\d$,p; ]+$/u.test(lines ?? "") && !lines!.includes("w")
        ? read(operands(files))
        : null;
    }
    case "ls":
      return LISTED_FILES;
    case "find":
      return args.some((arg) => /^-(?:delete|exec|execdir|ok|okdir|fls|fprint)/u.test(arg))
        ? null
        : summary(msg("Looked for files"), msg("Look for files"));
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun":
    case "vp":
      return packageManager(program, args);
    case "npx":
    case "bunx": {
      const index = args.findIndex((arg) => !arg.startsWith("-"));
      return index === -1 ? null : tool(args[index]!, args.slice(index + 1));
    }
    case "node":
      return args.includes("--test") ? TESTS : null;
    case "cargo":
    case "go":
      return args[0] === "test" ? TESTS : args[0] === "build" ? BUILD : null;
    case "pip":
    case "pip3":
    case "apt":
    case "apt-get":
      return args.includes("install") ? INSTALL : null;
    case "mkdir":
      return summary(msg("Created a folder"), msg("Create a folder"));
    case "rm":
    case "rmdir":
      return summary(msg("Removed files"), msg("Remove files"));
    case "mv":
      return summary(msg("Moved files"), msg("Move files"));
    case "cp":
      return summary(msg("Copied files"), msg("Copy files"));
    case "curl":
      return webRequest(args);
    default:
      return tool(program, args);
  }
}

// Programs that only prepare or decorate the command that follows them.
const SETUP = new Set(["cd", "set", "export", "unset", "source", ".", "true", ":", "pushd"]);
const PRINTS = new Set(["echo", "printf"]);

function summarize(command: string, depth: number): Summary {
  let remaining: string | null = commandDisplayText(command);
  for (let count = 0; remaining !== null && count < MAX_SEGMENTS; count += 1) {
    const split: ReturnType<typeof splitFirstShellCommand> = splitFirstShellCommand(remaining);
    remaining = split.remainingCommand;
    const segment = split.firstCommand;
    if (!segment) continue;
    const tokens = unwrapped(tokenizeShellCommand(segment) ?? []);
    const [first, ...args] = withoutRedirections(tokens);
    if (first === undefined) continue;
    const program = baseName(first);
    if (SETUP.has(program)) continue;
    const writes = writesFile(segment);
    if (PRINTS.has(program) && !writes && split.separator !== "|" && remaining !== null) continue;
    if (/^(?:ba|z|da)?sh$/u.test(program)) {
      const flag = args.findIndex((arg) => /^-[a-z]*c$/u.test(arg));
      const inner = flag === -1 ? undefined : args[flag + 1];
      return inner !== undefined && depth < MAX_DEPTH ? summarize(inner, depth + 1) : null;
    }
    // Writing a file is more than reading or listing what goes into it.
    return writes ? null : known(program, args);
  }
  return null;
}

/** The table's line for a command, or null when it is not one it can name safely. */
export function summarizeShellCommand(command: string): ShellCommandSummary | null {
  return summarize(command, 0);
}
