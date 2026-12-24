import { useAtomValue } from "@effect/atom-react";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AsyncResult } from "effect/reactivity";
import {
  CalendarClockIcon,
  Clock3Icon,
  InboxIcon,
  MoreHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import type {
  EnvironmentId,
  ScheduledTask,
  ScheduledTaskId,
  ScheduledTaskWebhookDeliverySummary,
  ThreadId,
} from "@t3tools/contracts";
import {
  reportedScheduledRunStatus,
  resolveEnvironmentMachineKind,
  scheduledTaskThreadMode,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useLocale, useMessages, Var, plural, part, type Msg } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { requestConfirmDialog } from "../../confirmDialog";
import { Link } from "@tanstack/react-router";
import { ScheduledRelativeLabel } from "./ScheduledRelativeLabel";
import { type EnvironmentPresentation } from "../../state/environments";
import { useQuietThreadShellSelector } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { PageEmptyState } from "../PageEmptyState";
import { ConnectionStatusDot, connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { textDirection } from "~/textDirection";
import { readEnvironmentScope } from "~/state/session";
import { useSettingsScope } from "./SettingsScopeContext";
import { EnvironmentRow, useEnvironmentTransportLabel } from "./EnvironmentRow";
import { SettingsGroup } from "./SettingsGroup";
import { settingsScopeEnvironmentLabel, settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import {
  webhookDeliveryLabel,
  matchesScheduledTaskScope,
  scheduleLabel,
} from "./scheduledTasksSettings.logic";
import { Label } from "../ui/label";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuSeparator } from "../ui/menu";
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription, EmptyMedia } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const SCOPE_SUMMARY_TEMPLATES: Record<string, (values: { environments: string }) => string | Msg> =
  {
    "Not connected:": ({ environments }: { environments: string }) =>
      msg`Not connected: ${{ environments }}`,
    "Loading scheduled tasks on": ({ environments }: { environments: string }) =>
      msg`Loading scheduled tasks on ${{ environments }}`,
    "Could not load scheduled tasks:": ({ environments }: { environments: string }) =>
      msg`Could not load scheduled tasks: ${{ environments }}`,
    "No tasks on": ({ environments }: { environments: string }) =>
      msg`No tasks on ${{ environments }}`,
  };

function deliveryOutcomeVariant(outcome: string) {
  if (outcome === "accepted") return "success";
  if (
    outcome === "duplicate" ||
    outcome === "coalesced" ||
    outcome === "disabled" ||
    outcome === "rate_limited" ||
    outcome === "expired"
  ) {
    return "warning";
  }
  if (outcome === "dispatch_failed" || outcome === "rejected_signature") return "error";
  return "outline";
}

const RUN_STATUS_LABELS: Record<ScheduledTask["lastRunStatus"], string | Msg> = {
  never: msg("Never run"),
  running: msg({ context: "scheduled task run status" })`Running`,
  succeeded: msg("Succeeded"),
  failed: msg({ context: "scheduled task run status" })`Failed`,
};

function statusVariant(status: ScheduledTask["lastRunStatus"]) {
  if (status === "failed") return "error";
  if (status === "succeeded") return "success";
  if (status === "running") return "info";
  return "outline";
}

export function ScheduledTasksSettings(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly taskId?: ScheduledTaskId | undefined;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { scope, environments, connectedEnvironments, environment } = useSettingsScope();
  const linkedEnvironmentId =
    target.environmentId ?? (environment ?? connectedEnvironments[0])?.environmentId;
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("scheduled-tasks")}
        variant="plain"
        description={gt`Quotient only runs messages you chose to send later. You can still delete older tasks.`}
      >
        {scope.kind === "unavailable" ? (
          <SettingsSection title={gt`Unavailable selection`}>
            <SettingsRow title={scope.message} />
          </SettingsSection>
        ) : environments.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Clock3Icon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No environments available</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Connect an environment to manage scheduled tasks.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : environments.length > 1 ? (
          <div className="space-y-8">
            <ScheduledTaskEnvironmentList
              environmentId={linkedEnvironmentId}
              taskId={target.taskId}
            />
          </div>
        ) : (
          <div className="space-y-8">
            {environments.map((entry) => (
              <ScheduledTaskEnvironmentSection
                key={entry.environmentId}
                environment={entry}
                taskId={linkedEnvironmentId === entry.environmentId ? target.taskId : undefined}
              />
            ))}
          </div>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

const scheduledTasksListAtom = environmentAtomList("web-scheduled-tasks-list", (environmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

function ScheduledTaskEnvironmentList({
  environmentId,
  taskId,
}: {
  readonly environmentId: EnvironmentId | undefined;
  readonly taskId: ScheduledTaskId | undefined;
}) {
  const messages = useMessages();
  const gt = useGT();
  const { scope, environments } = useSettingsScope();
  const connectedIds = environments.flatMap((environment) =>
    environment.connection.phase === "connected" && environment.serverConfig !== null
      ? [environment.environmentId]
      : [],
  );
  const queries = useAtomValue(scheduledTasksListAtom(environmentIdsKey(connectedIds)));
  const states = environments.map((environment) => {
    const index = connectedIds.indexOf(environment.environmentId);
    const query = index < 0 ? null : queries[index]!;
    const data = query === null ? null : AsyncResult.getOrElse(query, () => null);
    return {
      environment,
      connected: index >= 0,
      timeZone: data?.timeZone,
      tasks: data?.tasks.filter((task) =>
        matchesScheduledTaskScope(scope, environment.environmentId, task.projectId),
      ),
      error: query?._tag === "Failure" ? formatEnvironmentQueryError(query.cause, messages) : null,
    };
  });
  const linkedState = states.find((state) => state.environment.environmentId === environmentId);
  const linkedTask = linkedState?.tasks?.find((task) => task.id === taskId);

  const loaded = states.filter((state) => state.connected && state.error === null && state.tasks);
  const populated = loaded.filter((state) => state.tasks && state.tasks.length > 0);
  const loading = states.some((state) => state.connected && state.error === null && !state.tasks);
  // Until one machine has tasks to show, rows stand in for the list instead of a status line.
  const placeholder = loading && populated.length === 0;
  const summaries: Record<string, string[]> = {
    "Not connected:": [],
    "Loading scheduled tasks on": [],
    "Could not load scheduled tasks:": [],
    "No tasks on": [],
  };
  for (const { environment, connected, tasks, error } of states) {
    const label = settingsScopeEnvironmentLabel(environment, environments);
    if (!connected) {
      summaries["Not connected:"]!.push(
        `${label} (${connectionStatusTitle(environment.connection, messages)})`,
      );
    } else if (error !== null) {
      summaries["Could not load scheduled tasks:"]!.push(`${label}: ${error}`);
    } else if (!tasks) {
      if (!placeholder) summaries["Loading scheduled tasks on"]!.push(label);
    } else if (tasks.length === 0 && populated.length > 0) {
      summaries["No tasks on"]!.push(label);
    }
  }

  const empty = populated.length === 0 && loaded.length > 0 && !loading;
  return (
    <>
      <SettingsGroup>
        {populated.map(({ environment, tasks, timeZone }) => {
          const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
          return (
            <div key={environment.environmentId} className="divide-y divide-border/50">
              <EnvironmentRow
                kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                label={primary}
                subtitle={
                  <ScheduledTaskEnvironmentSubtitle
                    environment={environment}
                    secondary={secondary}
                  />
                }
              >
                <ConnectionStatusDot
                  dotClassName={connectionPhaseDotClassName(environment.connection.phase)}
                  tooltipText={connectionStatusTitle(environment.connection, messages)}
                />
                <span className="text-xs text-muted-foreground">
                  {connectionStatusTitle(environment.connection, messages)}
                </span>
              </EnvironmentRow>
              {tasks?.map((task) => (
                <ScheduledTaskRow
                  key={task.id}
                  environmentId={environment.environmentId}
                  task={task}
                  timeZone={timeZone}
                />
              ))}
            </div>
          );
        })}
        {taskId && linkedState?.tasks && linkedState.error === null && !linkedTask ? (
          <SettingsRow
            title={gt`Task unavailable`}
            description={gt`This task was deleted or belongs to a different project. Check your project filter.`}
            role="status"
          />
        ) : null}
        {placeholder ? <ScheduledTaskRowsSkeleton /> : null}
        {empty ? (
          <SettingsRow
            title={gt`No scheduled tasks`}
            description={gt`No tasks match this environment and project selection.`}
          />
        ) : null}
        {Object.entries(summaries).map(([label, entries]) => {
          if (entries.length === 0) return null;
          const summary = messages(
            SCOPE_SUMMARY_TEMPLATES[label]?.({ environments: entries.join(", ") }) ?? label,
          );
          return (
            <SharedTooltipTrigger
              key={label}
              render={
                <p
                  className="truncate px-3 py-2.5 text-xs text-muted-foreground sm:px-4"
                  role="status"
                />
              }
              label={summary}
            >
              {summary}
            </SharedTooltipTrigger>
          );
        })}
      </SettingsGroup>
    </>
  );
}

function ScheduledTaskEnvironmentSubtitle({
  environment,
  secondary,
}: {
  readonly environment: EnvironmentPresentation;
  readonly secondary: string;
}) {
  const transport = useEnvironmentTransportLabel(environment);
  return (
    <>
      {secondary && secondary !== transport ? (
        <span className="block truncate">{secondary}</span>
      ) : null}
      <span className="block truncate">{transport}</span>
    </>
  );
}

function ScheduledTaskEnvironmentSection({
  environment,
  taskId,
}: {
  readonly environment: EnvironmentPresentation;
  readonly taskId?: ScheduledTaskId | undefined;
}) {
  const gt = useGT();
  const { scope } = useSettingsScope();
  const connected =
    environment.connection.phase === "connected" && environment.serverConfig !== null;
  const tasksQuery = useEnvironmentQuery(
    connected
      ? serverEnvironment.scheduledTasksLive({
          environmentId: environment.environmentId,
          input: {},
        })
      : null,
    useMessages(),
  );
  const tasks = tasksQuery.data?.tasks.filter((task) =>
    matchesScheduledTaskScope(scope, environment.environmentId, task.projectId),
  );
  const hasAnyTask = (tasksQuery.data?.tasks.length ?? 0) > 0;
  const linkedTask = tasks?.find((task) => task.id === taskId);
  return (
    <>
      <SettingsSection
        title={environment.label}
        hideTitle
        icon={
          <EnvironmentMachineIcon
            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
            className="size-3.5"
          />
        }
      >
        {!connected ? (
          <SettingsRow
            title={gt`Environment disconnected`}
            description={gt`Reconnect ${{ label: environment.label }} to view its scheduled tasks.`}
          />
        ) : tasksQuery.error ? (
          <SettingsRow title={gt`Could not load scheduled tasks`} description={tasksQuery.error} />
        ) : !tasks ? (
          <ScheduledTaskRowsSkeleton />
        ) : (
          <>
            {taskId && !linkedTask ? (
              <SettingsRow
                title={gt`Task unavailable`}
                description={gt`This task was deleted or belongs to a different project. Check your project filter.`}
                role="status"
              />
            ) : null}
            {tasks.length === 0 && hasAnyTask ? (
              <SettingsRow
                title={gt`No scheduled tasks`}
                description={gt`No tasks match this environment and project selection.`}
              />
            ) : tasks.length === 0 ? (
              <PageEmptyState
                className="py-8"
                icon={<CalendarClockIcon />}
                title={gt`No scheduled tasks yet`}
              />
            ) : (
              tasks.map((task) => (
                <ScheduledTaskRow
                  key={task.id}
                  environmentId={environment.environmentId}
                  task={task}
                  timeZone={tasksQuery.data?.timeZone}
                />
              ))
            )}
          </>
        )}
      </SettingsSection>
    </>
  );
}

const SKELETON_ROWS = [0, 1] as const;

function ScheduledTaskRowsSkeleton() {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt`Loading scheduled tasks…`}
      className="divide-y divide-border/50"
    >
      {SKELETON_ROWS.map((row) => (
        <div
          key={row}
          aria-hidden
          className="flex items-center justify-between gap-3 px-3 py-3 sm:px-4"
        >
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton shape="pill" className="h-4 w-40" />
            <Skeleton shape="pill" className="h-3 w-full max-w-sm" />
            <Skeleton shape="pill" className="h-3 w-48" />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Skeleton shape="pill" className="h-5 w-9" />
            <Skeleton className="size-7" />
          </div>
        </div>
      ))}
    </div>
  );
}

function ScheduledTaskRow({
  environmentId,
  task,
  timeZone,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
}) {
  const messages = useMessages();
  const locale = useLocale();
  const gt = useGT();
  const canOperate = useAtomValue(
    serverEnvironment.deleteScheduledTask.permissionAtom(environmentId),
  );
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [busy, setBusy] = useState(false);
  const [deliveriesOpen, setDeliveriesOpen] = useState(false);
  const isWebhook = task.schedule.type === "webhook";
  const runStatus = reportedScheduledRunStatus(task);
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
  });
  const deleteTask = async () => {
    if (busy || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const message = `${gt`Delete "${{ title: task.title }}"?`}\n${gt`This cannot be undone.`}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    setBusy(true);
    const result = await remove({ environmentId, input: { id: task.id } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not delete scheduled task`,
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  return (
    <SettingsRow
      title={<span dir={textDirection(task.title)}>{task.title}</span>}
      description={<span className="line-clamp-2">{task.prompt}</span>}
      status={
        <div className="flex flex-wrap items-center gap-2">
          <span>
            {scheduleLabel(
              task.schedule,
              timestampFormat,
              timeZone,
              task.nextRunAt,
              messages,
              locale,
            )}
          </span>
          {runStatus === "queued" ? (
            <Badge variant="outline">{gt({ context: "scheduled task run status" })`Queued`}</Badge>
          ) : runStatus !== "never" ? (
            <Badge variant={statusVariant(runStatus)}>
              {messages(RUN_STATUS_LABELS[runStatus])}
            </Badge>
          ) : null}
          {task.threadId !== null && scheduledTaskThreadMode(task) !== "new_thread" ? (
            <ScheduledTaskThreadLink environmentId={environmentId} threadId={task.threadId} />
          ) : null}
          {task.lastRunError ? <span className="text-destructive">{task.lastRunError}</span> : null}
        </div>
      }
      control={
        <div className="flex items-center gap-2">
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy || !canOperate}
                  aria-label={gt`Actions for ${{ title: task.title }}`}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              {isWebhook ? (
                <>
                  <MenuItem onClick={() => setDeliveriesOpen(true)}>
                    <InboxIcon />
                    <T>Deliveries</T>
                  </MenuItem>
                  <MenuSeparator />
                </>
              ) : null}
              <MenuItem onClick={() => void deleteTask()}>
                <Trash2Icon />
                <T context="verb, delete the scheduled task">Delete</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
          {deliveriesOpen ? (
            <WebhookDeliveriesDialog
              environmentId={environmentId}
              task={task}
              onClose={() => setDeliveriesOpen(false)}
            />
          ) : null}
        </div>
      }
    />
  );
}

const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title.trim();

function ScheduledTaskThreadLink({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(environmentId, threadId);
  const title = useQuietThreadShellSelector(ref, selectShellTitle);
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      className="max-w-64 truncate underline underline-offset-2 hover:text-foreground"
    >
      {title || gt`Open thread`}
    </Link>
  );
}

function WebhookDeliveriesDialog({
  environmentId,
  task,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly onClose: () => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const deliveriesQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTaskWebhookDeliveries({
      environmentId,
      input: { id: task.id, acceptAnyOutcome: true },
    }),
    messages,
  );
  const [selectedId, setSelectedId] = useState<ScheduledTaskWebhookDeliverySummary["id"] | null>(
    null,
  );
  const selectedQuery = useEnvironmentQuery(
    selectedId === null
      ? null
      : serverEnvironment.scheduledTaskWebhookDelivery({
          environmentId,
          input: { id: task.id, deliveryId: selectedId, acceptAnyOutcome: true },
        }),
    messages,
  );
  const deliveries = deliveriesQuery.data?.deliveries ?? null;
  const selected = selectedQuery.data?.delivery ?? null;
  const error = selectedId === null ? deliveriesQuery.error : selectedQuery.error;
  const taskTitle = <bdi dir={textDirection(task.title)}>{task.title}</bdi>;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              Deliveries · <Var>{taskTitle}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>Recent requests to this task's webhook URL.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          {selectedId !== null && selected === null && selectedQuery.error === null ? (
            <p className="text-sm text-muted-foreground" role="status">
              <T>Loading delivery…</T>
            </p>
          ) : selected ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge
                  variant={deliveryOutcomeVariant(
                    selected.pendingWindow ? "coalesced" : selected.outcome,
                  )}
                >
                  {webhookDeliveryLabel(selected, messages)}
                </Badge>
                <span>
                  {selected.method} · <ScheduledRelativeLabel value={selected.receivedAt} />
                </span>
                {selected.signatureVerified ? (
                  <span className="text-muted-foreground">
                    <T>Signature verified</T>
                  </span>
                ) : null}
              </div>
              {selected.error ? (
                <p
                  className={
                    selected.outcome === "filtered"
                      ? "text-sm text-muted-foreground"
                      : "text-sm text-destructive"
                  }
                >
                  {selected.error}
                </p>
              ) : null}
              <DeliveryBlock
                title={selected.pendingWindow ? gt`Scheduled run` : gt`Prompt sent to the agent`}
              >
                {selected.renderedPrompt ??
                  (selected.pendingWindow
                    ? gt`Run scheduled when the window closes; no run started yet.`
                    : gt`No run was started for this request.`)}
              </DeliveryBlock>
              {selected.missingFields.length > 0 ? (
                <p className="text-sm text-muted-foreground">
                  {gt`Empty placeholders: ${{ fields: selected.missingFields.join(", ") }}`}
                </p>
              ) : null}
              <DeliveryBlock title={gt`Headers`}>
                {Object.entries(selected.headers)
                  .map(([name, value]) => `${name}: ${value}`)
                  .join("\n")}
              </DeliveryBlock>
              {selected.query ? (
                <DeliveryBlock title={gt`Query`}>{selected.query}</DeliveryBlock>
              ) : null}
              <DeliveryBlock title={selected.bodyTruncated ? gt`Body (truncated)` : gt`Body`}>
                {selected.body || gt`(empty)`}
              </DeliveryBlock>
            </div>
          ) : selectedId !== null ? null : deliveries === null ? (
            <p className="text-sm text-muted-foreground" role="status">
              <T>Loading deliveries…</T>
            </p>
          ) : deliveries.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No requests yet.</T>
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {deliveries.map((delivery) => (
                <li key={delivery.id}>
                  <button
                    type="button"
                    className="flex w-full flex-wrap items-center gap-2 py-2 text-left text-sm hover:bg-accent/40"
                    onClick={() => setSelectedId(delivery.id)}
                  >
                    <Badge
                      variant={deliveryOutcomeVariant(
                        delivery.pendingWindow ? "coalesced" : delivery.outcome,
                      )}
                    >
                      {webhookDeliveryLabel(delivery, messages)}
                    </Badge>
                    <span>{delivery.method}</span>
                    <span className="text-muted-foreground">
                      <ScheduledRelativeLabel value={delivery.receivedAt} />
                    </span>
                    {delivery.outcome === "filtered" && delivery.error ? (
                      <span className="text-muted-foreground">{delivery.error}</span>
                    ) : null}
                    {delivery.missingFields.length > 0 ? (
                      <span className="text-muted-foreground">
                        {gt`${plural(
                          { count: delivery.missingFields.length },
                          {
                            one: part`${{ count: delivery.missingFields.length }} empty placeholder`,
                            other: part`${{ count: delivery.missingFields.length }} empty placeholders`,
                          },
                        )}`}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          {selectedId !== null ? (
            <Button variant="outline" size="sm" onClick={() => setSelectedId(null)}>
              <T>Back</T>
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={deliveriesQuery.isPending}
              onClick={deliveriesQuery.refresh}
            >
              <T>Refresh</T>
            </Button>
          )}
          <DialogClose render={<Button size="sm" />}>
            <T>Done</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DeliveryBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <Label>{title}</Label>
      <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap break-all">
        {children}
      </pre>
    </div>
  );
}
