import { type AuthMcpClientAccess, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { applyLinkAccess, type LinkAccessIO, planLinkAccess } from "./linkAccess.logic";

const mac = { environmentId: EnvironmentId.make("mac"), label: "mac" };
const vm = { environmentId: EnvironmentId.make("vm"), label: "vm" };

/** Links by "from>to", with the calls that read and set them. */
function links(initial: Record<string, AuthMcpClientAccess> = {}) {
  const levels = new Map<string, AuthMcpClientAccess>(Object.entries(initial));
  const refused = new Map<string, string>();
  const read = vi.fn<LinkAccessIO["read"]>(async (from, to) => ({
    known: true,
    access: levels.get(`${from}>${to}`) ?? null,
  }));
  const set = vi.fn<LinkAccessIO["set"]>(async (from, to, access) => {
    const key = `${from.environmentId}>${to.environmentId}`;
    const reason = refused.get(key) ?? null;
    if (reason === null) levels.set(key, access);
    return reason;
  });
  /** What the servers do by themselves once two are introduced. */
  const introduce = () => {
    for (const key of ["mac>vm", "vm>mac"]) {
      if (!levels.has(key)) levels.set(key, "approval-required");
    }
  };
  return { levels, refused, introduce, io: { read, set } };
}

async function link(
  world: ReturnType<typeof links>,
  access: AuthMcpClientAccess,
  picked = true,
) {
  const plan = await planLinkAccess({ ends: [mac, vm], picked, read: world.io.read });
  world.introduce();
  return applyLinkAccess({ plan, access, io: world.io });
}

describe("link access", () => {
  it("sets the picked level in every direction the link creates", async () => {
    const world = links();

    expect(await link(world, "full-access")).toEqual([]);

    expect(Object.fromEntries(world.levels)).toEqual({
      "mac>vm": "full-access",
      "vm>mac": "full-access",
    });
  });

  it("leaves links that already stand at the level to the servers", async () => {
    const world = links();

    expect(await link(world, "approval-required", false)).toEqual([]);

    expect(world.io.set).not.toHaveBeenCalled();
  });

  it("keeps the level of a link the other way that was there before", async () => {
    const world = links({ "vm>mac": "read-only" });

    await link(world, "full-access");

    expect(Object.fromEntries(world.levels)).toEqual({
      "mac>vm": "full-access",
      "vm>mac": "read-only",
    });
  });

  it("does not change a link that is there already unless a level was picked", async () => {
    const world = links({ "mac>vm": "full-access", "vm>mac": "full-access" });

    expect(await link(world, "approval-required", false)).toEqual([]);

    expect(world.io.set).not.toHaveBeenCalled();
  });

  it("says which direction was not set and at which level it stands", async () => {
    const world = links();
    world.refused.set("vm>mac", "Not allowed");

    expect(await link(world, "full-access")).toEqual([
      { from: vm, to: mac, level: "approval-required", reason: "Not allowed" },
    ]);
    expect(world.levels.get("mac>vm")).toBe("full-access");
  });

  it("leaves a link alone when it could not tell whether it was there before", async () => {
    const world = links();
    world.io.read.mockImplementation(async (from) =>
      from === vm.environmentId
        ? { known: false }
        : { known: true, access: world.levels.get("mac>vm") ?? null },
    );

    expect(await link(world, "full-access")).toEqual([
      { from: vm, to: mac, level: null, reason: null },
    ]);
    expect(world.levels.get("vm>mac")).toBe("approval-required");
  });
});
