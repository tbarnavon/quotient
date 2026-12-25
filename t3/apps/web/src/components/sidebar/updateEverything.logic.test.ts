import {
  EnvironmentId,
  ProviderDriverKind,
  type ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectServerUpdateTargets,
  describeUpdateCapsule,
  finishMachineProviders,
  machineProviderFailure,
  resolveUpdateRunMachineStatus,
  resolveFleetTargetVersion,
  resolveRestoredRetry,
  runUpdateEverything,
  type UpdateEverythingMachine,
  type UpdateRunMachine,
} from "./updateEverything.logic";

function machine(
  id: string,
  serverVersion: string,
  selfUpdate: ServerSelfUpdateCapability | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          ...(selfUpdate ? { serverSelfUpdate: selfUpdate } : {}),
          ...(selfUpdate === "desktop-managed"
            ? { desktopAppUpdate: true, desktopAppChannelSwitch: true }
            : {}),
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
    ...overrides,
  };
}

// A desktop-mode server the desktop app cannot control, such as a WSL backend or an older app.
function withoutDesktopControl(base: UpdateEverythingMachine): UpdateEverythingMachine {
  return {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
      },
    },
  };
}

describe("resolveFleetTargetVersion", () => {
  it("moves servers to a newer release on this app's track only", () => {
    const offered = "0.1.14-nightly.20261201.5550";
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5564")).toBe(
      "0.1.14-nightly.20261201.5564",
    );
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5530")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, "0.1.15")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, null)).toBe(offered);
  });
});

describe("collectServerUpdateTargets", () => {
  it("updates remote servers that can move to the target and names every skipped one", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("this-app", "0.0.40", "desktop-managed", { hostedByThisApp: true }),
        machine("service", "0.0.40", "boot-service"),
        machine("nightly-service", "0.0.49-nightly.20261001.3", "boot-service"),
        machine("other-desktop", "0.0.49-nightly.20261001.3", "desktop-managed"),
        machine("offline", "0.0.40", "boot-service", { connected: false }),
        machine("never-connected", "0.0.40", "boot-service", { serverConfig: null }),
        machine("no-scope", "0.0.40", "boot-service", { canMaintain: false }),
        machine("busy", "0.0.40", "boot-service", {
          updateState: {
            status: "running",
            stage: "downloading",
            fromVersion: "0.0.40",
            targetVersion: "0.0.50",
          },
        }),
        machine("current", "0.0.50", "boot-service"),
        machine("current-offline", "0.0.50", "boot-service", { connected: false }),
        machine("manual", "0.0.40", undefined),
        withoutDesktopControl(machine("wsl-backend", "0.0.40", "desktop-managed")),
      ],
      "0.0.50",
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", "0.0.50"],
      ["other-desktop", "0.0.50"],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["nightly-service", "on the nightly channel"],
      ["offline", "not connected"],
      ["never-connected", "still loading"],
      ["no-scope", "no permission"],
      ["busy", "already updating"],
      ["wsl-backend", "update Quotient on that machine"],
    ]);
  });
});

describe("runUpdateEverything", () => {
  it("still updates remote machines when the local download fails", async () => {
    const calls: string[] = [];
    const result = await runUpdateEverything({
      prepareLocal: async () => null,
      updateProviders: async () => {
        calls.push("providers");
      },
      updateServers: async () => {
        calls.push("servers");
      },
    });

    expect(calls).toEqual(["providers", "servers"]);
    expect(result.localVersion).toBeNull();
  });
});

describe("resolveRestoredRetry", () => {
  // A row the relaunched app rebuilt from its saved handoff: no target, only the version.
  const restored = (id: string): UpdateRunMachine => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    updatesProviders: false,
    server: null,
    handedOffVersion: "0.1.12",
    startedAt: 0,
    result: "failed",
    failure: "Not back after 32 minutes",
    providerFailure: null,
  });

  it("rebuilds the target from the server as it is now, so the capsule offers Retry", () => {
    const retry = resolveRestoredRetry(restored("remote"), [
      machine("other", "0.1.10", "boot-service"),
      machine("remote", "0.1.10", "boot-service"),
    ]);
    expect(retry).toEqual({
      environmentId: "remote",
      serverLabel: "remote",
      selfUpdate: "boot-service",
      installation: undefined,
      desktopAppUpdate: false,
      targetVersion: "0.1.12",
    });
    const run = { localVersion: null, phase: "servers" as const, restartAt: null, machines: [] };
    const view = { machine: restored("remote"), status: "failed" as const, restoredRetry: retry };
    expect(describeUpdateCapsule(run, [view], null, 0).action).toBe("retry");
    expect(describeUpdateCapsule(run, [{ ...view, restoredRetry: null }], null, 0).action).toBe(
      "dismiss",
    );
  });
});

it("settles provider-only rows independently and keeps pending server work visible", () => {
  const row: UpdateRunMachine = {
    environmentId: EnvironmentId.make("fast"),
    label: "Fast",
    updatesProviders: true,
    server: null,
    handedOffVersion: null,
    startedAt: 0,
    result: null,
    failure: null,
    providerFailure: null,
  };
  expect(finishMachineProviders(row, null)).toMatchObject({
    result: "done",
    updatesProviders: false,
  });
  const failure = machineProviderFailure([
    { status: "failed", line: "offline" },
    { status: "updated", driver: ProviderDriverKind.make("codex"), message: null },
    { status: "interrupted" },
  ]);
  expect(machineProviderFailure([{ status: "interrupted" }])).toBe("Provider update interrupted");
  expect(finishMachineProviders(row, failure)).toMatchObject({
    result: "failed",
    failure: "offline",
  });
  const server = {
    environmentId: row.environmentId,
    serverLabel: row.label,
    selfUpdate: "boot-service" as const,
    desktopAppUpdate: false,
    targetVersion: "0.1.12",
  };
  const pending = finishMachineProviders({ ...row, server }, failure);
  expect(resolveUpdateRunMachineStatus(pending, "providers", { status: "idle" })).toBe("waiting");
  expect(pending).toMatchObject({
    result: null,
    updatesProviders: false,
    providerFailure: "offline",
    server,
  });
});
