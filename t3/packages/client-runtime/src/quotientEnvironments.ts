/** Linked Quotient environments: link checks, ordering and status text for web and mobile. */
import type {
  QuotientEnvironmentsView,
  QuotientLinkedEnvironment,
  QuotientLinkedTask,
  QuotientRelayState,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";

export const QUOTIENT_LINK_PREFIX = "quotient-link:";

export type QuotientLinkProblem = "empty" | "invalid";

export type QuotientLinkResult =
  | { readonly link: string }
  | { readonly problem: QuotientLinkProblem };

/** Reads a pasted invitation link. The core checks what follows the prefix. */
export function parseQuotientLink(text: string): QuotientLinkResult {
  const link = text.trim();
  if (link === "") return { problem: "empty" };
  if (
    !link.startsWith(QUOTIENT_LINK_PREFIX) ||
    link.length === QUOTIENT_LINK_PREFIX.length ||
    /\s/.test(link)
  ) {
    return { problem: "invalid" };
  }
  return { link };
}

export const relayStateLabels: Record<QuotientRelayState, string> = {
  connecting: msg("Connecting"),
  ready: msg("Connected"),
  waiting: msg("Waiting to reconnect"),
  replaced: msg("Replaced by another connection"),
  closed: msg("Disconnected"),
};

export const linkedTaskStatusLabels: Record<QuotientLinkedTask["status"], string> = {
  running: msg("Running"),
  ok: msg("Done"),
  error: msg("Failed"),
  cancelled: msg("Stopped"),
  escalated: msg("Needs attention"),
};

/** A peer's name or title on one line, cut to fit dialogs and accessibility labels. */
export function peerText(text: string, max = 80): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const characters = Array.from(line);
  return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : line;
}

export function shortEnvironmentAddress(address: string): string {
  return address.length > 16 ? `${address.slice(0, 8)}…${address.slice(-4)}` : address;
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

/** Often while a pairing or a connection may change the view at any moment, slowly otherwise. */
export function environmentsRefreshInterval(
  view: QuotientEnvironmentsView | null,
  now: number,
): number {
  if (view === null) return 30_000;
  const inviting = view.invitation !== null && view.invitation.expiresAt > now;
  return inviting || view.relays.some((relay) => relay.state === "connecting") ? 3_000 : 30_000;
}

export function relaysNeedReconnect(view: QuotientEnvironmentsView): boolean {
  return view.relays.some((relay) => relay.state !== "ready");
}

/** Online first, then by name. */
export function sortedLinkedEnvironments(
  environments: ReadonlyArray<QuotientLinkedEnvironment>,
): ReadonlyArray<QuotientLinkedEnvironment> {
  return [...environments].sort(
    (a, b) =>
      Number(b.online) - Number(a.online) ||
      a.name.localeCompare(b.name) ||
      a.address.localeCompare(b.address),
  );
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
