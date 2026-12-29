import { useAtomValue } from "@effect/atom-react";
import { quotientProjectRows } from "@t3tools/client-runtime/quotient-usage";
import type { QuotientUsageWindow, UsageProviderKind } from "@t3tools/contracts";
import { formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, useLocale, useMessages } from "gt-react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { Button } from "../ui/button";
import type { QuotientSource } from "./QuotientForecast";

function projectUsageAtom(source: QuotientSource, window: QuotientUsageWindow) {
  return serverEnvironment.quotientProjectUsage({
    environmentId: source.environmentId,
    input: { instanceId: source.instanceId, window },
  });
}

export function refreshQuotientProjects(
  sources: readonly QuotientSource[],
  window: QuotientUsageWindow,
) {
  for (const source of sources) appAtomRegistry.refresh(projectUsageAtom(source, window));
}

const projectReportsAtom = Atom.family((key: string) => {
  const { sources, window } = JSON.parse(key) as {
    readonly sources: readonly QuotientSource[];
    readonly window: QuotientUsageWindow;
  };
  return Atom.make((get) =>
    sources.map((source) => ({ source, result: get(projectUsageAtom(source, window)) })),
  );
});

/** Recorded tokens of each project. It reads the Quotient core only, so it says what it leaves out. */
export function QuotientProjectBreakdown({
  sources,
  window,
  hiddenProviders,
  showingCost,
  missingEnvironments,
}: {
  readonly sources: readonly QuotientSource[];
  readonly window: QuotientUsageWindow;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  /** The page shows costs, which projects do not have. */
  readonly showingCost: boolean;
  /** Selected environments that cannot report projects. */
  readonly missingEnvironments: readonly string[];
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const reports = useAtomValue(projectReportsAtom(JSON.stringify({ sources, window })));
  const answered = reports.map(({ source, result }) => ({
    ...source,
    result,
    usage: AsyncResult.getOrElse(result, () => null),
  }));
  const rows = quotientProjectRows(
    answered.flatMap(({ usage, ...source }) => (usage ? [{ ...source, usage }] : [])),
    hiddenProviders,
  );
  const sum = rows.reduce((total, row) => total + row.total, 0);
  const peak = rows[0]?.total ?? 0;
  const several = new Set(sources.map((source) => source.environmentId)).size > 1;
  const loading = answered.some(({ result }) => result._tag === "Initial");
  const failed = answered.flatMap((report) =>
    report.result._tag === "Failure" ? [{ ...report, cause: report.result.cause }] : [],
  );
  const outdated = [
    ...new Set(
      answered
        .filter(({ result }) => result._tag === "Success" && result.value === null)
        .map((report) => report.environmentLabel),
    ),
  ];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1 text-xs text-muted-foreground">
        <p>
          <T>Quotient chats only. Other usage on this page is not included.</T>
        </p>
        {showingCost ? (
          <p>
            <T>Costs are not available by project. Tokens are shown.</T>
          </p>
        ) : null}
        {outdated.map((environment) => (
          <p key={environment}>
            {gt`Update the Quotient server on ${{ environment }} to see usage by project.`}
          </p>
        ))}
        {missingEnvironments.length > 0 ? (
          <p>{gt`Not included: ${{ environments: missingEnvironments.join(", ") }}`}</p>
        ) : null}
        {failed.map((report) => (
          <div
            key={JSON.stringify([report.environmentId, report.instanceId])}
            role="alert"
            className="flex flex-wrap items-center gap-2"
          >
            <span className="text-destructive-foreground">
              {gt`${{ environment: report.environmentLabel }}: ${{ error: formatEnvironmentQueryError(report.cause, m) }}`}
            </span>
            <Button
              size="xs"
              variant="outline"
              onClick={() => refreshQuotientProjects([report], window)}
            >
              {gt`Retry`}
            </Button>
          </div>
        ))}
        {loading ? <p role="status">{gt`Loading…`}</p> : null}
      </div>
      <div
        className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        role="region"
        aria-label={gt`Usage breakdown by project`}
        tabIndex={0}
      >
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
              <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
              <th className="w-full py-2 text-left font-normal">
                <T>Project</T>
              </th>
              <th className="py-2 pl-4 font-normal">
                <T context="input tokens">Input</T>
              </th>
              <th className="py-2 pl-4 font-normal">
                <T>Cache read</T>
              </th>
              <th className="py-2 pl-4 font-normal">
                <T>Cache write</T>
              </th>
              <th className="py-2 pl-4 font-normal">
                <T>Output</T>
              </th>
              <th className="py-2 pl-4 font-normal">
                <T context="column heading, percentage share">Share</T>
              </th>
              <th className="py-2 pr-2 pl-4 font-normal">
                <T>Tokens</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              // Without an answer, the lines above say why there is nothing.
              answered.some(({ usage }) => usage !== null) ? (
                <tr>
                  <td colSpan={8} className="py-6 text-center text-muted-foreground">
                    <T>No activity in this window.</T>
                  </td>
                </tr>
              ) : null
            ) : (
              rows.map((row, index) => (
                <tr
                  key={row.key}
                  className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50"
                >
                  <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                  <td
                    className="min-w-40 py-2.5 text-left whitespace-normal"
                    title={row.path ?? undefined}
                  >
                    <div className="text-foreground">{row.name ?? gt`No project`}</div>
                    {row.path === null ? null : (
                      <div className="text-xs break-all">
                        {several ? `${row.environmentLabel} · ${row.path}` : row.path}
                      </div>
                    )}
                    {row.total > 0 ? (
                      <div aria-hidden className="mt-1.5 h-0.5 max-w-48">
                        <div
                          className="h-full rounded-full bg-muted-foreground"
                          style={{ width: `max(0.5rem, ${(row.total / peak) * 100}%)` }}
                        />
                      </div>
                    ) : null}
                  </td>
                  <td className="py-2.5 pl-4">{formatTokens(row.input, locale)}</td>
                  <td className="py-2.5 pl-4">{formatTokens(row.cacheRead, locale)}</td>
                  <td className="py-2.5 pl-4">{formatTokens(row.cacheWrite, locale)}</td>
                  <td className="py-2.5 pl-4">{formatTokens(row.output, locale)}</td>
                  <td className="py-2.5 pl-4">
                    {formatPercent(sum === 0 ? 0 : row.total / sum, undefined, locale)}
                  </td>
                  <td className="py-2.5 pr-2 pl-4 text-foreground">
                    {formatTokens(row.total, locale)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
