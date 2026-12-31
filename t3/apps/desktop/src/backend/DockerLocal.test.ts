import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { it, expect, vi } from "vite-plus/test";
import { DockerLocal, type Runner } from "./DockerLocal.ts";

const digest = (value: string) => `sha256:${value.repeat(64)}`;
const images = (version: string) => ({
  orchestrator: `ghcr.io/o/orchestrator:v${version}@${digest(version)}`,
  client: `ghcr.io/o/client@${digest(version)}`,
  spawner: `ghcr.io/o/spawner@${digest(version)}`,
  gateway: `ghcr.io/o/gateway@${digest("a")}`,
  sandbox: `ghcr.io/o/sandbox@${digest(version)}`,
});
/** The compose command of a call, without the project and file. */
const command = (args: string[]) => args.slice(5).join(" ");
const INSTALL = "run --rm --no-deps -T orchestrator node dist/src/cli.js install-providers";

async function setup(run: Runner, cleanup: (fn: () => Promise<void>) => void) {
  const root = await mkdtemp(join(tmpdir(), "Docker tests "));
  cleanup(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "compose.local.yaml"), "services: {}\n");
  await writeFile(join(source, "images.json"), JSON.stringify(images("1")));
  const folder = join(root, "My Projects");
  const options = {
    root,
    home: root,
    source,
    version: "1",
    pick: async () => folder,
    encrypt: async (s: string) => Buffer.from(s),
    decrypt: async (b: Uint8Array) => Buffer.from(b).toString(),
    exchange: async () => "access",
    persist: vi.fn(async (_enabled: boolean) => {}),
  };
  const docker = new DockerLocal(
    run,
    async (port) => {
      if (port) throw Error();
      return 4567;
    },
    0,
  );
  return { docker, options, folder };
}
const success: Runner = async (args) =>
  args[0] === "context"
    ? "unix:///var/run/docker.sock"
    : args[0] === "info"
      ? "linux|Ubuntu 24.04|[]"
      : args[1] === "version"
        ? "2.24.0"
        : args.includes("exec")
          ? '{"credential":"once"}'
          : "";
for (const failure of ["missing", "permission", "daemon", "windows", "compose"])
  it("refuses " + failure, async ({ onTestFinished }) => {
    const { docker, options } = await setup(async (args) => {
      if (failure === "windows") return "windows|Docker Desktop|[]";
      if (failure === "compose") return args[0] === "info" ? "linux|Ubuntu|[]" : "1.0";
      throw Object.assign(Error(failure === "permission" ? "permission denied" : "down"), {
        code: failure === "missing" ? "ENOENT" : "other",
      });
    }, onTestFinished);
    await docker.change(options, true);
    expect(docker.failure).toBe(failure);
    expect(docker.phase).toBe("off");
    expect(options.persist).not.toHaveBeenCalled();
  });
it.runIf(process.platform === "linux")(
  "refuses Docker setups that change file owners",
  async ({ onTestFinished }) => {
    for (const [info, failure] of [
      ["linux|Docker Desktop|[]", "desktop-linux"],
      ['linux|Ubuntu|["name=rootless"]', "rootless"],
    ] as const) {
      const { docker, options } = await setup(
        async (args, env) => (args[0] === "info" ? info : success(args, env)),
        onTestFinished,
      );
      await docker.change(options, true);
      expect(docker.failure).toBe(failure);
    }
  },
);
it("keeps the switch on when a restore fails and hides secrets in the report", async ({
  onTestFinished,
}) => {
  let down = false;
  const { docker, options } = await setup(async (args, env) => {
    if (down && args.includes("up")) throw Error("first line\nbad " + env.QUOTIENT_TOKEN);
    return success(args, env);
  }, onTestFinished);
  await docker.change(options, true);
  await docker.change(options, false);
  options.persist.mockClear();
  down = true;
  await docker.change(options, true, true);
  expect(docker.failure).toBe("start");
  expect(docker.detail).toBe("bad ***");
  expect(options.persist).not.toHaveBeenCalled();
});
it("switches itself off when there is no stack to restore", async ({ onTestFinished }) => {
  const { docker, options } = await setup(success, onTestFinished);
  await docker.change(options, true, true);
  expect(docker.failure).toBe("");
  expect(options.persist).toHaveBeenCalledWith(false);
});
it("handles spaces, port conflict, stop, restart and upgrades", async ({ onTestFinished }) => {
  const calls: string[][] = [];
  const { docker, options, folder } = await setup(async (args, env) => {
    calls.push(args);
    if (args.includes("up")) {
      expect(env.QUOTIENT_LOCAL_PROJECTS).toBe(folder);
      expect(env.QUOTIENT_LOCAL_NAME).toBe(hostname());
      expect(env.QUOTIENT_LOCAL_PORT).toBe("4567");
      expect(env.QUOTIENT_TOKEN).not.toBe(env.QUOTIENT_SPAWNER_TOKEN);
      expect(args.join(" ")).not.toContain(env.QUOTIENT_TOKEN);
      expect(env.QUOTIENT_IMAGE_ORCHESTRATOR).toBe(images("1").orchestrator);
      expect(env.QUOTIENT_IMAGE_SANDBOX).toBe(images("1").sandbox);
    }
    return success(args, env);
  }, onTestFinished);
  await docker.change(options, true);
  expect(docker.session?.url).toBe("http://127.0.0.1:4567");
  const compose = join(options.root, "stacks", "1", "compose.local.yaml");
  expect(await readFile(compose, "utf8")).toBe("services: {}\n");
  expect(
    calls
      .filter((args) => args[0] === "compose" && args[1] === "--project-name")
      .map(command),
  ).toEqual([
    "--profile * pull --policy missing",
    INSTALL,
    "ps --status running --services",
    "--profile downloads create --pull never gateway",
    "up --detach --no-build --pull never --wait --remove-orphans",
    "exec -T client node dist/src/cli.js local-credential",
  ]);
  await docker.change(options, false);
  expect(docker.session).toBeUndefined();
  expect(calls.map(command)).toContain("--profile * stop");
  await docker.change(options, true, true);
  expect(calls.filter((args) => args.includes("pull"))).toHaveLength(1);
  expect(calls.filter((args) => args.includes("run"))).toHaveLength(1);
  await docker.change({ ...options, version: "2" }, true, true);
  expect(calls.filter((args) => args.includes("pull"))).toHaveLength(2);
  expect(calls.filter((args) => args.includes("run"))).toHaveLength(2);
});
for (const [step, message, failure] of [
  ["pull", "dial tcp: lookup ghcr.io: no such host", "offline"],
  ["pull", "manifest unknown", "download"],
  ["run", "npm error code EAI_AGAIN", "offline"],
  ["run", "no space left on device", "install"],
] as const)
  it(`retries after a failed ${step}: ${failure}`, async ({ onTestFinished }) => {
    let down = true;
    const calls: string[][] = [];
    const { docker, options } = await setup(async (args, env) => {
      calls.push(args);
      if (down && args.includes(step)) throw Error(message);
      return success(args, env);
    }, onTestFinished);
    await docker.change(options, true);
    expect(docker.failure).toBe(failure);
    expect(docker.detail).toBe(message);
    expect(calls.some((args) => args.includes("up"))).toBe(false);
    down = false;
    calls.length = 0;
    await docker.change(options, true);
    expect(docker.phase).toBe("ready");
    expect(calls.filter((args) => args.includes("pull") || args.includes("run"))).toHaveLength(2);
  });
for (const [step, phase] of [
  ["pull", "downloading"],
  ["run", "installing"],
  ["create", "starting"],
  ["up", "starting"],
] as const)
  it(`cancels during ${step}`, async ({ onTestFinished }) => {
    const calls: string[] = [];
    const { docker, options } = await setup(async (args, env, signal) => {
      calls.push(command(args));
      if (args.includes(step)) {
        expect(docker.phase).toBe(phase);
        docker.cancel();
        signal?.throwIfAborted();
      }
      return success(args, env);
    }, onTestFinished);
    await docker.change(options, true);
    expect(docker.phase).toBe("off");
    expect(docker.failure).toBe("");
    expect(calls.at(-1)).toBe("--profile * stop");
    expect(options.persist).not.toHaveBeenCalledWith(true);
  });
it("refuses a build without images.json", async ({ onTestFinished }) => {
  const run = vi.fn(success);
  const { docker, options } = await setup(run, onTestFinished);
  await rm(join(options.source, "images.json"));
  await docker.change(options, true);
  expect(docker.failure).toBe("images");
  expect(run).not.toHaveBeenCalled();
  expect(options.persist).not.toHaveBeenCalled();
});
it("switches off a stack of an older app version and updates it", async ({ onTestFinished }) => {
  const seen: (string | undefined)[] = [];
  const { docker, options, folder } = await setup(async (args, env) => {
    if (args.includes("stop")) seen.push(env.QUOTIENT_IMAGE_SANDBOX);
    return success(args, env);
  }, onTestFinished);
  await docker.change(options, true);
  // An older version left its folder without images.json.
  await rm(join(options.root, "stacks", "1", "images.json"));
  const before = JSON.parse(await readFile(join(options.root, "config.json"), "utf8"));
  await docker.change(options, false);
  expect(docker.failure).toBe("");
  expect(seen).toEqual([undefined]);
  await docker.change({ ...options, version: "2" }, true, true);
  expect(docker.phase).toBe("ready");
  const after = JSON.parse(await readFile(join(options.root, "config.json"), "utf8"));
  expect(after).toEqual({ ...before, built: "2" });
  expect(after.folder).toBe(folder);
});
it("removes only what older versions left, after an update", async ({ onTestFinished }) => {
  const calls: string[][] = [];
  const { docker, options } = await setup(async (args, env) => {
    calls.push(args);
    if (args[0] === "image" && args[1] === "ls")
      return [
        "quotient-local-client:latest",
        "quotient-sandbox:0.0.1",
        "ghcr.io/o/client:<none>",
        "someone/else:latest",
      ].join("\n");
    if (args[0] === "image" || args.includes("rm")) throw Error("in use");
    return success(args, env);
  }, onTestFinished);
  await docker.change(options, true);
  expect(calls.some((args) => args[0] === "image")).toBe(false);
  await docker.change(options, false);
  await writeFile(join(options.source, "images.json"), JSON.stringify(images("2")));
  await docker.change({ ...options, version: "2" }, true, true);
  expect(docker.phase).toBe("ready");
  expect(docker.failure).toBe("");
  expect(await readdir(join(options.root, "stacks"))).toEqual(["2"]);
  expect(calls.filter((args) => args[1] === "rm").map((args) => args[2])).toEqual([
    `ghcr.io/o/orchestrator@${digest("1")}`,
    `ghcr.io/o/client@${digest("1")}`,
    `ghcr.io/o/spawner@${digest("1")}`,
    `ghcr.io/o/sandbox@${digest("1")}`,
    "quotient-local-client:latest",
    "quotient-sandbox:0.0.1",
  ]);
});
