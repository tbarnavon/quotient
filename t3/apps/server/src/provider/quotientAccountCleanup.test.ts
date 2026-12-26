import { describe, expect, it } from "vite-plus/test";

import { claudeEntries, initialCleanupState, observeEntries } from "./quotientAccountCleanup.ts";

describe("claudeEntries", () => {
  it("keeps every entry the file still names when the settings fell back to defaults", () => {
    expect(
      claudeEntries(
        { providerInstances: {} },
        { providerInstances: { work: { driver: "quotientClaude" }, other: { driver: "codex" } } },
      ),
    ).toEqual(["quotientClaude", "work"]);
  });
});

describe("observeEntries", () => {
  const list = (...named: ReadonlyArray<string>) => ({
    entries: ["quotientClaude", ...named],
    named,
  });

  it("reports only entries that disappear between two lists it read", () => {
    const first = observeEntries(initialCleanupState, list("work", "other"));
    expect(first.named).toEqual(["work", "other"]);
    expect(first.removed).toEqual([]);
    expect(observeEntries(first, list("work")).removed).toEqual(["other"]);
  });

  it("removes nothing for a missing or reset file, then or afterwards", () => {
    const first = observeEntries(initialCleanupState, list("work"));
    const lost = observeEntries(first, undefined);
    expect(observeEntries(lost, list()).removed).toEqual([]);
    expect(observeEntries(lost, list()).named).toBeUndefined();
    // Missing at startup: the next list is not a startup list.
    const missing = observeEntries(initialCleanupState, undefined);
    expect(observeEntries(missing, list()).named).toBeUndefined();
  });
});
