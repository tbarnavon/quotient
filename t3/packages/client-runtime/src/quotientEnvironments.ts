/** Devices: status text, ordering and countdowns for paired devices, on web and mobile. */
import type { QuotientLinkedTask } from "@t3tools/contracts";
import { msg } from "gt-i18n";

export const linkedTaskStatusLabels: Record<QuotientLinkedTask["status"], string> = {
  running: msg("Running"),
  ok: msg("Done"),
  error: msg("Failed"),
  cancelled: msg("Stopped"),
  escalated: msg("Needs attention"),
};

/** A device's name or a task's title on one line, cut to fit dialogs and accessibility labels. */
export function peerText(text: string, max = 80): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const characters = Array.from(line);
  return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : line;
}

/** Time left as `m:ss`, or null once the invitation expired. */
export function invitationCountdown(expiresAt: number, now: number): string | null {
  const seconds = Math.ceil((expiresAt - now) / 1000);
  if (seconds <= 0) return null;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const two = (value: number) => String(value).padStart(2, "0");
  const rest = two(seconds % 60);
  return hours > 0 ? `${hours}:${two(minutes)}:${rest}` : `${minutes}:${rest}`;
}

/** Running work first, then the most recently started. */
export function sortedLinkedTasks(
  tasks: ReadonlyArray<QuotientLinkedTask>,
): ReadonlyArray<QuotientLinkedTask> {
  return [...tasks].sort(
    (a, b) =>
      Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt,
  );
}
