import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { it, expect, vi } from "vite-plus/test";
import { DockerLocal, type Runner } from "./DockerLocal.ts";

async function setup(run: Runner, cleanup: (fn: () => Promise<void>) => void) {
  const root = await mkdtemp(join(tmpdir(), "Docker tests "));
  cleanup(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(root, "compose.local.yaml"), "services: {}\n");
  execFileSync("tar", ["-czf", "source/stack.tar.gz", "compose.local.yaml"], { cwd: root });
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
    }
    return success(args, env);
  }, onTestFinished);
  await docker.change(options, true);
  expect(docker.session?.url).toBe("http://127.0.0.1:4567");
  const compose = join(options.root, "stacks", "1", "compose.local.yaml");
  expect(await readFile(compose, "utf8")).toBe("services: {}\n");
  await docker.change(options, false);
  expect(docker.session).toBeUndefined();
  expect(calls.some((args) => args.includes("stop"))).toBe(true);
  await docker.change(options, true, true);
  expect(calls.filter((args) => args.includes("build"))).toHaveLength(1);
  await docker.change({ ...options, version: "2" }, true, true);
  expect(calls.filter((args) => args.includes("build"))).toHaveLength(2);
});
it("cancels a build before up", async ({ onTestFinished }) => {
  const { docker, options } = await setup(async (args, env, signal) => {
    if (args.includes("build")) {
      docker.cancel();
      signal?.throwIfAborted();
    }
    return success(args, env);
  }, onTestFinished);
  await docker.change(options, true);
  expect(docker.phase).toBe("off");
  expect(docker.failure).toBe("");
  expect(options.persist).not.toHaveBeenCalledWith(true);
});
