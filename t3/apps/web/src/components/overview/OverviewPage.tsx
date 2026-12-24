import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { findLatestTaskList } from "@t3tools/client-runtime/state/task-list";
import { groupThreadOverview } from "@t3tools/client-runtime/state/thread-overview";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, LayoutListIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import {
  useProjects,
  useQuietThreadProjection,
  useVisibleThreadShells,
} from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ThreadDetailsTasks } from "../chat/ThreadDetailsTasks";
import { PageEmptyState } from "../PageEmptyState";
import { RelativeTime } from "../RelativeTime";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

/** Every running chat on every connected server, with how far its task list is. */
export function OverviewPage() {
  const gt = useGT();
  const threads = useVisibleThreadShells();
  const projects = useProjects();
  const [openedAt] = useState(() => Date.now());
  const { needsYou, working, finished } = groupThreadOverview(threads, openedAt);
  const projectTitles = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const sections = [
    { key: "needs-you", title: gt`Needs you`, threads: needsYou },
    { key: "working", title: gt`Working`, threads: working },
    { key: "finished", title: gt`Finished in the last day`, threads: finished },
  ].filter((section) => section.threads.length > 0);

  return (
    <SidebarInset
      {...workspaceAreaProps("overview", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="truncate text-sm font-medium">
            <T context="title of the page of all running chats">Overview</T>
          </h1>
        </WorkspacePageHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer>
            {sections.length === 0 ? (
              <PageEmptyState
                className="pt-16"
                icon={<LayoutListIcon />}
                title={gt`Nothing is running`}
                description={gt`Chats that work, wait for you or just finished show here with their tasks.`}
              />
            ) : (
              sections.map((section) => (
                <section key={section.key} aria-labelledby={`overview-${section.key}`}>
                  <h2
                    id={`overview-${section.key}`}
                    className="mb-2 text-xs font-medium text-muted-foreground"
                  >
                    {section.title} <span className="tabular-nums">{section.threads.length}</span>
                  </h2>
                  <ul className="flex flex-col gap-2">
                    {section.threads.map((thread) => (
                      <OverviewRow
                        key={`${thread.environmentId}:${thread.id}`}
                        thread={thread}
                        projectTitle={
                          projectTitles.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                        }
                      />
                    ))}
                  </ul>
                </section>
              ))
            )}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}

function OverviewRow({
  thread,
  projectTitle,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly projectTitle: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const status = resolveThreadStatusPill({ thread });
  const progress = thread.taskProgress ?? null;
  const endedAt = thread.latestRun?.completedAt ?? null;
  return (
    <li className="rounded-xl border border-border/60 bg-card/40 shadow-xs/5">
      <div className="flex items-start gap-2 p-3">
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(ref)}
          className="flex min-w-0 flex-1 flex-col gap-1 rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate text-sm font-medium text-foreground">
              {thread.title}
            </span>
            {projectTitle === null ? null : (
              <span className="shrink-0 truncate text-xs text-muted-foreground">
                {projectTitle}
              </span>
            )}
          </span>
          <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            {status === null ? null : (
              <span className={cn("flex shrink-0 items-center gap-1.5", status.colorClass)}>
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 rounded-full",
                    status.dotClass,
                    status.pulse && "animate-pulse",
                  )}
                />
                {m(status.label)}
              </span>
            )}
            {progress === null ? (
              endedAt === null ? null : (
                <RelativeTime timestamp={endedAt} />
              )
            ) : (
              <span className="min-w-0 truncate">{progress.current ?? gt`All done`}</span>
            )}
          </span>
        </Link>
        {progress === null ? null : (
          <Button
            variant="ghost-muted"
            size="micro"
            aria-expanded={expanded}
            aria-label={
              expanded
                ? gt`Collapse tasks, ${{ done: progress.completed }} of ${{ total: progress.total }} completed`
                : gt`Expand tasks, ${{ done: progress.completed }} of ${{ total: progress.total }} completed`
            }
            onClick={() => setExpanded((value) => !value)}
          >
            <span className="tabular-nums">
              {progress.completed}/{progress.total}
            </span>
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
            />
          </Button>
        )}
      </div>
      {progress === null ? null : (
        <div
          role="progressbar"
          aria-label={gt`Tasks`}
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.completed}
          className="mx-3 mb-3 h-1 overflow-hidden rounded-full bg-muted"
        >
          <div
            className="h-full rounded-full bg-primary"
            style={{ width: `${(progress.completed / progress.total) * 100}%` }}
          />
        </div>
      )}
      {expanded ? <OverviewTasks thread={thread} /> : null}
    </li>
  );
}

/** The steps live in the thread itself, so they load only for a row the user opens. */
function OverviewTasks({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const projection = useQuietThreadProjection(scopeThreadRef(thread.environmentId, thread.id));
  const plan = findLatestTaskList(projection?.projection ?? null);
  return (
    <div className="px-1 pb-2">
      {plan === null ? (
        <p className="px-2.5 text-xs text-muted-foreground">
          <T>Loading tasks...</T>
        </p>
      ) : (
        <ThreadDetailsTasks plan={plan} compact={false} />
      )}
    </div>
  );
}
