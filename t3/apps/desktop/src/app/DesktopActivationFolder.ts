// oxlint-disable effecttsgo/node-builtin-import -- Runs inside the Node socket server's request handler.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import type {
  DesktopAppActivationFailure,
  DesktopAppActivationRequest,
} from "@t3tools/contracts";

/** Where compose.local.yaml mounts the projects folder. */
const MOUNT = "/projects";
const START_TIMEOUT_MS = 120_000;
const POLL_MS = 250;

/** The state of the local environment, as DockerLocal keeps it. */
export interface LocalEnvironmentStatus {
  readonly enabled: boolean;
  readonly ready: boolean;
  readonly phase: string;
  readonly failure: string;
}

/** The folder's path inside the local environment, or null when it is not below the projects folder. */
export function projectPath(input: {
  readonly projects: string;
  readonly folder: string;
  readonly path: Pick<NodePath.PlatformPath, "isAbsolute" | "relative" | "sep">;
}): string | null {
  const { path } = input;
  const relative = path.relative(input.projects, input.folder);
  const segments = relative.split(path.sep);
  // Another Windows drive has no relative path, so it comes back absolute.
  if (relative === "" || segments[0] === ".." || path.isAbsolute(relative)) return null;
  return [MOUNT, ...segments].join("/");
}

/**
 * Turns a folder of this computer into the request the window understands. The projects run in
 * Docker, which sees only the projects folder.
 */
export async function mapActivationRequest(
  request: DesktopAppActivationRequest,
  input: {
    /** DockerLocal's config.json. */
    readonly configFile: string;
    readonly defaultProjects: string;
    readonly status: () => Promise<LocalEnvironmentStatus>;
    readonly signal: AbortSignal;
    readonly startTimeoutMs?: number;
  },
): Promise<DesktopAppActivationRequest | DesktopAppActivationFailure> {
  const failure = (
    code: DesktopAppActivationFailure["code"],
    message: string,
  ): DesktopAppActivationFailure => ({
    version: 1,
    requestId: request.requestId,
    ok: false,
    code,
    message,
  });
  const readProjects = () =>
    NodeFSP.readFile(input.configFile, "utf8").then(
      (raw) => String(JSON.parse(raw).folder),
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return input.defaultProjects;
        throw error;
      },
    );
  const off = async (problem: string) =>
    failure(
      "environment-unavailable",
      `${problem} Turn it on in Settings > Connections. Projects must be in ${await readProjects()}.`,
    );

  const deadline = performance.now() + (input.startTimeoutMs ?? START_TIMEOUT_MS);
  for (;;) {
    const status = await input.status();
    if (status.ready) break;
    if (status.phase === "off" && status.failure) {
      return off("The local environment could not start.");
    }
    // Switched on for the first time, it is only saved as on once it runs.
    if (status.phase === "stopping" || (status.phase === "off" && !status.enabled)) {
      return off("The local environment is off.");
    }
    if (performance.now() > deadline) {
      return failure(
        "environment-unavailable",
        "The local environment is still starting. Try again when it is ready.",
      );
    }
    await NodeTimersPromises.setTimeout(POLL_MS, undefined, { signal: input.signal });
  }

  const projects = await readProjects();
  // The native calls also give the case on disk, which matters inside Docker.
  const [root, folder] = await Promise.all(
    [projects, request.workspaceRoot].map((path) =>
      NodeFSP.realpath(path).catch(() => undefined),
    ),
  );
  if (folder === undefined || !(await NodeFSP.stat(folder)).isDirectory()) {
    return failure("invalid-request", `${request.workspaceRoot} is not a folder.`);
  }
  if (folder === root) {
    return failure(
      "invalid-request",
      `${projects} holds all your projects. Give a folder inside it.`,
    );
  }
  const workspaceRoot =
    root === undefined ? null : projectPath({ projects: root, folder, path: NodePath });
  if (workspaceRoot === null) {
    return failure(
      "invalid-request",
      `${request.workspaceRoot} is not in your projects folder. Projects must be in ${projects}.`,
    );
  }
  return { ...request, workspaceRoot, platform: "linux" };
}
