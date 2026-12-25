import { QuotientEnvironmentsChange, QuotientEnvironmentsView } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  environmentsRefreshInterval,
  invitationCountdown,
  linkedTaskStatusLabels,
  parseQuotientLink,
  peerText,
  relaysNeedReconnect,
  relayStateLabels,
  shortEnvironmentAddress,
  sortedLinkedEnvironments,
  sortedLinkedTasks,
} from "./quotientEnvironments.ts";

const view: QuotientEnvironmentsView = {
  enabled: true,
  name: "Desk",
  relay: null,
  address: null,
  relays: [{ relay: "wss://relay.example", state: "ready" }],
  invitation: null,
  environments: [],
  tasks: [],
};
const environment = { relay: "wss://relay.example", open: false, allowWork: false };
const task = {
  address: "abc",
  environment: "Laptop",
  title: "Fix it",
  project: null,
  model: "m",
  finishedAt: null,
};

describe("linked environment schemas", () => {
  const decode = Schema.decodeUnknownSync(QuotientEnvironmentsView);
  it("reads the core's view, with and without a link or a relay error", () => {
    expect(decode(view)).toEqual(view);
    const full = {
      ...view,
      relay: "wss://relay.example",
      address: "abc",
      relays: [{ relay: "wss://relay.example", state: "waiting", error: "refused" }],
      invitation: { expiresAt: 5, link: "quotient-link:x" },
      environments: [{ ...environment, address: "def", name: "Laptop", online: true }],
      tasks: [{ ...task, id: "1", status: "escalated", startedAt: 1 }],
    };
    expect(decode(full)).toEqual(full);
    expect(decode({ ...view, invitation: { expiresAt: 5 } }).invitation).toEqual({ expiresAt: 5 });
    expect(() => decode({ ...view, relays: [{ relay: "r", state: "other" }] })).toThrow();
    expect(() => decode({ ...view, tasks: undefined })).toThrow();
  });

  it("accepts each action and refuses incomplete ones", () => {
    const is = Schema.is(QuotientEnvironmentsChange);
    for (const change of [
      { action: "configure", name: "Desk" },
      { action: "configure", relay: null },
      { action: "enable", enabled: false },
      { action: "invite" },
      { action: "cancel_invitation" },
      { action: "accept", link: "quotient-link:x" },
      { action: "forget", address: "abc" },
      { action: "allow_work", address: "abc", allowed: true },
      { action: "reconnect" },
      { action: "stop_task", id: "1" },
    ]) {
      expect(is(change)).toBe(true);
    }
    for (const change of [{ action: "enable" }, { action: "accept" }, { action: "other" }]) {
      expect(is(change)).toBe(false);
    }
  });
});

describe("parseQuotientLink", () => {
  it("accepts a pasted link and names what is wrong otherwise", () => {
    expect(parseQuotientLink("  quotient-link:abc\n")).toEqual({ link: "quotient-link:abc" });
    expect(parseQuotientLink(" ")).toEqual({ problem: "empty" });
    for (const text of ["quotient-link:", "https://example.com", "quotient-link:a b"]) {
      expect(parseQuotientLink(text)).toEqual({ problem: "invalid" });
    }
  });
});

describe("linked environment display", () => {
  it("counts an invitation down until it expires", () => {
    expect(invitationCountdown(600_000, 0)).toBe("10:00");
    expect(invitationCountdown(61_500, 0)).toBe("1:02");
    expect(invitationCountdown(3_723_000, 0)).toBe("1:02:03");
    expect(invitationCountdown(1000, 1000)).toBeNull();
  });

  it("refreshes quickly only while something may change", () => {
    expect(environmentsRefreshInterval(null, 0)).toBe(30_000);
    expect(environmentsRefreshInterval(view, 0)).toBe(30_000);
    const invited = { ...view, invitation: { expiresAt: 10 } };
    expect(environmentsRefreshInterval(invited, 0)).toBe(3_000);
    expect(environmentsRefreshInterval(invited, 10)).toBe(30_000);
    const connecting = { ...view, relays: [{ relay: "r", state: "connecting" as const }] };
    expect(environmentsRefreshInterval(connecting, 0)).toBe(3_000);
    expect(relaysNeedReconnect(connecting)).toBe(true);
    expect(relaysNeedReconnect(view)).toBe(false);
  });

  it("orders environments and tasks", () => {
    expect(
      sortedLinkedEnvironments([
        { ...environment, address: "1", name: "a", online: false },
        { ...environment, address: "2", name: "c", online: true },
        { ...environment, address: "3", name: "b", online: true },
      ]).map((entry) => entry.name),
    ).toEqual(["b", "c", "a"]);
    expect(
      sortedLinkedTasks([
        { ...task, id: "old", status: "ok", startedAt: 1 },
        { ...task, id: "new", status: "error", startedAt: 3 },
        { ...task, id: "live", status: "running", startedAt: 2 },
      ]).map((entry) => entry.id),
    ).toEqual(["live", "new", "old"]);
  });

  it("shortens addresses and keeps peer text on one bounded line", () => {
    expect(shortEnvironmentAddress("abc")).toBe("abc");
    expect(shortEnvironmentAddress("abcdefghijklmnopqrstuvwxyz")).toBe("abcdefgh…wxyz");
    expect(peerText(" a\n\u202eb ")).toBe("a b");
    expect(peerText("x".repeat(100), 10)).toBe(`${"x".repeat(9)}…`);
  });

  it("names every relay state and task status", () => {
    expect(Object.keys(relayStateLabels)).toHaveLength(5);
    expect(Object.keys(linkedTaskStatusLabels)).toHaveLength(5);
  });
});
