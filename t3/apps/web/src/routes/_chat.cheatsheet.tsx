import { createFileRoute } from "@tanstack/react-router";

import { ModelCheatSheetPage } from "../components/cheatsheet/ModelCheatSheetPage";

export const Route = createFileRoute("/_chat/cheatsheet")({
  component: ModelCheatSheetPage,
});
