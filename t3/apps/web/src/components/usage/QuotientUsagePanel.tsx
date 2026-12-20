import type {
  EnvironmentId,
  ProviderInstanceId,
  QuotientUsageDashboard,
  QuotientUsageWindow,
} from "@t3tools/contracts";
import { formatCount, formatPercent, formatUsageElapsed } from "@t3tools/shared/usageFormat";
import { quotientProviderAppearance } from "@t3tools/client-runtime/provider-clients";
import { useGT, useLocale } from "gt-react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderDriverKind } from "@t3tools/contracts";
import { barColor } from "./UsageLimits";

export function QuotientUsagePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly window: QuotientUsageWindow;
}) {
  const gt = useGT();
  const usage = useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, window: props.window },
    }),
  );
  return (
    <section
      className="mb-6 space-y-4 rounded-lg border p-4 sm:p-5"
      aria-label={gt`Quotient usage`}
    >
      <header className="flex items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <ProviderInstanceIcon
              driverKind={ProviderDriverKind.make("quotient")}
              displayName="Quotient"
            />
            {gt`Quotient usage`}
          </h2>
          <p className="text-xs text-muted-foreground">{props.environmentLabel}</p>
        </div>
        <Button size="sm" variant="outline" onClick={usage.refresh} disabled={usage.isPending}>
          {gt`Refresh`}
        </Button>
      </header>
      {usage.error ? (
        <p className="text-sm text-muted-foreground" role="status">
          {usage.error}
        </p>
      ) : null}
      {!usage.data && !usage.error ? (
        <p className="text-sm text-muted-foreground">{gt`Loading usage…`}</p>
      ) : null}
      {usage.data ? <QuotientUsageReport report={usage.data} /> : null}
    </section>
  );
}

export function QuotientUsageReport({ report }: { readonly report: QuotientUsageDashboard }) {
  const gt = useGT();
  const locale = useLocale();
  const modes = report.modes;
  const maxTokens = Math.max(1, ...modes.map((mode) => mode.measuredTokens + mode.estimatedTokens));
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const count = (value: number) => formatCount(value, locale);
  return (
    <>
      <section className="space-y-2" aria-label={gt`Orchestrator modes`}>
        <h3 className="text-sm font-medium">{gt`Orchestrator modes`}</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          {modes.map((mode) => {
            const label = mode.mode === "efficient" ? gt`Efficient` : gt`Fast`;
            return (
              <article
                key={mode.mode}
                className="min-w-0 space-y-2 rounded-md border bg-muted/20 p-3"
              >
                <h4 className="font-medium">{label}</h4>
                {mode.runs === 0 ? (
                  <p className="text-sm text-muted-foreground">{gt`No finished runs in this period.`}</p>
                ) : (
                  <>
                    <dl className="grid grid-cols-2 gap-2 text-sm tabular-nums">
                      <Metric label={gt`Completed`} value={count(mode.completed)} />
                      <Metric label={gt`Failed`} value={count(mode.failed)} />
                      <Metric label={gt`Cancelled`} value={count(mode.cancelled)} />
                      <Metric
                        label={gt`Average elapsed time`}
                        value={
                          mode.averageElapsedMs === null
                            ? gt`No timing`
                            : formatUsageElapsed(mode.averageElapsedMs, locale)
                        }
                      />
                    </dl>
                    {mode.elapsedSamples < mode.runs ? (
                      <p className="text-xs text-muted-foreground">{gt`Timing recorded for ${{ count: mode.elapsedSamples }} of ${{ total: mode.runs }} runs.`}</p>
                    ) : null}
                    <dl className="grid grid-cols-2 gap-2 text-sm tabular-nums">
                      <Metric label={gt`Measured tokens`} value={count(mode.measuredTokens)} />
                      <Metric label={gt`Estimated tokens`} value={count(mode.estimatedTokens)} />
                    </dl>
                    <div
                      className="flex h-1.5 overflow-hidden rounded-full bg-muted"
                      aria-hidden="true"
                    >
                      <div
                        className="bg-primary"
                        style={{ width: `${(100 * mode.measuredTokens) / maxTokens}%` }}
                      />
                      <div
                        className="bg-primary/40"
                        style={{ width: `${(100 * mode.estimatedTokens) / maxTokens}%` }}
                      />
                    </div>
                  </>
                )}
              </article>
            );
          })}
        </div>
      </section>
      {report.subscriptions.length ? (
        <section className="space-y-2" aria-label={gt`Subscriptions`}>
          <h3 className="text-sm font-medium">{gt`Subscriptions`}</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            {report.subscriptions.map((sub) => {
              const provider = quotientProviderAppearance(sub.provider);
              const color = provider ? barColor(provider.driverKind) : "var(--foreground)";
              return (
                <article
                  key={JSON.stringify([sub.provider, sub.account])}
                  className="min-w-0 space-y-2 rounded-md border p-3"
                >
                  <h4 className="flex items-center gap-2 break-words font-medium capitalize">
                    {provider ? (
                      <ProviderInstanceIcon
                        driverKind={provider.driverKind}
                        displayName={provider.label}
                      />
                    ) : null}
                    <span>
                      {provider?.label ?? sub.provider}
                      {sub.account === "default" ? "" : ` / ${sub.account}`}
                    </span>
                  </h4>
                  <dl className="grid grid-cols-2 gap-2 text-sm tabular-nums">
                    <Metric label={gt`Measured tokens`} value={count(sub.measuredTokens)} />
                    <Metric label={gt`Estimated tokens`} value={count(sub.estimatedTokens)} />
                  </dl>
                  {sub.windows.length ? (
                    <ul className="space-y-1 border-t pt-2 text-sm">
                      {sub.windows.map((quota) => (
                        <li key={quota.window} className="grid gap-1">
                          <div className="flex flex-wrap justify-between gap-x-3">
                            <span className="capitalize">
                              {quota.window === "unknown"
                                ? gt`Quota`
                                : quota.window.replaceAll("_", " ")}
                            </span>
                            <span className="text-end text-muted-foreground">
                              {quota.limited
                                ? gt`Limited`
                                : quota.percent === null
                                  ? gt`Usage unknown`
                                  : formatPercent(quota.percent / 100, 1, locale)}
                              {quota.resetsAt === null || quota.source === "expired" ? null : (
                                <>
                                  {" "}
                                  ·{" "}
                                  {sub.provider === "qoder" && quota.window === "plan"
                                    ? gt`Expires ${{ time: date.format(quota.resetsAt) }}`
                                    : gt`Resets ${{ time: date.format(quota.resetsAt) }}`}
                                </>
                              )}
                            </span>
                          </div>
                          {quota.percent === null ? null : (
                            <div aria-hidden className="h-1 overflow-hidden rounded-full bg-muted">
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${Math.min(100, quota.percent)}%`,
                                  backgroundColor: color,
                                }}
                              />
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm text-muted-foreground">{gt`No quota reading yet.`}</p>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      ) : null}
    </>
  );
}

function Metric({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}
