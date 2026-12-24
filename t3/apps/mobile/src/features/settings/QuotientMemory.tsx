import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { networkProjectFolder } from "@t3tools/client-runtime/quotient-network";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProviderInstanceId, QuotientMemoryChange } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import type { SettingsTarget } from "./settings-environment-filter";

const maxNoteLength = 400;

/** What the orchestrator remembers per project, stored by the Quotient core; changes save at once. */
export function QuotientMemory(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  /** Tells the sections of several environments apart. */
  readonly titleSuffix?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = props.environment;
  const { data, error, isPending } = useEnvironmentQuery(
    serverEnvironment.quotientMemory({ environmentId, input: { instanceId: props.instanceId } }),
  );
  const command = serverEnvironment.updateQuotientMemory;
  const canWrite = useAtomValue(command.permissionAtom(environmentId));
  const run = useAtomCommand(command, { reportFailure: false });
  /** The note being written; a null `id` is a new one. */
  const [draft, setDraft] = useState<{ project: string; id: string | null; text: string } | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);

  const save = async (change: QuotientMemoryChange) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setFailure(null);
    const result = await run({
      environmentId,
      input: { instanceId: props.instanceId, change },
    });
    savingRef.current = false;
    setSaving(false);
    if (result._tag === "Success") {
      // Deleting one note leaves another one's unsaved text alone.
      if (change.text !== null || change.id === draft?.id) setDraft(null);
    } else if (!isAtomCommandInterrupted(result)) {
      setFailure(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not save this note.`,
      );
    }
  };

  const editor = draft ? (
    <View className="gap-3 border-t border-border-subtle px-4 py-3">
      <TextInput
        accessibilityLabel={gt`Note`}
        autoFocus
        multiline
        maxLength={maxNoteLength}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        editable={!saving}
        value={draft.text}
        onChangeText={(text) => setDraft({ ...draft, text })}
      />
      <View className="flex-row justify-end gap-2">
        <Button tone="secondary" size="compact" label={gt`Cancel`} onPress={() => setDraft(null)} />
        <Button
          size="compact"
          label={gt`Save`}
          disabled={saving || draft.text.trim() === ""}
          onPress={() => void save({ ...draft, text: draft.text.trim() })}
        />
      </View>
    </View>
  ) : null;
  const problem = failure ?? (data !== null ? error : null);

  return (
    <SettingsSection
      title={
        props.titleSuffix ? `${gt`Project memory`} · ${props.titleSuffix}` : gt`Project memory`
      }
      footer={gt`What the orchestrator notes about each project and rereads in every new conversation. Tell it in a chat what to remember, or correct the notes here.`}
    >
      {problem !== null ? (
        <Text accessibilityRole="alert" className="px-4 pt-3 text-sm text-danger-foreground">
          {problem}
        </Text>
      ) : null}
      {data === null || data.projects.length === 0 ? (
        <Text className="p-4 text-sm text-foreground-muted">
          {data !== null
            ? gt`No notes yet.`
            : error !== null
              ? gt`Project memory is unavailable. ${{ error }}`
              : isPending
                ? gt`Loading project memory…`
                : ""}
        </Text>
      ) : null}
      {data?.projects.map(({ project, notes }) => (
        <View key={project}>
          <View className="flex-row items-center gap-3 px-4 pt-3 pb-1">
            <Text className="flex-1 text-base font-t3-medium text-foreground">
              {project === "scratch" ? gt`Chats without a project` : networkProjectFolder(project)}
            </Text>
            {canWrite ? (
              <Button
                tone="secondary"
                size="compact"
                label={gt`Add note`}
                disabled={saving}
                onPress={() => setDraft({ project, id: null, text: "" })}
              />
            ) : null}
          </View>
          {notes.map((note) =>
            draft?.project === project && draft.id === note.id ? (
              <View key={note.id}>{editor}</View>
            ) : (
              <View key={note.id} className="gap-2 border-t border-border-subtle px-4 py-3">
                <Text selectable className="text-base text-foreground">
                  {note.text}
                </Text>
                {canWrite ? (
                  <View className="flex-row justify-end gap-2">
                    <Button
                      tone="secondary"
                      size="compact"
                      label={gt`Edit`}
                      accessibilityLabel={gt`Edit note: ${{ note: note.text }}`}
                      disabled={saving}
                      onPress={() => setDraft({ project, id: note.id, text: note.text })}
                    />
                    <Button
                      tone="secondary"
                      size="compact"
                      label={gt`Delete`}
                      accessibilityLabel={gt`Delete note: ${{ note: note.text }}`}
                      disabled={saving}
                      onPress={() => void save({ project, id: note.id, text: null })}
                    />
                  </View>
                ) : null}
              </View>
            ),
          )}
          {draft?.project === project && draft.id === null ? editor : null}
        </View>
      ))}
    </SettingsSection>
  );
}
