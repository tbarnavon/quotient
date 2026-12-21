import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import type {
  ModelCheatSheet,
  ModelCheatSheetAction,
  ModelCheatSheetCard,
  ModelNote,
  ModelNoteKind,
  ModelProfileItem,
  ModelProfileItemKind,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useModelCheatSheetTarget } from "./modelCheatSheetTarget";
import { PromptingSection } from "./PromptingSection";

type Apply = (change: ModelCheatSheetAction) => Promise<boolean>;
type Gt = ReturnType<typeof useGT>;

export function ModelCheatSheetRouteScreen({
  route,
}: StaticScreenProps<{ readonly tab?: "prompting" } | undefined>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const target = useModelCheatSheetTarget();
  const { data, error, isPending } = useEnvironmentQuery(
    target === null
      ? null
      : serverEnvironment.modelCheatSheet({
          environmentId: target.environmentId,
          input: { instanceId: target.instanceId },
        }),
  );
  const command = serverEnvironment.updateModelCheatSheet;
  const canWrite = useAtomValue(command.permissionAtom(target?.environmentId ?? null));
  const run = useAtomCommand(command);
  const [project, setProject] = useState<string | null>(null);
  const [tab, setTab] = useState<"models" | "prompting">(route.params?.tab ?? "models");
  const promptingCount = data ? data.prompting.pendingCount + data.prompting.dueGuides : 0;
  const apply: Apply = async (change) => {
    if (target === null) return false;
    const result = await run({
      environmentId: target.environmentId,
      input: { instanceId: target.instanceId, change },
    });
    return result._tag === "Success";
  };

  return (
    <SettingsScreen title={gt`Model cheat sheet`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        keyboardShouldPersistTaps="handled"
      >
        {target === null ? null : (
          <SegmentedControl
            options={[
              { value: "models", label: gt`Models` },
              {
                value: "prompting",
                label:
                  promptingCount > 0 ? gt`Prompting (${{ count: promptingCount }})` : gt`Prompting`,
              },
            ]}
            selected={tab}
            onSelect={setTab}
            role="tab"
          />
        )}
        {target === null ? (
          <Text className="text-foreground-muted">
            <T>Connect a Quotient server to see its model cheat sheet.</T>
          </Text>
        ) : tab === "prompting" ? (
          <PromptingSection
            target={target}
            researchRunning={data?.research.running ?? false}
            onResearch={() => apply({ action: "research.start" })}
          />
        ) : data === null ? (
          <Text className="text-foreground-muted">
            {error ?? (isPending ? gt`Loading the cheat sheet…` : null)}
          </Text>
        ) : (
          <Body
            sheet={data}
            project={project}
            onProject={setProject}
            canWrite={canWrite}
            apply={apply}
          />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function Body({
  sheet,
  project,
  onProject,
  canWrite,
  apply,
}: {
  readonly sheet: ModelCheatSheet;
  readonly project: string | null;
  readonly onProject: (project: string | null) => void;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const visibleNote = (note: ModelNote) =>
    project === null || note.scope === null || note.scope === project;
  const pending = sheet.models.flatMap((card) =>
    card.blocked
      ? []
      : [
          ...card.items
            .filter((item) => item.status === "pending")
            .map((item) => ({ card, entry: { item } as const })),
          ...card.notes
            .filter((note) => note.status === "pending" && visibleNote(note))
            .map((note) => ({ card, entry: { note } as const })),
        ],
  );
  return (
    <>
      {sheet.projects.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          <Chip
            size="small"
            label={gt`All projects`}
            selected={project === null}
            onPress={() => onProject(null)}
          />
          {sheet.projects.map((entry) => (
            <Chip
              key={entry.path}
              size="small"
              label={entry.missing ? gt`${{ name: entry.name }} (missing)` : entry.name}
              selected={project === entry.path}
              onPress={() => onProject(entry.path)}
            />
          ))}
        </View>
      ) : null}
      <Research sheet={sheet} canWrite={canWrite} apply={apply} />
      {pending.length > 0 ? (
        <SettingsSection title={gt`Waiting for your review`}>
          <View className="gap-4 p-4">
            {pending.map(({ card, entry }) => (
              <View key={"item" in entry ? entry.item.id : entry.note.id} className="gap-1">
                <Text textRole="footnote" className="text-foreground-muted">
                  {card.name}
                </Text>
                {"item" in entry ? (
                  <ItemRow item={entry.item} canWrite={canWrite} apply={apply} />
                ) : (
                  <NoteRow note={entry.note} sheet={sheet} canWrite={canWrite} apply={apply} />
                )}
              </View>
            ))}
          </View>
        </SettingsSection>
      ) : null}
      {sheet.models.map((card) => (
        <ModelCard
          key={`${card.provider}/${card.model}`}
          card={card}
          sheet={sheet}
          visibleNote={visibleNote}
          canWrite={canWrite}
          apply={apply}
        />
      ))}
    </>
  );
}

function Research({
  sheet,
  canWrite,
  apply,
}: {
  readonly sheet: ModelCheatSheet;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [starting, setStarting] = useState(false);
  const { research } = sheet;
  const due = research.dueModels;
  const dueGuides = sheet.prompting.dueGuides;
  const last = research.lastRun;
  return (
    <View className="gap-2">
      <Text className="font-t3-medium text-foreground">
        {research.running
          ? gt`Model research is running`
          : due > 0
            ? gt`Research due for ${{ due }} models`
            : dueGuides > 0
              ? gt`Research due for ${{ due: dueGuides }} provider guides`
              : gt`Model research is up to date`}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {research.blockedReason ??
          (last
            ? gt`Last run ${{ when: new Date(last.startedAt).toLocaleString() }}: ${{ status: last.status }}`
            : gt`The orchestrator picks a model with web search. Findings wait for your approval.`)}
      </Text>
      {!research.running && last?.error ? (
        <Text textRole="footnote" className="text-danger-foreground">
          {last.error}
        </Text>
      ) : null}
      <Button
        size="compact"
        tone={due + dueGuides > 0 ? "primary" : "secondary"}
        label={gt`Research now`}
        loading={starting}
        disabled={!canWrite || research.running || research.blockedReason !== null}
        onPress={() => {
          setStarting(true);
          void apply({ action: "research.start" }).finally(() => setStarting(false));
        }}
      />
    </View>
  );
}

function BlockButton({
  card,
  apply,
}: {
  readonly card: ModelCheatSheetCard;
  readonly apply: Apply;
}) {
  const gt = useGT();
  return (
    <Button
      size="compact"
      tone={card.blocked ? "secondary" : "text"}
      label={card.blocked ? gt`Unblock` : gt`Block for the orchestrator`}
      onPress={() =>
        void apply({
          action: "model.block",
          provider: card.provider,
          model: card.model,
          blocked: !card.blocked,
        })
      }
    />
  );
}

function ModelCard({
  card,
  sheet,
  visibleNote,
  canWrite,
  apply,
}: {
  readonly card: ModelCheatSheetCard;
  readonly sheet: ModelCheatSheet;
  readonly visibleNote: (note: ModelNote) => boolean;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [showDismissed, setShowDismissed] = useState(false);
  const items = card.items.filter(
    (item) =>
      item.status === "approved" && item.kind !== "vision" && item.kind !== "context_tokens",
  );
  const notes = card.notes.filter((note) => note.status === "approved" && visibleNote(note));
  const dismissedItems = card.items.filter((item) => item.status === "dismissed");
  const dismissedNotes = card.notes.filter(
    (note) => note.status === "dismissed" && visibleNote(note),
  );
  const dismissedCount = dismissedItems.length + dismissedNotes.length;
  const flags = [
    card.offered ? null : gt`Not currently offered`,
    card.loggedIn === false ? gt`Not logged in` : null,
    card.researchDue ? gt`Research due` : null,
    card.cliVersion ? gt`CLI ${{ version: card.cliVersion }}` : null,
  ].filter((flag) => flag !== null);
  const adapter = card.adapter
    ? [
        card.canOrchestrate ? gt`Can orchestrate` : null,
        card.adapter.nativeFiles ? gt`Native file tools` : gt`Files via MCP`,
        card.adapter.webSearch ? gt`Web search` : null,
        card.adapter.image ? gt`Images` : gt`No images`,
        card.adapter.audio ? gt`Audio` : null,
      ]
        .filter((entry) => entry !== null)
        .join(" · ")
    : gt`Unknown: this CLI is not configured`;
  const unknown = gt`Unknown`;
  const yes = gt`Yes`;
  const no = gt`No`;
  if (card.blocked) {
    return (
      <SettingsSection title={`${card.name} · ${card.provider}`}>
        {canWrite ? (
          <View className="p-4">
            <BlockButton card={card} apply={apply} />
          </View>
        ) : null}
      </SettingsSection>
    );
  }
  return (
    <SettingsSection title={`${card.name} · ${card.provider}`}>
      <View className="gap-4 p-4">
        <Text textRole="footnote" className="font-mono text-foreground-muted">
          {card.model}
          {flags.length > 0 ? ` · ${flags.join(" · ")}` : ""}
        </Text>
        {canWrite ? <BlockButton card={card} apply={apply} /> : null}
        <Fact label={gt`Quotient can send it`} value={adapter} />
        <Fact
          label={gt`Reads images`}
          value={card.vision ? `${card.vision.value ? yes : no} (${card.vision.source})` : unknown}
        />
        <Fact
          label={gt`Context size`}
          value={
            card.contextTokens
              ? `${gt`${{ tokens: card.contextTokens.value.toLocaleString() }} tokens`} (${card.contextTokens.source})`
              : unknown
          }
        />
        <Fact
          label={gt`Cost`}
          value={
            card.cost.creditMultiplier !== null
              ? gt`${{ rate: card.cost.creditMultiplier }}× credits`
              : card.cost.relativeCost !== null
                ? gt`Relative cost ${{ cost: card.cost.relativeCost }}`
                : unknown
          }
        />

        <Heading>{gt`Strengths and weaknesses`}</Heading>
        {items.length === 0 ? <Muted>{gt`Nothing approved yet.`}</Muted> : null}
        {items.map((item) => (
          <ItemRow key={item.id} item={item} canWrite={canWrite} apply={apply} />
        ))}
        {canWrite ? <AddItem card={card} apply={apply} /> : null}

        <Heading>{gt`Notes`}</Heading>
        {notes.length === 0 ? <Muted>{gt`No approved notes.`}</Muted> : null}
        {notes.map((note) => (
          <NoteRow key={note.id} note={note} sheet={sheet} canWrite={canWrite} apply={apply} />
        ))}
        {canWrite ? <AddNote card={card} sheet={sheet} apply={apply} /> : null}

        <Measured card={card} />
        {card.routing.length > 0 ? (
          <>
            <Heading>{gt`Why the orchestrator picked it`}</Heading>
            {card.routing.map((entry) => (
              <Text
                key={`${entry.promptId}:${entry.at}:${entry.reason}`}
                textRole="footnote"
                className="text-foreground"
              >
                {`${new Date(entry.at).toLocaleDateString()} · ${entry.status} · ${entry.reason}`}
              </Text>
            ))}
          </>
        ) : null}

        {canWrite ? <CopyFrom card={card} sheet={sheet} apply={apply} /> : null}
        {dismissedCount > 0 ? (
          <Button
            size="compact"
            tone="text"
            label={
              showDismissed ? gt`Hide dismissed` : gt`Show dismissed (${{ count: dismissedCount }})`
            }
            onPress={() => setShowDismissed(!showDismissed)}
          />
        ) : null}
        {showDismissed ? (
          <>
            {dismissedItems.map((item) => (
              <ItemRow key={item.id} item={item} canWrite={canWrite} apply={apply} />
            ))}
            {dismissedNotes.map((note) => (
              <NoteRow key={note.id} note={note} sheet={sheet} canWrite={canWrite} apply={apply} />
            ))}
          </>
        ) : null}
      </View>
    </SettingsSection>
  );
}

function Fact({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <View className="gap-0.5">
      <Text textRole="footnote" className="text-foreground-muted">
        {label}
      </Text>
      <Text className="text-foreground">{value}</Text>
    </View>
  );
}

function Heading({ children }: { readonly children: string }) {
  return <Text className="font-t3-medium text-foreground">{children}</Text>;
}

function Muted({ children }: { readonly children: string }) {
  return (
    <Text textRole="footnote" className="text-foreground-muted">
      {children}
    </Text>
  );
}

function itemKindLabel(kind: ModelProfileItemKind, gt: Gt) {
  switch (kind) {
    case "strength":
      return gt({ context: "a model's strength" })`Strength`;
    case "weakness":
      return gt({ context: "a model's weakness" })`Weakness`;
    case "vision":
      return gt({ context: "whether a model reads images" })`Reads images`;
    case "context_tokens":
      return gt`Context size`;
  }
}

function noteKindLabel(kind: ModelNoteKind, gt: Gt) {
  switch (kind) {
    case "failure":
      return gt({ context: "kind of model note" })`Failure`;
    case "strength":
      return gt({ context: "kind of model note" })`Strength`;
    case "quirk":
      return gt({ context: "kind of model note" })`Quirk`;
    case "cost":
      return gt({ context: "kind of model note" })`Cost`;
  }
}

function Review({
  status,
  canWrite,
  onStatus,
  onEdit,
  onDelete,
}: {
  readonly status: ModelNote["status"];
  readonly canWrite: boolean;
  readonly onStatus: (status: ModelNote["status"]) => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  if (!canWrite) return null;
  return (
    <View className="flex-row flex-wrap gap-2">
      {status !== "approved" ? (
        <Chip
          size="small"
          label={status === "dismissed" ? gt`Restore` : gt`Approve`}
          onPress={() => onStatus("approved")}
        />
      ) : null}
      <Chip size="small" label={gt`Edit`} onPress={onEdit} />
      {status !== "dismissed" ? (
        <Chip size="small" label={gt`Dismiss`} onPress={() => onStatus("dismissed")} />
      ) : (
        <Chip size="small" label={gt`Delete`} onPress={onDelete} />
      )}
    </View>
  );
}

function EditBox({
  initial,
  onSave,
  onCancel,
}: {
  readonly initial: string;
  readonly onSave: (text: string) => Promise<boolean>;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [text, setText] = useState(initial);
  return (
    <View className="gap-2">
      <AppTextInput
        accessibilityLabel={gt`Text`}
        multiline
        maxLength={500}
        className="rounded-lg border border-border-subtle px-3 py-2 text-foreground"
        value={text}
        onChangeText={setText}
      />
      <View className="flex-row gap-2">
        <Button
          size="compact"
          tone="primary"
          label={gt`Save`}
          disabled={text.trim().length === 0}
          onPress={() => void onSave(text).then((saved) => saved && onCancel())}
        />
        <Button size="compact" tone="text" label={gt`Cancel`} onPress={onCancel} />
      </View>
    </View>
  );
}

function ItemRow({
  item,
  canWrite,
  apply,
}: {
  readonly item: ModelProfileItem;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <EditBox
        initial={item.text}
        onSave={(text) => apply({ action: "item.update", id: item.id, text })}
        onCancel={() => setEditing(false)}
      />
    );
  }
  const value =
    item.kind === "context_tokens"
      ? gt`${{ tokens: Number(item.text).toLocaleString() }} tokens`
      : item.kind === "vision"
        ? item.text === "yes"
          ? gt`Yes`
          : gt`No`
        : item.text;
  const label = item.label === "evaluated" ? gt`evaluated` : gt`provisional`;
  const sourceUrl = item.sourceUrl;
  return (
    <View className="gap-1">
      <Text className="text-foreground">
        <Text className="font-t3-medium">{itemKindLabel(item.kind, gt)}: </Text>
        {value}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {`${item.author} · ${label}`}
      </Text>
      {sourceUrl ? (
        <Text
          textRole="footnote"
          className="text-primary-text"
          accessibilityRole="link"
          onPress={() => void tryOpenExternalUrl(sourceUrl)}
        >
          {sourceUrl}
        </Text>
      ) : null}
      <Review
        status={item.status}
        canWrite={canWrite}
        onStatus={(status) => void apply({ action: "item.update", id: item.id, status })}
        onEdit={() => setEditing(true)}
        onDelete={() => void apply({ action: "item.delete", id: item.id })}
      />
    </View>
  );
}

function NoteRow({
  note,
  sheet,
  canWrite,
  apply,
}: {
  readonly note: ModelNote;
  readonly sheet: ModelCheatSheet;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [rescoping, setRescoping] = useState(false);
  if (editing) {
    return (
      <EditBox
        initial={note.text}
        onSave={(text) => apply({ action: "note.update", id: note.id, text })}
        onCancel={() => setEditing(false)}
      />
    );
  }
  const project = sheet.projects.find((candidate) => candidate.path === note.scope);
  const details = [
    note.author,
    note.scope === null
      ? null
      : note.scopeMissing
        ? gt`Unknown project`
        : gt`Project: ${{ name: project?.name ?? note.scope }}`,
    note.outdated ? gt`Possibly outdated (CLI ${{ version: note.cliVersion ?? "" }})` : null,
    note.edited ? gt`edited` : null,
  ].filter((entry) => entry !== null);
  return (
    <View className="gap-1">
      <Text className="text-foreground">
        <Text className="font-t3-medium">{noteKindLabel(note.kind, gt)}: </Text>
        {note.text}
      </Text>
      <Text
        textRole="footnote"
        className={note.outdated || note.scopeMissing ? "text-warning" : "text-foreground-muted"}
      >
        {details.join(" · ")}
      </Text>
      <Review
        status={note.status}
        canWrite={canWrite}
        onStatus={(status) => void apply({ action: "note.update", id: note.id, status })}
        onEdit={() => setEditing(true)}
        onDelete={() => void apply({ action: "note.delete", id: note.id })}
      />
      {canWrite ? (
        rescoping ? (
          <ScopeChips
            sheet={sheet}
            value={note.scope}
            onChange={(scope) => {
              setRescoping(false);
              void apply({ action: "note.update", id: note.id, scope });
            }}
          />
        ) : (
          <Button
            size="compact"
            tone="text"
            label={gt`Change where it applies`}
            onPress={() => setRescoping(true)}
          />
        )
      ) : null}
    </View>
  );
}

function ScopeChips({
  sheet,
  value,
  onChange,
}: {
  readonly sheet: ModelCheatSheet;
  readonly value: string | null;
  readonly onChange: (scope: string | null) => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-row flex-wrap gap-2">
      <Chip
        size="small"
        label={gt`All projects`}
        selected={value === null}
        onPress={() => onChange(null)}
      />
      {sheet.projects
        .filter((project) => !project.missing)
        .map((project) => (
          <Chip
            key={project.path}
            size="small"
            label={project.name}
            selected={value === project.path}
            onPress={() => onChange(project.path)}
          />
        ))}
    </View>
  );
}

function AddItem({ card, apply }: { readonly card: ModelCheatSheetCard; readonly apply: Apply }) {
  const gt = useGT();
  const [kind, setKind] = useState<ModelProfileItemKind>("strength");
  const [text, setText] = useState("");
  const [url, setUrl] = useState("");
  const kinds: ModelProfileItemKind[] = ["strength", "weakness", "vision", "context_tokens"];
  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap gap-2">
        {kinds.map((option) => (
          <Chip
            key={option}
            size="small"
            label={itemKindLabel(option, gt)}
            selected={kind === option}
            onPress={() => setKind(option)}
          />
        ))}
      </View>
      <AppTextInput
        accessibilityLabel={gt`Finding`}
        placeholder={
          kind === "vision"
            ? gt`yes or no`
            : kind === "context_tokens"
              ? gt`Tokens, e.g. 200000`
              : gt`One specific sentence`
        }
        maxLength={200}
        className="rounded-lg border border-border-subtle px-3 py-2 text-foreground"
        value={text}
        onChangeText={setText}
      />
      <AppTextInput
        accessibilityLabel={gt`Source link`}
        placeholder={gt`https:// source (optional)`}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        className="rounded-lg border border-border-subtle px-3 py-2 text-foreground"
        value={url}
        onChangeText={setUrl}
      />
      <Button
        size="compact"
        label={gt`Add`}
        disabled={text.trim().length === 0}
        onPress={() =>
          void apply({
            action: "item.create",
            provider: card.provider,
            model: card.model,
            kind,
            text: text.trim(),
            sourceUrl: url.trim() === "" ? null : url.trim(),
            label: "provisional",
          }).then((saved) => {
            if (!saved) return;
            setText("");
            setUrl("");
          })
        }
      />
    </View>
  );
}

function AddNote({
  card,
  sheet,
  apply,
}: {
  readonly card: ModelCheatSheetCard;
  readonly sheet: ModelCheatSheet;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [kind, setKind] = useState<ModelNoteKind>("quirk");
  const [text, setText] = useState("");
  const [scope, setScope] = useState<string | null>(null);
  const kinds: ModelNoteKind[] = ["failure", "strength", "quirk", "cost"];
  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap gap-2">
        {kinds.map((option) => (
          <Chip
            key={option}
            size="small"
            label={noteKindLabel(option, gt)}
            selected={kind === option}
            onPress={() => setKind(option)}
          />
        ))}
      </View>
      <AppTextInput
        accessibilityLabel={gt`Note`}
        placeholder={gt`Add a note for the orchestrator`}
        multiline
        maxLength={500}
        className="rounded-lg border border-border-subtle px-3 py-2 text-foreground"
        value={text}
        onChangeText={setText}
      />
      {sheet.projects.length > 0 ? (
        <ScopeChips sheet={sheet} value={scope} onChange={setScope} />
      ) : null}
      <Button
        size="compact"
        label={gt`Add`}
        disabled={text.trim().length === 0}
        onPress={() =>
          void apply({
            action: "note.create",
            provider: card.provider,
            model: card.model,
            kind,
            text: text.trim(),
            scope,
          }).then((saved) => {
            if (saved) setText("");
          })
        }
      />
    </View>
  );
}

function CopyFrom({
  card,
  sheet,
  apply,
}: {
  readonly card: ModelCheatSheetCard;
  readonly sheet: ModelCheatSheet;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const sources = sheet.models.filter(
    (other) =>
      other.provider === card.provider &&
      other.model !== card.model &&
      (other.notes.length > 0 || other.items.length > 0),
  );
  if (sources.length === 0) return null;
  if (!open) {
    return (
      <Button
        size="compact"
        tone="text"
        label={gt`Copy notes from…`}
        onPress={() => setOpen(true)}
      />
    );
  }
  return (
    <View className="flex-row flex-wrap gap-2">
      {sources.map((source) => (
        <Chip
          key={source.model}
          size="small"
          label={source.name}
          onPress={() => {
            setOpen(false);
            void apply({
              action: "copy",
              from: { provider: card.provider, model: source.model },
              to: { provider: card.provider, model: card.model },
            });
          }}
        />
      ))}
    </View>
  );
}

function Measured({ card }: { readonly card: ModelCheatSheetCard }) {
  const gt = useGT();
  const { measured } = card;
  return (
    <>
      <Heading>{gt`Measured, last ${{ days: measured.windowDays }} days`}</Heading>
      {measured.byTask.length === 0 ? <Muted>{gt`No runs yet.`}</Muted> : null}
      {measured.byTask.map((row) => (
        <Text key={row.taskType} textRole="footnote" className="text-foreground">
          {row.enoughData
            ? gt`${{ task: row.taskType }}: ${{ runs: row.runs }} runs, ${{ ok: row.ok }} succeeded, ${{ escalated: row.escalated }} escalated, ${{ failed: row.failed }} failed`
            : gt`${{ task: row.taskType }}: not enough data (needs ${{ runs: measured.minRuns }} measured runs)`}
        </Text>
      ))}
      {measured.rateLimitHits > 0 ? (
        <Muted>{gt`Rate-limited ${{ count: measured.rateLimitHits }} times`}</Muted>
      ) : null}
    </>
  );
}
