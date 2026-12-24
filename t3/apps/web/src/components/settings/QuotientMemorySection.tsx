import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { networkProjectFolder } from "@t3tools/client-runtime/quotient-network";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId, QuotientMemoryChange } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const maxNoteLength = 400;

/** What the orchestrator remembers per project, stored by the Quotient core; changes save at once. */
export function QuotientMemorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { data, error, isPending } = useEnvironmentQuery(
    serverEnvironment.quotientMemory({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const command = serverEnvironment.updateQuotientMemory;
  const canWrite = useAtomValue(command.permissionAtom(props.environmentId)) && !props.readOnly;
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
      environmentId: props.environmentId,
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
    <form
      className="flex flex-col gap-2 px-3 py-3 sm:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (draft.text.trim() !== "") void save({ ...draft, text: draft.text.trim() });
      }}
    >
      <Textarea
        autoFocus
        size="sm"
        aria-label={gt`Note`}
        maxLength={maxNoteLength}
        value={draft.text}
        onChange={(event) => setDraft({ ...draft, text: event.currentTarget.value })}
      />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" type="button" onClick={() => setDraft(null)}>
          <T>Cancel</T>
        </Button>
        <Button size="sm" type="submit" disabled={saving || draft.text.trim() === ""}>
          <T>Save</T>
        </Button>
      </div>
    </form>
  ) : null;

  return (
    <SettingsSection
      id="quotient-memory"
      title={gt`Project memory`}
      description={gt`What the orchestrator notes about each project and rereads in every new conversation. Tell it in a chat what to remember, or correct the notes here.`}
    >
      {failure !== null || (data !== null && error !== null) ? (
        <p role="alert" className="px-3 pt-3 text-destructive-foreground text-xs sm:px-4">
          {failure ?? error}
        </p>
      ) : null}
      {data === null || data.projects.length === 0 ? (
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
          {data !== null
            ? gt`No notes yet.`
            : error !== null
              ? gt`Project memory is unavailable. ${{ error }}`
              : isPending
                ? gt`Loading project memory…`
                : null}
        </p>
      ) : null}
      {data?.projects.map(({ project, notes }) => {
        const scratch = project === "scratch";
        return (
          <div key={project}>
            <div className="flex items-center justify-between gap-2 px-3 pt-3 sm:px-4">
              <h3
                className="min-w-0 truncate font-medium text-foreground text-sm"
                title={scratch ? undefined : project}
              >
                {scratch ? gt`Chats without a project` : networkProjectFolder(project)}
              </h3>
              {canWrite ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => setDraft({ project, id: null, text: "" })}
                >
                  <T>Add note</T>
                </Button>
              ) : null}
            </div>
            {notes.map((note) =>
              draft?.project === project && draft.id === note.id ? (
                <div key={note.id}>{editor}</div>
              ) : (
                <SettingsRow
                  key={note.id}
                  title={note.text}
                  control={
                    canWrite ? (
                      <div className="flex gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={gt`Edit note: ${{ note: note.text }}`}
                          disabled={saving}
                          onClick={() => setDraft({ project, id: note.id, text: note.text })}
                        >
                          <T>Edit</T>
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={gt`Delete note: ${{ note: note.text }}`}
                          disabled={saving}
                          onClick={() => void save({ project, id: note.id, text: null })}
                        >
                          <T>Delete</T>
                        </Button>
                      </div>
                    ) : null
                  }
                />
              ),
            )}
            {draft?.project === project && draft.id === null ? editor : null}
          </div>
        );
      })}
    </SettingsSection>
  );
}
