import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ModelCheatSheetCard } from "./modelCheatSheet.ts";

const decode = Schema.decodeUnknownSync(ModelCheatSheetCard);
const card = {
  provider: "claude",
  model: "sonnet",
  name: "Sonnet",
  offered: true,
  blocked: false,
  catalogIds: ["claude-sonnet"],
  accounts: ["default"],
  cliVersion: null,
  loggedIn: null,
  canOrchestrate: true,
  adapter: null,
  cost: { relativeCost: 1, creditMultiplier: null },
  vision: null,
  contextTokens: null,
  items: [],
  notes: [],
  measured: { windowDays: 30, minRuns: 3, rateLimitHits: 0, byTask: [] },
  routing: [],
  researchedAt: null,
  researchDue: true,
};

describe("model cheat-sheet evidence", () => {
  it("decodes cards returned by older cores", () => {
    expect(decode(card)).toEqual(card);
  });

  it("preserves evaluation results and the relative cost basis", () => {
    const result = {
      samples: 3,
      gradedSamples: 2,
      passed: 1,
      averageTokens: null,
      averageDurationMs: 1200.5,
    };
    const evidence = {
      ...card,
      cost: { ...card.cost, relativeCost: 1.25, basis: "measured", cases: 3 },
      evaluation: { ...result, bySize: [{ size: "small", ...result }] },
    };
    expect(decode(evidence)).toEqual(evidence);
  });
});
