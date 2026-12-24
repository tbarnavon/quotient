import type { TaskListPlan } from "@t3tools/client-runtime/state/task-list";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";

/** The agent's latest task list, which the web app shows in its thread details panel. */
export function ThreadTasksSheet(props: {
  readonly plan: TaskListPlan;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const labels = {
    pending: gt({ context: "task step that has not started" })`Pending`,
    running: gt`Running`,
    completed: gt`Completed`,
  };
  return (
    <Sheet title={gt`Tasks`} onClose={props.onClose}>
      <SheetScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12 }}>
        <ListSection>
          {props.plan.steps.map((step) => (
            <View
              key={step.id}
              accessible
              accessibilityLabel={`${step.text}, ${labels[step.status]}`}
              className="flex-row items-start gap-3 px-4 py-3"
            >
              <View className="pt-0.5">
                <SymbolView
                  name={
                    step.status === "completed"
                      ? "checkmark.circle"
                      : step.status === "running"
                        ? "circle.fill"
                        : "circle"
                  }
                  size={16}
                  tintColorClassName={
                    step.status === "running" ? "accent-foreground" : "accent-foreground-muted"
                  }
                  type="monochrome"
                />
              </View>
              <Text
                textRole="body"
                className={
                  step.status === "completed"
                    ? "min-w-0 flex-1 text-foreground-muted"
                    : "min-w-0 flex-1 text-foreground"
                }
              >
                {step.text}
              </Text>
            </View>
          ))}
        </ListSection>
      </SheetScrollView>
    </Sheet>
  );
}
