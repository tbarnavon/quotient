import { EnvironmentId, PeerLinkError } from "@t3tools/contracts";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import type { IntroduceOutcome } from "./introduce.ts";
import {
  linkBatchCandidates,
  linkBatchSummary,
  linkWithMintedCode,
  runLinkBatch,
} from "./linkBatch.ts";
import type { LinkableMachine } from "./linkRequest.ts";

const machine = (name: string, overrides: Partial<LinkableMachine> = {}): LinkableMachine => ({
  environmentId: EnvironmentId.make(`environment-${name}`),
  label: name,
  machine: "server",
  connected: true,
  connectOnly: false,
  linked: false,
  saved: null,
  urls: [`https://${name}.example.ts.net`, `http://100.64.0.1:3773`],
  ...overrides,
});
const id = (name: string) => EnvironmentId.make(`environment-${name}`);

describe("linkBatchCandidates", () => {
  it("offers the connected, unlinked machines the app may manage access on", () => {
    const machines = [
      machine("ready"),
      machine("linked", { linked: true, connected: false }),
      machine("offline", { connected: false }),
      machine("connect", { connected: false, connectOnly: true }),
      machine("viewer"),
      machine("loopback", { urls: [] }),
    ];
    const writable = new Set([id("ready"), id("linked"), id("offline"), id("loopback")]);
    const blocked = (state: "loaded" | "loading") =>
      linkBatchCandidates(machines, writable, state).map(({ machine, blocked }) => [
        machine.label,
        blocked,
      ]);
    expect(blocked("loaded")).toEqual([
      ["ready", null],
      ["linked", "linked"],
      ["offline", "not_connected"],
      ["connect", "not_connected"],
      ["viewer", "no_access"],
      ["loopback", null],
    ]);
    expect(new Set(blocked("loading").map(([, reason]) => reason))).toEqual(
      new Set(["links_unknown"]),
    );
  });
});

describe("runLinkBatch", () => {
  it("introduces one machine at a time and reports the ones to retry", async () => {
    let running = 0;
    const seen: Array<string> = [];
    const outcomes = await runLinkBatch({
      machines: [id("a"), id("b"), id("c")],
      introduce: async (environmentId): Promise<IntroduceOutcome> => {
        expect(++running).toBe(1);
        await Promise.resolve();
        running -= 1;
        if (environmentId === id("c")) throw new Error("unexpected");
        return environmentId === id("a")
          ? { kind: "linked" }
          : { kind: "no-relay", labels: ["here", "b"] };
      },
      onOutcome: (environmentId) => seen.push(environmentId),
    });
    expect(seen).toEqual([id("a"), id("b"), id("c")]);
    expect(linkBatchSummary(outcomes)).toEqual({ linked: 1, failed: [id("b"), id("c")] });
  });
});

describe("linkWithMintedCode", () => {
  const link = (result: Result.Result<unknown, unknown>, sent: Array<unknown> = []) =>
    linkWithMintedCode({
      machine: machine("a"),
      access: "auto",
      mint: async () => Result.succeed("secret-code"),
      link: async (input) => {
        sent.push(input);
        return result;
      },
    });

  it("links over the relay at the chosen access, with no address", async () => {
    const sent: Array<unknown> = [];
    expect(await link(Result.succeed(null), sent)).toEqual({ kind: "linked" });
    expect(sent).toEqual([
      {
        expectedEnvironmentId: id("a"),
        expectedLabel: "a",
        pairingCode: "secret-code",
        access: "auto",
      },
    ]);
  });

  it("shows the server's reason, and nothing that may carry the request", async () => {
    expect(
      await link(
        Result.fail(new PeerLinkError({ reason: "unreachable", message: "a did not answer." })),
      ),
    ).toEqual({ kind: "failed", failure: "unreachable", detail: "a did not answer." });
    expect(await link(Result.fail(new Error("request failed: secret-code")))).toEqual({
      kind: "failed",
      failure: "other",
      detail: null,
    });
  });
});
