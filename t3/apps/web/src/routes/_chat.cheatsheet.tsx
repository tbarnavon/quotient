import { createFileRoute } from "@tanstack/react-router";

import {
  ModelCheatSheetPage,
  type CheatSheetTab,
} from "../components/cheatsheet/ModelCheatSheetPage";

const TABS: ReadonlyArray<CheatSheetTab> = ["review", "models", "guides", "briefs"];

export const Route = createFileRoute("/_chat/cheatsheet")({
  // "prompting" is the old name of the Guides tab, kept for saved links.
  validateSearch: (raw: Record<string, unknown>): { tab?: CheatSheetTab } => {
    const tab = raw.tab === "prompting" ? "guides" : TABS.find((entry) => entry === raw.tab);
    return tab ? { tab } : {};
  },
  component: ModelCheatSheetPage,
});
