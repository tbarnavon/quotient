import { msg } from "gt-i18n";

export const OPTIONAL_NAVIGATION_ENTRIES = [
  "overview",
  "pullRequests",
  "issues",
  "usage",
  "cheatSheet",
] as const;

export const NAVIGATION_ENTRY_LABELS = {
  overview: msg({ context: "sidebar link to the page of all running chats" })`Overview`,
  pullRequests: msg("Pull requests"),
  issues: msg({ context: "sidebar link to the list of issues" })`Issues`,
  usage: msg("Usage"),
  cheatSheet: msg("Model cheat sheet"),
};
