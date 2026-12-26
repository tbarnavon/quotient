import { describe, expect, it } from "@effect/vitest";

import { quotientChatTarget } from "./quotientChatUsage.ts";

const projection = {
  thread: { activeProviderThreadId: "active" },
  providerThreads: [
    { id: "active", providerInstanceId: "work", nativeThreadRef: { nativeId: "chat-2" } },
  ],
  providerTurns: [
    { providerThreadId: "active", completedAt: {} },
    { providerThreadId: "active", completedAt: null },
    { providerThreadId: "earlier", completedAt: {} },
  ],
} as unknown as NonNullable<Parameters<typeof quotientChatTarget>[0]>;

const providers = (driver: string) =>
  [{ instanceId: "work", driver }] as unknown as Parameters<typeof quotientChatTarget>[1];

describe("quotientChatTarget", () => {
  it("follows the current session and counts its ended turns", () => {
    expect(quotientChatTarget(projection, providers("quotient"))).toEqual({
      instanceId: "work",
      chatId: "chat-2",
      endedTurns: 1,
    });
  });

  it("is empty for other agents and before a thread has loaded", () => {
    expect(quotientChatTarget(projection, providers("codex"))).toBeNull();
    expect(quotientChatTarget(null, providers("quotient"))).toBeNull();
  });
});
