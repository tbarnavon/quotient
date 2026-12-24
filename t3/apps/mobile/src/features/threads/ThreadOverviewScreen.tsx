import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupThreadOverview } from "@t3tools/client-runtime/state/thread-overview";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { SettingsScreen } from "../settings/components/SettingsScreen";

/** Every running chat on every connected server, with how far its task list is. */
export function ThreadOverviewScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const selectDetail = useSelectWorkspaceDetail();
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

  const describe = (thread: EnvironmentThreadShell) => {
    const progress = thread.taskProgress ?? null;
    const step =
      progress !== null
        ? (progress.current ?? gt`All done`)
        : thread.latestRun?.status === "failed"
          ? gt`Stopped on an error`
          : null;
    return [projectTitles.get(`${thread.environmentId}:${thread.projectId}`), step]
      .filter((part) => part)
      .join(" · ");
  };

  return (
    <SettingsScreen title={gt({ context: "title of the page of all running chats" })`Overview`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {sections.length === 0 ? (
          <EmptyState
            variant="plain"
            title={gt`Nothing is running`}
            detail={gt`Chats that work, wait for you or just finished show here with their tasks.`}
          />
        ) : (
          sections.map((section) => (
            <ListSection key={section.key} title={section.title}>
              {section.threads.map((thread) => (
                <ListRow
                  key={`${thread.environmentId}:${thread.id}`}
                  icon={
                    section.key === "needs-you"
                      ? "user.exclamation"
                      : section.key === "working"
                        ? "circle.fill"
                        : "checkmark.circle"
                  }
                  label={thread.title}
                  description={describe(thread) || undefined}
                  detail={
                    thread.taskProgress
                      ? `${thread.taskProgress.completed}/${thread.taskProgress.total}`
                      : undefined
                  }
                  onPress={() =>
                    selectDetail({
                      name: "Thread",
                      params: {
                        environmentId: String(thread.environmentId),
                        threadId: String(thread.id),
                      },
                    })
                  }
                />
              ))}
            </ListSection>
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
