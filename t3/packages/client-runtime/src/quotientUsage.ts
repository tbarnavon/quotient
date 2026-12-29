import type { QuotientProjectUsage, QuotientUsageDashboard } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  quotaForecastRows,
  quotaRateRows,
  quotientProviderAppearance,
  subscriptionName,
} from "./providerClients.ts";

export { subscriptionName };

export type QuotaState = "fine" | "tight" | "out";

/** A limit that lasts until its reset is still tight with this little left. */
const TIGHT_PERCENT_LEFT = 20;

/** Ties a forecast to the limit card it is about: the environment and the window id. */
export const quotaKey = (environmentId: string, windowId: string) =>
  `${environmentId}\n${windowId}`;

export interface QuotaCard {
  readonly members: ReadonlyArray<{
    readonly window: { readonly id: string };
    readonly account: {
      readonly displayName?: string | null;
      readonly environments: ReadonlyArray<{ readonly environmentId: string }>;
    };
  }>;
}

/** The account each forecast of a card is about, by key; null where the card has only one. */
export function quotaCardAccounts(pool: QuotaCard): ReadonlyMap<string, string | null> {
  return new Map(
    pool.members.flatMap((member) =>
      quotaCardKeys({ members: [member] }).map((key) => [
        key,
        pool.members.length > 1 ? (member.account.displayName ?? null) : null,
      ]),
    ),
  );
}

export function quotaCardKeys(pool: QuotaCard): string[] {
  return pool.members.flatMap(({ window, account }) =>
    account.environments.map(({ environmentId }) => quotaKey(environmentId, window.id)),
  );
}

/** The Quotient provider pools every subscription, whose window labels do not say which is which. */
export function quotaWindowTitle(driver: string, windowId: string, label: string): string {
  if (driver !== "quotient") return label;
  const provider = windowId.split("/")[0]!;
  return `${quotientProviderAppearance(provider)?.label ?? provider} · ${label}`;
}

/** Forecasts by urgency. `windowId` is the id of the matching limit window. */
export function quotientForecasts(dashboard: QuotientUsageDashboard | null) {
  return quotaForecastRows(dashboard).map((row) => {
    const state: QuotaState =
      row.reachesAt !== null
        ? "out"
        : 100 - row.percent <= TIGHT_PERCENT_LEFT
          ? "tight"
          : "fine";
    return { ...row, windowId: (JSON.parse(row.key) as [string, string]).join("/"), state };
  });
}

export type QuotientForecast = ReturnType<typeof quotientForecasts>[number];

export function quotaForecastText(
  { state, reachesAt }: Pick<QuotientForecast, "state" | "reachesAt">,
  now: number,
  locale: string,
  resolve: M,
): string {
  if (state === "fine") return resolve(msg("At this pace, lasts until the reset."));
  if (state === "tight") {
    return resolve(msg("Tight: little is left, but it should last until the reset."));
  }
  if (reachesAt === null || reachesAt <= now) {
    return resolve(msg("At this pace, runs out any moment, before the reset."));
  }
  // Rounded to the hour: the pace is too rough an estimate for minutes.
  const when = new Intl.DateTimeFormat(locale, { weekday: "short", hour: "numeric" }).format(
    reachesAt,
  );
  return resolve(msg`At this pace, runs out around ${{ when }}, before the reset.`);
}

/** Rate estimates per subscription, the costliest model first. */
export function quotaRateGroups(dashboard: QuotientUsageDashboard | null) {
  const groups = new Map<string, ReturnType<typeof quotaRateRows>>();
  for (const row of quotaRateRows(dashboard)) {
    const rows = groups.get(row.subscription);
    if (rows) rows.push(row);
    else groups.set(row.subscription, [row]);
  }
  return [...groups]
    .map(([subscription, rows]) => ({
      subscription,
      name: subscriptionName(subscription, dashboard?.emails),
      rows: [...rows].sort(
        (a, b) =>
          (b.weekly ?? -1) - (a.weekly ?? -1) ||
          (b.fiveHour ?? -1) - (a.fiveHour ?? -1) ||
          a.model.localeCompare(b.model),
      ),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function formatQuotaRate(value: number | undefined, locale: string): string {
  if (value === undefined) return "–";
  return new Intl.NumberFormat(locale, { style: "percent", maximumSignificantDigits: 2 }).format(
    value / 100,
  );
}

interface QuotientProjectRow {
  readonly key: string;
  /** Null for every chat without a project. */
  readonly path: string | null;
  /** The project's title, else its folder's name; null for chats without a project. */
  readonly name: string | null;
  /** Null for chats without a project, which share one row across environments. */
  readonly environmentLabel: string | null;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly total: number;
}

/**
 * The project rows of every answering environment, most used first. A core that two environments
 * reach counts once. The same path in two environments is two folders on two computers.
 */
export function quotientProjectRows(
  reports: readonly {
    readonly environmentId: string;
    readonly environmentLabel: string;
    readonly usage: QuotientProjectUsage;
  }[],
  hiddenProviders: ReadonlySet<string>,
): readonly QuotientProjectRow[] {
  const counted = new Set<string>();
  const rows = new Map<string, QuotientProjectRow>();
  for (const { environmentId, environmentLabel, usage } of reports) {
    // Two instances or environments can reach one core; a core without records has no rows.
    if (counted.has(usage.source)) continue;
    counted.add(usage.source);
    for (const row of usage.rows) {
      if (hiddenProviders.has(row.provider)) continue;
      const key = JSON.stringify(row.path === null ? null : [environmentId, row.path]);
      const previous = rows.get(key);
      const input = (previous?.input ?? 0) + row.input;
      const output = (previous?.output ?? 0) + row.output;
      const cacheRead = (previous?.cacheRead ?? 0) + row.cacheRead;
      const cacheWrite = (previous?.cacheWrite ?? 0) + row.cacheWrite;
      rows.set(key, {
        key,
        path: row.path,
        name:
          row.path === null
            ? null
            : (row.title ?? row.path.split(/[\\/]/).filter(Boolean).at(-1) ?? row.path),
        environmentLabel: row.path === null ? null : environmentLabel,
        input,
        output,
        cacheRead,
        cacheWrite,
        total: input + output + cacheRead + cacheWrite,
      });
    }
  }
  return [...rows.values()].sort(
    (left, right) => right.total - left.total || (left.path ?? "").localeCompare(right.path ?? ""),
  );
}
