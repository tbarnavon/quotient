import { DeviceLinkError, EnvironmentId, type LinkedDevice } from "@t3tools/contracts";
import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import * as Result from "effect/Result";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  environmentLinkText,
  introduceEnvironments,
  introduceOutcomeText,
  type IntroduceEnd,
  type IntroduceIO,
  type IntroduceView,
  unlinkedComputers,
} from "./introduce.ts";

const idA = EnvironmentId.make("environment-a");
const idB = EnvironmentId.make("environment-b");
const end = (
  environmentId: EnvironmentId,
  label: string,
  overrides: Partial<IntroduceEnd> = {},
): IntroduceEnd => ({
  environmentId,
  label,
  connected: true,
  writable: true,
  offersLinks: true,
  ...overrides,
});
const desk = end(idA, "desk");
const box = end(idB, "box");

const device = (environmentId: EnvironmentId, overrides: Partial<LinkedDevice> = {}) =>
  ({
    address: `address-${environmentId}`,
    name: environmentId,
    kind: "computer",
    online: true,
    connected: true,
    allowed: true,
    allowsThis: true,
    environmentId,
    orchestrator: "ready",
    environmentLink: "linked",
    ...overrides,
  }) satisfies LinkedDevice;

const view = (relay: boolean, devices: ReadonlyArray<LinkedDevice> = []): IntroduceView => ({
  status: {
    unavailable: null,
    relayUrl: relay ? "https://relay.example.com" : null,
    devices,
  },
  links: [],
});

const TEXT = formatDevicePairing({
  link: "quotient-link:secret-invitation",
  token: "secret-token",
});

/** Two computers that link each other once one joins, unless `after` says otherwise. */
function fake(
  input: {
    readonly views?: ReadonlyMap<EnvironmentId, IntroduceView>;
    readonly join?: (environmentId: EnvironmentId) => Result.Result<unknown, unknown>;
    readonly after?: ReadonlyMap<EnvironmentId, IntroduceView>;
    readonly throughComputer?: EnvironmentId;
  } = {},
) {
  const views = new Map(
    input.views ?? [
      [idA, view(true)],
      [idB, view(true)],
    ],
  );
  const calls: Array<string> = [];
  const listeners = new Set<() => void>();
  let watching = 0;
  const io: IntroduceIO = {
    read: (id) => views.get(id)!,
    watch: (_ids, changed) => {
      watching += 1;
      listeners.add(changed);
      return () => {
        watching -= 1;
        listeners.delete(changed);
      };
    },
    refreshLinks: () => {},
    throughComputer: (id) => id === input.throughComputer,
    createInvitation: async (id) => {
      calls.push(`invite ${id}`);
      return Result.succeed({ id: `invitation-${id}`, text: TEXT, expiresAt: 0 });
    },
    cancelInvitation: async (id, invitation) => {
      calls.push(`cancel ${id} ${invitation}`);
    },
    join: async (id, { text, allow }) => {
      calls.push(`join ${id} ${text === TEXT} ${allow}`);
      const result = input.join?.(id) ?? Result.succeed(undefined);
      if (Result.isSuccess(result)) {
        const after = input.after ?? [
          [idA, view(true, [device(idB)])],
          [idB, view(true, [device(idA)])],
        ];
        setTimeout(() => {
          for (const [key, value] of after) views.set(key, value);
          for (const listener of listeners) listener();
        }, 1_000);
      }
      return result;
    },
  };
  return { io, calls, watching: () => watching };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function introduce(io: IntroduceIO, ends: readonly [IntroduceEnd, IntroduceEnd]) {
  const steps: Array<string> = [];
  const outcome = introduceEnvironments({ ends, io, onStep: (step) => steps.push(step) });
  await vi.advanceTimersByTimeAsync(60_000);
  return { outcome: await outcome, steps };
}

describe("introduceEnvironments", () => {
  it("invites on the dragged-onto computer, joins on the other and waits for both links", async () => {
    const { io, calls, watching } = fake();
    const { outcome, steps } = await introduce(io, [desk, box]);
    expect(outcome).toEqual({ kind: "linked" });
    expect(calls).toEqual([`invite ${idB}`, `join ${idA} true true`]);
    expect(steps).toEqual(["pairing", "linking"]);
    expect(watching()).toBe(0);
  });

  it("invites on the one with a relay when only one has it", async () => {
    const { io, calls } = fake({
      views: new Map([
        [idA, view(true)],
        [idB, view(false)],
      ]),
    });
    expect((await introduce(io, [desk, box])).outcome).toEqual({ kind: "linked" });
    expect(calls).toEqual([`invite ${idA}`, `join ${idB} true true`]);
  });

  it("joins on the one this app reaches directly", async () => {
    const { io, calls } = fake({ throughComputer: idA });
    await introduce(io, [desk, box]);
    expect(calls).toEqual([`invite ${idA}`, `join ${idB} true true`]);
  });

  it("asks for a relay address when neither has one", async () => {
    const { io, calls } = fake({
      views: new Map([
        [idA, view(false)],
        [idB, view(false)],
      ]),
    });
    const { outcome } = await introduce(io, [desk, box]);
    expect(outcome).toEqual({ kind: "no-relay", labels: ["desk", "box"] });
    expect(introduceOutcomeText(outcome)).toBe(
      "Set a relay address first: on desk or box, open Settings → Sharing & access → Devices.",
    );
    expect(calls).toEqual([]);
  });

  it("cancels each invitation whose join fails and never repeats it in the reason", async () => {
    const { io, calls } = fake({
      join: () => Result.fail(new DeviceLinkError({ detail: `Could not pair: ${TEXT}` })),
    });
    const { outcome } = await introduce(io, [desk, box]);
    expect(outcome).toEqual({ kind: "failed", labels: ["desk", "box"], detail: null });
    expect(introduceOutcomeText(outcome)).not.toContain("secret");
    expect(calls).toEqual([
      `invite ${idB}`,
      `join ${idA} true true`,
      `cancel ${idB} invitation-${idB}`,
      `invite ${idA}`,
      `join ${idB} true true`,
      `cancel ${idA} invitation-${idA}`,
    ]);
  });

  it("shows the server's own reason, and nothing from any other failure", async () => {
    const refused = fake({
      join: () => Result.fail(new DeviceLinkError({ detail: "Could not pair: refused." })),
    });
    expect((await introduce(refused.io, [desk, box])).outcome).toMatchObject({
      detail: "Could not pair: refused.",
    });
    const broken = fake({ join: () => Result.fail(new Error(`bad payload ${TEXT}`)) });
    expect((await introduce(broken.io, [desk, box])).outcome).toMatchObject({ detail: null });
  });

  it("does nothing for two computers linked both ways already", async () => {
    const { io, calls } = fake({
      views: new Map([
        [idA, view(true, [device(idB)])],
        [idB, view(true, [device(idA)])],
      ]),
    });
    expect((await introduce(io, [desk, box])).outcome).toEqual({ kind: "linked" });
    expect(calls).toEqual([]);
  });

  it.each(["removed", "not-allowed"] as const)(
    "introduces a paired computer again when its link is %s",
    async (state) => {
      const { io, calls } = fake({
        views: new Map([
          [idA, view(true, [device(idB, { environmentLink: state })])],
          [idB, view(true, [device(idA)])],
        ]),
      });
      expect((await introduce(io, [desk, box])).outcome).toEqual({ kind: "linked" });
      expect(calls).toEqual([`invite ${idB}`, `join ${idA} true true`]);
    },
  );

  it("reads the link lists of servers that do not report their links", async () => {
    const older = (other: EnvironmentId): IntroduceView => ({
      ...view(true, [device(other, { environmentLink: null })]),
      links: [{ environmentId: other, status: "reachable" }],
    });
    const { io } = fake({
      after: new Map([
        [idA, older(idB)],
        [idB, older(idA)],
      ]),
    });
    expect((await introduce(io, [desk, box])).outcome).toEqual({ kind: "linked" });
  });

  it("gives up after 30 seconds, saying which way is missing and why", async () => {
    const { io } = fake({
      after: new Map([
        [idA, view(true, [device(idB)])],
        [idB, view(true, [device(idA, { environmentLink: "offline" })])],
      ]),
    });
    const running = introduceEnvironments({ ends: [desk, box], io });
    await vi.advanceTimersByTimeAsync(29_000);
    let settled = false;
    void running.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    const outcome = await running;
    expect(outcome).toEqual({ kind: "not-linked", from: "box", to: "desk", state: "offline" });
    expect(introduceOutcomeText(outcome)).toBe(
      "Paired, but box is not linked to desk yet. The other computer is offline",
    );
  });

  it.each([
    [{ connected: false }, "not-connected"],
    [{ writable: false }, "no-access"],
    [{ offersLinks: false }, "links-off"],
  ] as const)("says which computer is in the way: %o", async (overrides, kind) => {
    const { io, calls } = fake();
    const { outcome } = await introduce(io, [desk, end(idB, "box", overrides)]);
    expect(outcome).toEqual({ kind: "blocked", block: { kind, label: "box" } });
    expect(introduceOutcomeText(outcome)).toContain("box");
    expect(calls).toEqual([]);
  });

  it("says so when a computer cannot be read", async () => {
    const { io } = fake({
      views: new Map([
        [idA, view(true)],
        [idB, { status: null, links: null }],
      ]),
    });
    expect((await introduce(io, [desk, box])).outcome).toEqual({
      kind: "unreadable",
      label: "box",
    });
  });
});

describe("link status texts", () => {
  it("has plain text for every state", () => {
    expect(
      (
        [
          "linked",
          "linking",
          "offline",
          "not-allowed",
          "outdated",
          "removed",
          "disabled",
          "failed",
        ] as const
      ).map((state) => environmentLinkText(state)),
    ).toEqual([
      "Linked",
      "Linking…",
      "The other computer is offline",
      "Not allowed on the other computer",
      "Update the other computer first",
      "Link removed. Link them again to restore it",
      "Linked environments are turned off",
      "Could not link yet. Trying again",
    ]);
  });

  it("lists paired computers that are not linked, leaving out phones and older servers", () => {
    const status = view(true, [
      device(idB, { environmentLink: "outdated" }),
      device(idA),
      device(EnvironmentId.make("environment-old"), { environmentLink: null }),
      device(EnvironmentId.make("environment-phone"), { kind: "phone" }),
    ]).status!;
    expect(unlinkedComputers(status)).toEqual([
      { environmentId: idB, name: idB, state: "outdated" },
    ]);
  });
});
