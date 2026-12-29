import { useAtomValue } from "@effect/atom-react";
import { quotientProjectRows } from "@t3tools/client-runtime/quotient-usage";
import type { QuotientUsageWindow, UsageProviderKind } from "@t3tools/contracts";
import { formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { appAtomRegistry } from "../../state/atom-registry";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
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
export function QuotientProjects({
  sources,
  window,
  hiddenProviders,
  showingCost,
  missingEnvironments,
}: {
  readonly sources: readonly QuotientSource[];
  readonly window: QuotientUsageWindow;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  /** The screen shows costs, which projects do not have. */
  readonly showingCost: boolean;
  /** Selected environments that cannot report projects. */
  readonly missingEnvironments: readonly string[];
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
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
  const note = "text-sm text-foreground-muted";

  return (
    <View className="gap-3">
      <Text className={note}>
        {gt`Quotient chats only. Other usage on this page is not included.`}
      </Text>
      {showingCost ? (
        <Text className={note}>{gt`Costs are not available by project. Tokens are shown.`}</Text>
      ) : null}
      {outdated.map((environment) => (
        <Text key={environment} className={note}>
          {gt`Update the Quotient server on ${{ environment }} to see usage by project.`}
        </Text>
      ))}
      {missingEnvironments.length > 0 ? (
        <Text className={note}>
          {gt`Not included: ${{ environments: missingEnvironments.join(", ") }}`}
        </Text>
      ) : null}
      {failed.map((report) => (
        <View
          key={JSON.stringify([report.environmentId, report.instanceId])}
          className="flex-row flex-wrap items-center gap-2"
        >
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {gt`${{ environment: report.environmentLabel }}: ${{ error: formatEnvironmentQueryError(report.cause, m) }}`}
          </Text>
          <Button
            size="compact"
            label={gt`Retry`}
            onPress={() => refreshQuotientProjects([report], window)}
          />
        </View>
      ))}
      {loading ? <Text className={note}>{gt`Loading…`}</Text> : null}
      {/* Without an answer, the lines above say why there is nothing. */}
      {rows.length === 0 && answered.some(({ usage }) => usage !== null) ? (
        <Text className={note}>{gt`No activity in this window.`}</Text>
      ) : null}
      {rows.map((row) => {
        const name = row.name ?? gt`No project`;
        const path =
          row.path === null ? null : several ? `${row.environmentLabel} · ${row.path}` : row.path;
        const tokens = formatTokens(row.total, locale);
        const share = formatPercent(sum === 0 ? 0 : row.total / sum, undefined, locale);
        const detail = gt`Input ${{ input: formatTokens(row.input, locale) }} · Cache read ${{ cacheRead: formatTokens(row.cacheRead, locale) }} · Cache write ${{ cacheWrite: formatTokens(row.cacheWrite, locale) }} · Output ${{ output: formatTokens(row.output, locale) }}`;
        return (
          <View
            key={row.key}
            accessible
            accessibilityLabel={[name, path, gt`${{ tokens }} tokens`, share, detail]
              .filter(Boolean)
              .join(", ")}
            className="gap-1"
          >
            <View className="flex-row items-start gap-3">
              <View className="min-w-0 flex-1">
                <Text className="text-base font-t3-medium text-foreground" numberOfLines={2}>
                  {name}
                </Text>
                {path === null ? null : <Text className={note}>{path}</Text>}
              </View>
              <View className="items-end">
                <Text className="text-base font-t3-medium tabular-nums text-foreground">
                  {tokens}
                </Text>
                <Text className={`${note} tabular-nums`}>{share}</Text>
              </View>
            </View>
            {row.total > 0 ? (
              <View
                className="h-0.5 min-w-2 rounded-full bg-foreground-muted"
                style={{ width: `${(row.total / peak) * 100}%` }}
              />
            ) : null}
            <Text className={`${note} tabular-nums`}>{detail}</Text>
          </View>
        );
      })}
    </View>
  );
}
