import { createFileRoute } from "@tanstack/react-router";

import { ModelCheatSheetPage } from "../components/cheatsheet/ModelCheatSheetPage";

export const Route = createFileRoute("/_chat/cheatsheet")({
  validateSearch: (raw: Record<string, unknown>): { tab?: "prompting" } =>
    raw.tab === "prompting" ? { tab: "prompting" } : {},
  component: ModelCheatSheetPage,
});
