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
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { providerLabel, relativeCostLabel, workerStatusLabel } from "./cheatSheetPresentation";
import { DetailBlock, ExpandRow, type Tag } from "./ExpandRow";
import { useModelCheatSheetTarget } from "./modelCheatSheetTarget";
import { BriefsSection, GuideProposals, GuidesSection } from "./PromptingSection";

type Apply = (change: ModelCheatSheetAction) => Promise<boolean>;
type Gt = ReturnType<typeof useGT>;
type Tab = "review" | "models" | "guides" | "briefs";

const compact = new Intl.NumberFormat(undefined, { notation: "compact" });

function pendingOf(card: ModelCheatSheetCard) {
  return (
    card.items.filter((item) => item.status === "pending").length +
    card.notes.filter((note) => note.status === "pending").length
  );
}

export function ModelCheatSheetRouteScreen({
  route,
}: StaticScreenProps<{ readonly tab?: Tab | "prompting" } | undefined>) {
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
  const requested = route.params?.tab === "prompting" ? "guides" : route.params?.tab;
  const [chosen, setChosen] = useState<Tab | null>(requested ?? null);
  const reviewCount = data ? data.pendingCount + data.prompting.pendingCount : 0;
  // The opening tab is picked once, so clearing the last review item does not switch tabs.
  if (chosen === null && data) setChosen(reviewCount > 0 ? "review" : "models");
  const tab: Tab = chosen ?? "models";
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
              {
                value: "review",
                label: reviewCount > 0 ? gt`Review (${{ count: reviewCount }})` : gt`Review`,
              },
              { value: "models", label: gt`Models` },
              { value: "guides", label: gt`Guides` },
              { value: "briefs", label: gt`Briefs` },
            ]}
            selected={tab}
            onSelect={setChosen}
            role="tab"
          />
        )}
        {target === null ? (
          <Text className="text-foreground-muted">
            <T>Connect a Quotient server to see its model cheat sheet.</T>
          </Text>
        ) : tab === "guides" ? (
          <GuidesSection target={target} />
        ) : tab === "briefs" ? (
          <BriefsSection target={target} />
        ) : data === null ? (
          <Text className="text-foreground-muted">
            {error ?? (isPending ? gt`Loading the cheat sheet…` : null)}
          </Text>
        ) : tab === "review" ? (
          <>
            <Research sheet={data} canWrite={canWrite} apply={apply} />
            <ReviewList sheet={data} canWrite={canWrite} apply={apply} />
            <GuideProposals target={target} />
          </>
        ) : (
          <Models sheet={data} canWrite={canWrite} apply={apply} />
        )}
      </ScrollView>
    </SettingsScreen>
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
  const failed = !research.running && last !== null && last.status !== "ok";
  return (
    <View className="gap-2">
      {research.automatic ? (
        <Text className="text-muted-foreground">{gt`Automatic model research is on.`}</Text>
      ) : null}
      <Text className="font-t3-medium text-foreground">
        {research.running
          ? gt`Research is running. Findings will appear here.`
          : due > 0 && dueGuides > 0
            ? gt`${plural(
                { models: due },
                { one: part`${{ models: due }} model`, other: part`${{ models: due }} models` },
              )} and ${plural(
                { guides: dueGuides },
                {
                  one: part`${{ guides: dueGuides }} guide`,
                  other: part`${{ guides: dueGuides }} guides`,
                },
              )} are due for research`
            : due > 0
              ? gt`${plural(
                  { models: due },
                  {
                    one: part`${{ models: due }} model is due for research`,
                    other: part`${{ models: due }} models are due for research`,
                  },
                )}`
              : dueGuides > 0
                ? gt`${plural(
                    { guides: dueGuides },
                    {
                      one: part`${{ guides: dueGuides }} guide is due for research`,
                      other: part`${{ guides: dueGuides }} guides are due for research`,
                    },
                  )}`
                : gt`Research is up to date: everything was researched in the last ${{ days: sheet.limits.researchDueDays }} days`}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {research.blockedReason ??
          (last
            ? failed
              ? gt`The last run (${{ when: new Date(last.startedAt).toLocaleString() }}) did not finish:`
              : gt`Last run ${{ when: new Date(last.startedAt).toLocaleString() }}.`
            : gt`Research looks models and prompting guides up online. A run covers up to 12 models.`)}
      </Text>
      {failed && last?.error ? (
        <Text textRole="footnote" className="text-danger-foreground">
          {last.error}
        </Text>
      ) : null}
      <Button
        size="compact"
        tone={due + dueGuides > 0 ? "primary" : "secondary"}
        label={research.running ? gt`Researching…` : gt`Research`}
        loading={starting}
        disabled={
          !canWrite || research.running || due + dueGuides === 0 || research.blockedReason !== null
        }
        onPress={() => {
          setStarting(true);
          void apply({ action: "research.start" }).finally(() => setStarting(false));
        }}
      />
    </View>
  );
}

function ReviewList({
  sheet,
  canWrite,
  apply,
}: {
  readonly sheet: ModelCheatSheet;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const groups = sheet.models
    .filter((card) => !card.blocked)
    .map((card) => ({
      card,
      items: card.items.filter((item) => item.status === "pending"),
      notes: card.notes.filter((note) => note.status === "pending"),
    }))
    .filter((group) => group.items.length + group.notes.length > 0);
  if (groups.length === 0) {
    return sheet.prompting.pendingCount === 0 ? (
      <Muted>
        {gt`Nothing waiting for you. Research and the orchestrator put what they learn here for your approval.`}
      </Muted>
    ) : null;
  }
  return (
    <>
      {groups.map(({ card, items, notes }) => (
        <SettingsSection key={`${card.provider}/${card.model}`} title={card.name}>
          <View className="gap-5 p-4">
            {items.map((item) => (
              <ItemRow key={item.id} item={item} canWrite={canWrite} apply={apply} />
            ))}
            {notes.map((note) => (
              <NoteRow key={note.id} note={note} sheet={sheet} canWrite={canWrite} apply={apply} />
            ))}
          </View>
        </SettingsSection>
      ))}
    </>
  );
}

type ModelFilter = "all" | "due" | "review";

function Models({
  sheet,
  canWrite,
  apply,
}: {
  readonly sheet: ModelCheatSheet;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ModelFilter>("all");
  const [project, setProject] = useState<string | null>(null);
  const needle = query.trim().toLowerCase();
  const matches = (card: ModelCheatSheetCard) =>
    needle === "" ||
    `${card.name} ${card.provider} ${providerLabel(card.provider)} ${card.model}`
      .toLowerCase()
      .includes(needle);
  const active = sheet.models.filter((card) => !card.blocked && matches(card));
  const shown = active.filter((card) =>
    filter === "due" ? card.researchDue : filter === "review" ? pendingOf(card) > 0 : true,
  );
  const blocked = sheet.models.filter((card) => card.blocked && matches(card));
  const visibleNote = (note: ModelNote) =>
    project === null || note.scope === null || note.scope === project;
  const filters: ReadonlyArray<{ readonly value: ModelFilter; readonly label: string }> = [
    { value: "all", label: gt`All (${{ count: active.length }})` },
    {
      value: "due",
      label: gt`Research due (${{ count: active.filter((card) => card.researchDue).length }})`,
    },
    {
      value: "review",
      label: gt`To review (${{ count: active.filter((card) => pendingOf(card) > 0).length }})`,
    },
  ];
  return (
    <>
      <AppTextInput
        accessibilityLabel={gt`Search models`}
        placeholder={gt`Search models`}
        autoCapitalize="none"
        autoCorrect={false}
        className="rounded-lg border border-border-subtle px-3 py-2 text-foreground"
        value={query}
        onChangeText={setQuery}
      />
      <View className="flex-row flex-wrap gap-2">
        {filters.map((option) => (
          <Chip
            key={option.value}
            size="small"
            label={option.label}
            selected={filter === option.value}
            onPress={() => setFilter(option.value)}
          />
        ))}
      </View>
      {sheet.projects.length > 0 ? (
        <View className="gap-2">
          <Muted>{gt`Show notes for`}</Muted>
          <ScopeChips sheet={sheet} value={project} onChange={setProject} />
        </View>
      ) : null}
      <SettingsSection
        title={gt`Models the orchestrator can use`}
        footer={gt`Open a model to see what Quotient knows about it, add notes, or block it.`}
      >
        {shown.length === 0 ? (
          <View className="p-4">
            <Muted>{gt`No models match.`}</Muted>
          </View>
        ) : (
          shown.map((card, index) => (
            <ModelRow
              key={`${card.provider}/${card.model}`}
              card={card}
              sheet={sheet}
              divider={index > 0}
              visibleNote={visibleNote}
              canWrite={canWrite}
              apply={apply}
            />
          ))
        )}
      </SettingsSection>
      {blocked.length > 0 ? (
        <SettingsSection
          title={gt`Blocked (${{ count: blocked.length }})`}
          footer={gt`The orchestrator never starts workers on these.`}
        >
          {blocked.map((card, index) => (
            <View
              key={`${card.provider}/${card.model}`}
              className={`flex-row items-center gap-3 px-4 py-3 ${index > 0 ? "border-t border-border-subtle" : ""}`}
            >
              <View className="min-w-0 flex-1">
                <Text className="text-foreground-muted">{card.name}</Text>
                <Text textRole="footnote" className="font-mono text-foreground-muted">
                  {`${providerLabel(card.provider)} · ${card.model}`}
                </Text>
              </View>
              {canWrite ? <BlockButton card={card} apply={apply} /> : null}
            </View>
          ))}
        </SettingsSection>
      ) : null}
    </>
  );
}

function knownLabel(strengths: number, weaknesses: number, notes: number, gt: Gt) {
  const parts = [
    strengths === 1 ? gt`1 strength` : strengths > 1 ? gt`${{ count: strengths }} strengths` : null,
    weaknesses === 1
      ? gt`1 weakness`
      : weaknesses > 1
        ? gt`${{ count: weaknesses }} weaknesses`
        : null,
    notes === 1 ? gt`1 note` : notes > 1 ? gt`${{ count: notes }} notes` : null,
  ].filter((entry) => entry !== null);
  return parts.length > 0 ? parts.join(", ") : gt`nothing known yet`;
}

function costLabel(
  card: ModelCheatSheetCard,
  gt: Gt,
  resolve: ReturnType<typeof useMessages>,
) {
  if (card.cost.creditMultiplier === 0) return gt`Free`;
  if (card.cost.creditMultiplier !== null)
    return gt`${{ rate: card.cost.creditMultiplier }}× credits`;
  return relativeCostLabel(card.cost, resolve);
}

function ModelRow({
  card,
  sheet,
  divider,
  visibleNote,
  canWrite,
  apply,
}: {
  readonly card: ModelCheatSheetCard;
  readonly sheet: ModelCheatSheet;
  readonly divider: boolean;
  readonly visibleNote: (note: ModelNote) => boolean;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const approved = card.items.filter((item) => item.status === "approved");
  const strengths = approved.filter((item) => item.kind === "strength").length;
  const weaknesses = approved.filter((item) => item.kind === "weakness").length;
  const notes = card.notes.filter((note) => note.status === "approved" && visibleNote(note)).length;
  const pending = pendingOf(card);
  // Two short lines on a phone: who runs it and its price, then what is known about it.
  const facts = [
    providerLabel(card.provider),
    costLabel(card, gt, resolve),
    card.contextTokens ? gt`${{ tokens: compact.format(card.contextTokens.value) }} context` : null,
  ].filter((entry) => entry !== null);
  const tags: Tag[] = [
    ...(pending > 0 ? [{ label: gt`${{ count: pending }} to review`, tone: "info" as const }] : []),
    ...(card.loggedIn === false ? [{ label: gt`Signed out`, tone: "warning" as const }] : []),
    ...(card.offered ? [] : [{ label: gt`Not offered`, tone: "warning" as const }]),
  ];
  return (
    <ExpandRow
      title={card.name}
      subtitle={facts.join(" · ")}
      meta={knownLabel(strengths, weaknesses, notes, gt)}
      tags={tags}
      divider={divider}
    >
      <ModelDetail
        card={card}
        sheet={sheet}
        visibleNote={visibleNote}
        canWrite={canWrite}
        apply={apply}
      />
    </ExpandRow>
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
      tone={card.blocked ? "secondary" : "danger"}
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

function ModelDetail({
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
  const resolve = useMessages();
  const m = useMessages();
  const [starting, setStarting] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const [adding, setAdding] = useState<"item" | "note" | null>(null);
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
  const unknown = gt`Unknown`;
  const yes = gt`Yes`;
  const no = gt`No`;
  const addButton = (kind: "item" | "note") =>
    canWrite ? (
      <Chip
        size="small"
        icon="plus"
        label={gt`Add`}
        selected={adding === kind}
        onPress={() => setAdding(adding === kind ? null : kind)}
      />
    ) : null;
  const researchUnavailable =
    sheet.research.blockedReason ??
    (sheet.research.running ? gt`Research is already running.` : null);
  return (
    <>
      {canWrite ? (
        <View className="items-start gap-1">
          <Button
            size="compact"
            tone="secondary"
            label={gt`Research this model`}
            loading={starting}
            disabled={starting || researchUnavailable !== null}
            onPress={() => {
              setStarting(true);
              void apply({
                action: "research.start",
                model: { provider: card.provider, model: card.model },
              }).finally(() => setStarting(false));
            }}
          />
          <Muted>
            {researchUnavailable ??
              gt`Research only this model now, even if it was researched recently.`}
          </Muted>
        </View>
      ) : null}
      <View className="flex-row flex-wrap gap-x-6 gap-y-3">
        <Fact label={gt`Can orchestrate`} value={card.canOrchestrate ? yes : no} />
        <Fact
          label={gt`Works on files`}
          value={
            card.adapter
              ? card.adapter.nativeFiles
                ? gt`With its own tools`
                : gt`Through Quotient`
              : unknown
          }
        />
        <Fact
          label={gt`Web search`}
          value={card.adapter ? (card.adapter.webSearch ? yes : no) : unknown}
        />
        <Fact
          label={gt`Reads images`}
          value={card.vision ? (card.vision.value ? yes : no) : unknown}
        />
        <Fact
          label={gt`Context size`}
          value={
            card.contextTokens
              ? gt`${{ tokens: card.contextTokens.value.toLocaleString() }} tokens`
              : unknown
          }
        />
        <Fact label={gt`Cost`} value={costLabel(card, gt, resolve) ?? unknown} />
        {card.cost.creditMultiplier !== null && card.cost.relativeCost !== null ? (
          <Fact label={gt`Relative cost`} value={relativeCostLabel(card.cost, resolve) ?? unknown} />
        ) : null}
        <Fact label={gt`Model ID`} value={card.model} />
        <Fact label={gt`CLI version`} value={card.cliVersion ?? unknown} />
        <Fact
          label={gt`Last researched`}
          value={
            card.researchedAt === null
              ? gt`Never`
              : new Date(card.researchedAt).toLocaleDateString()
          }
        />
      </View>

      <DetailBlock title={gt`Strengths and weaknesses`} action={addButton("item")}>
        {items.length === 0 && adding !== "item" ? (
          <Muted>{gt`None approved yet. Research proposes them, or add your own.`}</Muted>
        ) : null}
        {items.map((item) => (
          <ItemRow key={item.id} item={item} canWrite={canWrite} apply={apply} />
        ))}
        {adding === "item" ? (
          <AddItem card={card} apply={apply} onDone={() => setAdding(null)} />
        ) : null}
      </DetailBlock>

      <DetailBlock
        title={gt`Notes for the orchestrator`}
        hint={gt`Read every time the orchestrator considers this model.`}
        action={addButton("note")}
      >
        {notes.length === 0 && adding !== "note" ? <Muted>{gt`No notes.`}</Muted> : null}
        {notes.map((note) => (
          <NoteRow key={note.id} note={note} sheet={sheet} canWrite={canWrite} apply={apply} />
        ))}
        {adding === "note" ? (
          <AddNote card={card} sheet={sheet} apply={apply} onDone={() => setAdding(null)} />
        ) : null}
      </DetailBlock>

      <EvaluationResults card={card} />
      <Measured card={card} />
      {card.routing.length > 0 ? (
        <DetailBlock title={gt`Why the orchestrator picked it`}>
          {card.routing.map((entry) => (
            <Text
              key={`${entry.promptId}:${entry.at}:${entry.reason}`}
              textRole="footnote"
              className="text-foreground"
            >
              {`${new Date(entry.at).toLocaleDateString()} · ${workerStatusLabel(entry.status || null, m)} · ${entry.reason}`}
            </Text>
          ))}
        </DetailBlock>
      ) : null}

      <View className="gap-2 border-t border-border-subtle pt-3">
        {canWrite ? <BlockButton card={card} apply={apply} /> : null}
        {canWrite ? <CopyFrom card={card} sheet={sheet} apply={apply} /> : null}
        {dismissedCount > 0 ? (
          <Button
            size="compact"
            tone="text"
            label={
              showDismissed ? gt`Hide removed` : gt`Show removed (${{ count: dismissedCount }})`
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
    </>
  );
}

function Fact({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <View className="min-w-32 gap-0.5">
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
      {status === "pending" ? (
        <Button
          size="compact"
          tone="primary"
          label={gt`Approve`}
          onPress={() => onStatus("approved")}
        />
      ) : null}
      {status === "dismissed" ? (
        <Chip size="small" label={gt`Restore`} onPress={() => onStatus("approved")} />
      ) : null}
      <Chip size="small" label={gt`Edit`} onPress={onEdit} />
      {status === "dismissed" ? (
        <Chip size="small" label={gt`Delete`} onPress={onDelete} />
      ) : (
        <Chip
          size="small"
          label={status === "pending" ? gt`Dismiss` : gt`Remove`}
          onPress={() => onStatus("dismissed")}
        />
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
  const sourceUrl = item.sourceUrl;
  return (
    <View className="gap-1">
      <Text className="text-foreground">
        <Text className="font-t3-medium">{itemKindLabel(item.kind, gt)}: </Text>
        {value}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {item.author === "user"
          ? item.label === "evaluated"
            ? gt`from you · checked against real runs`
            : gt`from you`
          : item.label === "evaluated"
            ? gt`from research · checked against real runs`
            : gt`from research`}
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
    note.author === "user" ? gt`from you` : gt`from the orchestrator`,
    note.scope === null
      ? null
      : note.scopeMissing
        ? gt`Unknown project`
        : gt`for ${{ name: project?.name ?? note.scope }} only`,
    note.outdated
      ? gt`may be outdated (written for CLI ${{ version: note.cliVersion ?? "" }})`
      : null,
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

function AddItem({
  card,
  apply,
  onDone,
}: {
  readonly card: ModelCheatSheetCard;
  readonly apply: Apply;
  readonly onDone: () => void;
}) {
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
            if (saved) onDone();
          })
        }
      />
      <Button size="compact" tone="text" label={gt`Cancel`} onPress={onDone} />
    </View>
  );
}

function AddNote({
  card,
  sheet,
  apply,
  onDone,
}: {
  readonly card: ModelCheatSheetCard;
  readonly sheet: ModelCheatSheet;
  readonly apply: Apply;
  readonly onDone: () => void;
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
            if (saved) onDone();
          })
        }
      />
      <Button size="compact" tone="text" label={gt`Cancel`} onPress={onDone} />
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
  const [copied, setCopied] = useState(false);
  const sources = sheet.models.filter(
    (other) =>
      other.provider === card.provider &&
      other.model !== card.model &&
      (other.notes.length > 0 || other.items.length > 0),
  );
  if (sources.length === 0) return null;
  const confirmCopy = (source: ModelCheatSheetCard) =>
    Dialog.alert(
      gt`Copy notes and findings?`,
      gt`Copies the notes and findings of ${{ source: source.name }} to ${{ target: card.name }}. They wait in Review until you approve them.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt({ context: "verb, copy notes and findings" })`Copy`,
          onPress: () => {
            setOpen(false);
            void apply({
              action: "copy",
              from: { provider: card.provider, model: source.model },
              to: { provider: card.provider, model: card.model },
            }).then(setCopied);
          },
        },
      ],
    );
  if (!open) {
    return (
      <View className="gap-1">
        <Button
          size="compact"
          tone="text"
          label={gt`Copy notes and findings from…`}
          onPress={() => {
            setCopied(false);
            setOpen(true);
          }}
        />
        {copied ? <Muted>{gt`The copies are waiting in Review.`}</Muted> : null}
      </View>
    );
  }
  return (
    <View className="flex-row flex-wrap gap-2">
      {sources.map((source) => (
        <Chip
          key={source.model}
          size="small"
          label={source.name}
          onPress={() => confirmCopy(source)}
        />
      ))}
      <Button size="compact" tone="text" label={gt`Cancel`} onPress={() => setOpen(false)} />
    </View>
  );
}

function EvaluationResults({ card }: { readonly card: ModelCheatSheetCard }) {
  const gt = useGT();
  const result = card.evaluation;
  const sizes = { small: gt`Small`, medium: gt`Medium`, large: gt`Large` };
  const line = (key: string, message: string) => (
    <Muted key={key}>{message}</Muted>
  );
  const summary = (row: Omit<NonNullable<ModelCheatSheetCard["evaluation"]>, "bySize">) => {
    const rate = row.gradedSamples > 0
      ? (row.passed / row.gradedSamples).toLocaleString(undefined, {
          style: "percent",
          maximumFractionDigits: 1,
        })
      : null;
    const pass = rate === null
      ? gt`No graded evaluations`
      : gt`${{ rate }} passed (${{ passed: row.passed }}/${{ graded: row.gradedSamples }})`;
    const tokens = row.averageTokens === null
      ? gt`Average tokens not measured yet`
      : gt`${{ tokens: Math.round(row.averageTokens).toLocaleString() }} average tokens`;
    const seconds = (row.averageDurationMs / 1000).toLocaleString(undefined, { maximumFractionDigits: 2 });
    return gt`${{ pass }} · ${{ tokens }} · ${{ seconds }} s average time`;
  };
  const content = result
    ? [
        line("overall", summary(result)),
        ...(result.bySize.length > 1
          ? result.bySize.map((row) => {
              const metrics = summary(row);
              return line(row.size, gt`${{ size: sizes[row.size] }}: ${{ metrics }}`);
            })
          : []),
      ]
    : line("empty", gt`No evaluations yet.`);
  return (
    <>
      <Heading>{gt`Evaluation results`}</Heading>
      {content}
    </>
  );
}

function Measured({ card }: { readonly card: ModelCheatSheetCard }) {
  const gt = useGT();
  const { measured } = card;
  return (
    <>
      <Heading>{gt`How it performed in the last ${{ days: measured.windowDays }} days`}</Heading>
      {measured.byTask.length === 0 ? <Muted>{gt`No runs yet.`}</Muted> : null}
      {measured.byTask.map((row) => (
        <Text key={row.taskType} textRole="footnote" className="text-foreground">
          {row.enoughData
            ? gt`${{ task: row.taskType }}: ${plural(
                { runs: row.runs },
                { one: part`${{ runs: row.runs }} run`, other: part`${{ runs: row.runs }} runs` },
              )}, ${{ ok: row.ok }} succeeded, ${{ escalated: row.escalated }} escalated, ${{ failed: row.failed }} failed`
            : gt`${{ task: row.taskType }}: not enough data (needs ${plural(
                { runs: measured.minRuns },
                {
                  one: part`${{ runs: measured.minRuns }} measured run`,
                  other: part`${{ runs: measured.minRuns }} measured runs`,
                },
              )})`}
        </Text>
      ))}
      {measured.rateLimitHits > 0 ? (
        <Muted>
          {gt`${plural(
            { count: measured.rateLimitHits },
            {
              one: part`Rate-limited ${{ count: measured.rateLimitHits }} time`,
              other: part`Rate-limited ${{ count: measured.rateLimitHits }} times`,
            },
          )}`}
        </Muted>
      ) : null}
    </>
  );
}
