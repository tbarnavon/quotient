// The local environment: the Quotient stack of compose.local.yaml, run by the Docker of this computer.
// The app ships the sources, builds the images here and connects to the published loopback port.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, hostname } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export type Runner = (
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) => Promise<string>;

function timeoutFor(args: string[]): number {
  if (args.includes("build")) return 0;
  return args.includes("up") ? 300_000 : 60_000;
}

const run: Runner = (args, env, signal) =>
  new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      env,
      signal,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutFor(args),
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out = (out + chunk).slice(-16_384);
    });
    child.stderr.on("data", (chunk) => {
      err = (err + chunk).slice(-16_384);
    });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve(out.trim()) : reject(new Error(err || "Docker did not answer in time")),
    );
  });

function probe(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address ? resolve(address.port) : reject(),
      );
    });
  });
}

/** Every system Docker runs on has tar; on Windows the one of Git may come first on the PATH and misread "C:". */
async function unpack(archive: string, dir: string, signal: AbortSignal) {
  const tar =
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
  await mkdir(dir, { recursive: true });
  await promisify(execFile)(tar, ["-xzf", archive, "-C", dir], { signal, windowsHide: true });
}

/** Apps started from the Dock or a menu do not get the login shell's PATH. */
function dockerEnvironment(): NodeJS.ProcessEnv {
  const windows = process.platform === "win32";
  const folders = windows
    ? [
        join(
          process.env.ProgramFiles ?? "C:\\Program Files",
          "Docker",
          "Docker",
          "resources",
          "bin",
        ),
      ]
    : [
        join(homedir(), ".docker", "bin"),
        "/usr/local/bin",
        "/usr/bin",
        "/opt/homebrew/bin",
        "/Applications/Docker.app/Contents/Resources/bin",
        "/snap/bin",
      ];
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Windows spells it "Path"; two spellings in one environment would conflict.
  if (windows)
    for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
  env.PATH = [process.env.PATH, ...folders].filter(Boolean).join(delimiter);
  return env;
}

interface Options {
  home?: string;
  root: string;
  /** The folder with `stack.tar.gz` and `stack-version`. */
  source: string;
  version?: string;
  pick: (folder: string) => Promise<string | null>;
  encrypt: (text: string) => Promise<Uint8Array>;
  decrypt: (data: Uint8Array) => Promise<string>;
  exchange: (url: string, credential: string) => Promise<string>;
  persist: (enabled: boolean) => Promise<void>;
}

interface Config {
  folder: string;
  port: number;
  encrypted: string;
  built?: string;
}

/** Why Docker cannot run the stack; the settings page has a message for each. */
class Refused extends Error {
  readonly failure: string;
  constructor(failure: string, detail = "") {
    super(detail);
    this.failure = failure;
  }
}

export class DockerLocal {
  phase = "off";
  failure = "";
  /** The last line Docker printed when something failed. */
  detail = "";
  session: { url: string; token: string } | undefined;
  private controller: AbortController | undefined;
  private readonly execute: Runner;
  private readonly available: typeof probe;
  private readonly restoreWait: number;

  constructor(execute: Runner = run, available = probe, restoreWait = 180_000) {
    this.execute = execute;
    this.available = available;
    this.restoreWait = restoreWait;
  }

  cancel() {
    this.controller?.abort();
  }

  /** Refuses with the exact reason unless a local Docker that can run Linux containers answers. */
  private async check(env: NodeJS.ProcessEnv, signal: AbortSignal) {
    const info = await this.execute(
      ["info", "--format", "{{.OSType}}|{{.OperatingSystem}}|{{json .SecurityOptions}}"],
      env,
      signal,
    ).catch((error) => {
      if (error.code === "ENOENT") throw new Refused("missing");
      const denied = /permission denied|access is denied|EACCES/i.test(String(error));
      throw new Refused(denied ? "permission" : "daemon", String(error.message));
    });
    const [os = "", system = "", security = ""] = info.split("|");
    // Older clients exit normally with an empty answer when the daemon is down.
    if (!os) throw new Refused("daemon");
    if (os !== "linux") throw new Refused("windows");
    if (process.platform === "linux") {
      // Both give the shared folder other owners inside containers, so agents could not write in it.
      if (/docker desktop/i.test(system)) throw new Refused("desktop-linux");
      if (security.includes("name=rootless")) throw new Refused("rootless");
    }
    const version = await this.execute(["compose", "version", "--short"], env, signal).catch(
      (error) => {
        throw new Refused("compose", String(error.message));
      },
    );
    if (!/^v?([2-9]|[1-9]\d+)\./.test(version)) throw new Refused("compose");
    const endpoint =
      env.DOCKER_HOST && !env.DOCKER_CONTEXT
        ? env.DOCKER_HOST
        : await this.execute(
            ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
            env,
            signal,
          );
    if (!/^(unix|npipe):\/\//.test(endpoint)) throw new Refused("context");
    // On Windows and macOS the socket is the one inside Docker's own virtual machine.
    if (process.platform === "linux")
      env.QUOTIENT_LOCAL_DOCKER_SOCKET = endpoint.slice("unix://".length);
  }

  /** At login the app can start before Docker does, so a restore gives Docker some time. */
  private async checkOrWait(env: NodeJS.ProcessEnv, signal: AbortSignal, restore: boolean) {
    const deadline = Date.now() + (restore ? this.restoreWait : 0);
    for (;;) {
      try {
        return await this.check(env, signal);
      } catch (error) {
        const starting = error instanceof Refused && error.failure === "daemon";
        if (!starting || signal.aborted || Date.now() >= deadline) throw error;
        await delay(5_000, undefined, { signal });
      }
    }
  }

  async change(options: Options, enable: boolean, restore = false) {
    if (this.controller || this.phase === "stopping" || (!restore && enable === !!this.session))
      return;
    const controller = new AbortController();
    if (enable) this.controller = controller;
    const signal = controller.signal;
    this.phase = enable ? "checking" : "stopping";
    this.failure = "";
    this.detail = "";
    let failure = "storage";
    let secrets: string[] = [];
    let cleanup: (() => Promise<string>) | undefined;
    try {
      const file = join(options.root, "config.json");
      const raw = await readFile(file, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      const previous: Config | null = raw ? JSON.parse(raw) : null;
      if (restore && !previous) {
        // Switched on by a version that ran no Docker stack: nothing to bring back.
        await options.persist(false);
        return;
      }
      const env = dockerEnvironment();
      await this.checkOrWait(env, signal, restore);

      await mkdir(options.root, { recursive: true });
      let folder = previous?.folder ?? join(options.home ?? homedir(), "Quotient");
      if (enable && !restore) {
        this.phase = "folder";
        if (!previous) await mkdir(folder, { recursive: true });
        signal.throwIfAborted();
        const picked = await options.pick(folder);
        if (!picked) {
          controller.abort();
          return;
        }
        folder = picked;
      }
      signal.throwIfAborted();
      if (enable) await mkdir(folder, { recursive: true });

      const encrypted =
        previous?.encrypted ??
        Buffer.from(
          await options.encrypt(
            JSON.stringify([randomBytes(32).toString("hex"), randomBytes(32).toString("hex")]),
          ),
        ).toString("base64");
      secrets = JSON.parse(await options.decrypt(Buffer.from(encrypted, "base64")));
      const [token, spawner] = secrets;
      const config: Config = { ...previous, encrypted, folder, port: previous?.port ?? 3773 };
      const save = async () => {
        await writeFile(`${file}.tmp`, JSON.stringify(config), { mode: 0o600 });
        await rename(`${file}.tmp`, file);
      };
      const stackVersion =
        options.version ??
        (enable ? await readFile(join(options.source, "stack-version"), "utf8") : config.built);
      if (!stackVersion || !/^[a-zA-Z0-9_-]+$/.test(stackVersion))
        throw new Error("Unknown version of the local stack");
      const stacks = join(options.root, "stacks");
      const dir = join(stacks, stackVersion);
      const base = [
        "compose",
        "--project-name",
        "quotient-local",
        "--file",
        join(dir, "compose.local.yaml"),
      ];
      // Compose reads the whole file for every command, so each one needs all of these.
      Object.assign(env, {
        QUOTIENT_TOKEN: token,
        QUOTIENT_SPAWNER_TOKEN: spawner,
        QUOTIENT_LOCAL_PROJECTS: folder,
        QUOTIENT_LOCAL_PORT: String(config.port),
        // What paired environments see this computer as.
        QUOTIENT_LOCAL_NAME: hostname(),
      });
      if (process.platform === "linux")
        Object.assign(env, {
          QUOTIENT_LOCAL_UID: String(process.getuid?.()),
          QUOTIENT_LOCAL_GID: String(process.getgid?.()),
        });
      const compose = (...args: string[]) => this.execute([...base, ...args], env, signal);

      if (!enable) {
        failure = "stop";
        await compose("stop");
        this.session = undefined;
        await options.persist(false);
        return;
      }

      const upgraded = config.built !== stackVersion;
      if (upgraded) {
        this.phase = "building";
        await unpack(join(options.source, "stack.tar.gz"), dir, signal);
        await save();
        failure = "build";
        await compose("build");
        config.built = stackVersion;
      }
      await save();

      this.phase = "starting";
      failure = "start";
      const running = (await compose("ps", "--status", "running", "--services"))
        .split(/\s+/)
        .includes("client");
      if (!running) {
        config.port = await this.available(config.port).catch(() => this.available(0));
        env.QUOTIENT_LOCAL_PORT = String(config.port);
        await save();
      }
      cleanup = () => this.execute([...base, "stop"], env);
      await compose("up", "--detach", "--no-build", "--wait");
      failure = "auth";
      const { credential } = JSON.parse(
        await compose("exec", "-T", "client", "node", "dist/src/cli.js", "local-credential"),
      );
      if (typeof credential !== "string" || !credential) throw new Error("No credential");
      const url = `http://127.0.0.1:${config.port}`;
      const bearer = await options.exchange(url, credential);
      signal.throwIfAborted();
      await options.persist(true);
      signal.throwIfAborted();
      this.session = { url, token: bearer };
      if (upgraded) await this.removeOldVersions(stacks, stackVersion, env);
    } catch (error) {
      if (!signal.aborted) {
        this.failure = error instanceof Refused ? error.failure : failure;
        await this.report(options.root, error, secrets);
      }
      if (cleanup)
        await cleanup().catch(() => {
          this.failure = "stop";
        });
      // A failed restore stays switched on, so the next start tries again; a cancelled one does not.
      if (enable && signal.aborted)
        await options.persist(false).catch(() => {
          this.failure = "storage";
        });
    } finally {
      this.phase = this.session ? "ready" : "off";
      this.controller = undefined;
    }
  }

  private async report(root: string, error: unknown, secrets: readonly string[]) {
    let text = error instanceof Error ? error.message : String(error);
    for (const secret of secrets) text = text.replaceAll(secret, "***");
    this.detail = (text.trim().split(/\r?\n/).at(-1) ?? "").slice(0, 300);
    await mkdir(root, { recursive: true })
      .then(() => writeFile(join(root, "last-error.log"), `${this.failure}\n${text}\n`))
      .catch(() => {});
  }

  /** Each version leaves its sources and untagged images behind. Failing to remove them harms nothing. */
  private async removeOldVersions(stacks: string, current: string, env: NodeJS.ProcessEnv) {
    for (const name of await readdir(stacks).catch(() => []))
      if (name !== current)
        await rm(join(stacks, name), { recursive: true, force: true }).catch(() => {});
    await this.execute(
      ["image", "prune", "--force", "--filter", "label=com.docker.compose.project=quotient-local"],
      env,
    ).catch(() => {});
  }
}

export const dockerLocal = new DockerLocal();
