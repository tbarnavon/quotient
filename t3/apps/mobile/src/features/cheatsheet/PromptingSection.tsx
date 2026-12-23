import { useAtomValue } from "@effect/atom-react";
import type {
  DelegationBrief,
  DelegationBriefFilter,
  EnvironmentId,
  PromptGuideAuthor,
  PromptGuideProposal,
  PromptGuideStats,
  PromptGuideTarget,
  PromptGuideVersion,
  PromptInstructionName,
  PromptingAction,
  PromptingView,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { proposalApproval, providerLabel, workerStatusLabel } from "./cheatSheetPresentation";
import { DetailBlock, ExpandRow } from "./ExpandRow";

type Target = { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId };
type Apply = (change: PromptingAction) => Promise<boolean>;
type Gt = ReturnType<typeof useGT>;
type Outcome = NonNullable<DelegationBriefFilter["outcome"]>;

function usePrompting(target: Target) {
  const { data, error, isPending } = useEnvironmentQuery(
    serverEnvironment.prompting({
      environmentId: target.environmentId,
      input: { instanceId: target.instanceId },
    }),
  );
  const command = serverEnvironment.updatePrompting;
  const canWrite = useAtomValue(command.permissionAtom(target.environmentId));
  const run = useAtomCommand(command);
  const apply: Apply = async (change) => {
    const result = await run({
      environmentId: target.environmentId,
      input: { instanceId: target.instanceId, change },
    });
    return result._tag === "Success";
  };
  return { data, error, isPending, canWrite, apply };
}

function Loading({
  error,
  isPending,
}: {
  readonly error: string | null;
  readonly isPending: boolean;
}) {
  const gt = useGT();
  return (
    <Text className="text-foreground-muted">
      {error ?? (isPending ? gt`Loading the prompting guides…` : null)}
    </Text>
  );
}

/** Guide changes waiting for approval, shown on the Review tab. */
export function GuideProposals({ target }: { readonly target: Target }) {
  const gt = useGT();
  const { data, canWrite, apply } = usePrompting(target);
  if (data === null || data.pending.length === 0) return null;
  return (
    <SettingsSection
      title={gt`Prompting guide changes`}
      footer={gt`Proposed by research or by the orchestrator. Nothing reaches a model until you approve it.`}
    >
      <View className="gap-6 p-4">
        {data.pending.map((proposal) => (
          <Proposal key={proposal.id} proposal={proposal} canWrite={canWrite} apply={apply} />
        ))}
      </View>
    </SettingsSection>
  );
}

function guideMeta(guide: PromptGuideVersion | null, gt: Gt, empty: string) {
  return guide
    ? gt`Version ${{ version: guide.version }} · ${{ chars: guide.text.length.toLocaleString() }} characters`
    : empty;
}

export function GuidesSection({ target }: { readonly target: Target }) {
  const gt = useGT();
  const { data, error, isPending, canWrite, apply } = usePrompting(target);
  if (data === null) return <Loading error={error} isPending={isPending} />;
  return (
    <>
      <SettingsSection
        title={gt`Model guides`}
        footer={gt`How to write a task for each CLI's models. The orchestrator follows them when it briefs a worker, and the worker gets its own.`}
      >
        {data.providers.map((provider, index) => {
          const pending = data.pending.filter(
            (proposal) =>
              proposal.target.kind !== "instructions" &&
              proposal.target.provider === provider.provider,
          ).length;
          return (
            <ExpandRow
              key={provider.provider}
              divider={index > 0}
              title={providerLabel(provider.provider)}
              meta={guideMeta(provider.guide, gt, gt`No guide yet`)}
              tags={[
                ...(pending > 0
                  ? [{ label: gt`${{ count: pending }} to review`, tone: "info" as const }]
                  : []),
                ...(provider.researchDue ? [{ label: gt`Research due` }] : []),
                ...(provider.offered
                  ? []
                  : [{ label: gt`Not currently offered`, tone: "warning" as const }]),
              ]}
            >
              <Guide
                target={{ kind: "provider", provider: provider.provider }}
                guide={provider.guide}
                hasDefault={provider.hasDefault}
                removable
                limit={data.limits.providerChars}
                stats={provider.stats}
                canWrite={canWrite}
                apply={apply}
                environment={target}
              />
              {provider.models.length > 0 ? (
                <DetailBlock
                  title={gt`Model additions`}
                  hint={gt`Extra advice for one model, sent after the provider guide.`}
                >
                  {provider.models.map((model, modelIndex) => (
                    <ExpandRow
                      key={model.model}
                      divider={modelIndex > 0}
                      title={model.name}
                      subtitle={model.model}
                      meta={guideMeta(model.addition, gt, gt`No addition`)}
                      muted={model.addition === null}
                    >
                      <Guide
                        target={{ kind: "model", provider: provider.provider, model: model.model }}
                        guide={model.addition}
                        hasDefault={false}
                        removable
                        limit={data.limits.modelChars}
                        stats={model.stats}
                        canWrite={canWrite}
                        apply={apply}
                        environment={target}
                        emptyLabel={gt`No addition for this model.`}
                        addLabel={gt`Write an addition`}
                      />
                    </ExpandRow>
                  ))}
                </DetailBlock>
              ) : null}
            </ExpandRow>
          );
        })}
      </SettingsSection>
      <SettingsSection
        title={gt`Orchestrator instructions`}
        footer={gt`How the orchestrator rewrites tasks, picks models and delegates. Only you can change these.`}
      >
        {data.instructions.map((entry, index) => (
          <ExpandRow
            key={entry.name}
            divider={index > 0}
            title={instructionLabel(entry.name, gt)}
            meta={guideMeta(entry.guide, gt, gt`Not set`)}
          >
            <Guide
              target={{ kind: "instructions", name: entry.name }}
              guide={entry.guide}
              hasDefault={entry.hasDefault}
              removable={false}
              limit={data.limits.instructionChars}
              stats={entry.stats}
              canWrite={canWrite}
              apply={apply}
              environment={target}
            />
          </ExpandRow>
        ))}
        <ExpandRow
          divider
          title={gt`Fixed boundaries`}
          meta={gt`Always sent after the guides. Part of the server installation, not editable.`}
        >
          <Block text={data.boundaries} />
        </ExpandRow>
      </SettingsSection>
    </>
  );
}

export function BriefsSection({ target }: { readonly target: Target }) {
  const { data, error, isPending } = usePrompting(target);
  if (data === null) return <Loading error={error} isPending={isPending} />;
  return <Briefs target={target} view={data} />;
}

function Muted({ children }: { readonly children: string }) {
  return (
    <Text textRole="footnote" className="text-foreground-muted">
      {children}
    </Text>
  );
}

function Block({ text }: { readonly text: string }) {
  return (
    <View className="rounded-lg bg-subtle px-3 py-2">
      <Text selectable className="text-foreground">
        {text}
      </Text>
    </View>
  );
}

function instructionLabel(name: PromptInstructionName, gt: Gt) {
  switch (name) {
    case "rewrite":
      return gt`Task rewriting`;
    case "delegate":
      return gt`Delegation and escalation`;
    case "routing":
      return gt`Routing`;
  }
}

function targetLabel(target: PromptGuideTarget, gt: Gt) {
  switch (target.kind) {
    case "provider":
      return gt`${{ provider: providerLabel(target.provider) }} guide`;
    case "model":
      return gt`${{ provider: providerLabel(target.provider) }} · ${{ model: target.model }} addition`;
    case "instructions":
      return instructionLabel(target.name, gt);
  }
}

function authorLabel(author: PromptGuideAuthor, gt: Gt) {
  switch (author) {
    case "seed":
      return gt({ context: "who wrote a guide version: the default file" })`default`;
    case "user":
      return gt({ context: "who wrote a guide version: the operator" })`you`;
    case "research":
      return gt({ context: "who wrote a guide version: model research" })`research`;
    case "orchestrator":
      return gt({ context: "who wrote a guide version: the orchestrator" })`orchestrator`;
  }
}

function Sources({ urls }: { readonly urls: ReadonlyArray<string> }) {
  if (urls.length === 0) return null;
  return (
    <View className="flex-row flex-wrap gap-2">
      {urls.map((url) => (
        <Chip
          key={url}
          size="small"
          label={host(url)}
          onPress={() => void tryOpenExternalUrl(url)}
        />
      ))}
    </View>
  );
}

function host(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function Guide({
  target,
  guide,
  hasDefault,
  removable,
  limit,
  stats,
  canWrite,
  apply,
  environment,
  emptyLabel,
  addLabel,
}: {
  readonly target: PromptGuideTarget;
  readonly guide: PromptGuideVersion | null;
  readonly hasDefault: boolean;
  readonly removable: boolean;
  readonly limit: number;
  readonly stats: ReadonlyArray<PromptGuideStats>;
  readonly canWrite: boolean;
  readonly apply: Apply;
  readonly environment: Target;
  readonly emptyLabel?: string;
  readonly addLabel?: string;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [panel, setPanel] = useState<"history" | "stats" | null>(null);
  const toggle = (next: "history" | "stats") => setPanel(panel === next ? null : next);
  if (editing) {
    return (
      <View className="gap-2">
        <AppTextInput
          accessibilityLabel={targetLabel(target, gt)}
          multiline
          maxLength={limit}
          className="min-h-32 rounded-lg border border-border-subtle px-3 py-2 text-foreground"
          value={text}
          onChangeText={setText}
        />
        <Muted>{gt`${{ used: text.length }} / ${{ limit }} characters`}</Muted>
        <View className="flex-row gap-2">
          <Button
            size="compact"
            tone="primary"
            label={gt`Save`}
            disabled={text.trim().length === 0}
            onPress={() =>
              void apply({
                action: "guide.save",
                target,
                text,
                baseVersion: guide?.version ?? null,
              }).then((saved) => saved && setEditing(false))
            }
          />
          <Button size="compact" tone="text" label={gt`Cancel`} onPress={() => setEditing(false)} />
        </View>
      </View>
    );
  }
  return (
    <View className="gap-2">
      {guide ? (
        <>
          <Muted>
            {gt`Version ${{ version: guide.version }} · ${{ author: authorLabel(guide.author, gt) }} · ${{ when: new Date(guide.createdAt).toLocaleString() }}`}
          </Muted>
          <Sources urls={guide.sourceUrls} />
          <Block text={guide.text} />
        </>
      ) : (
        <Muted>{emptyLabel ?? gt`No guide yet.`}</Muted>
      )}
      <View className="flex-row flex-wrap gap-2">
        {canWrite ? (
          <Chip
            size="small"
            label={guide ? gt`Edit` : (addLabel ?? gt`Write a guide`)}
            onPress={() => {
              setText(guide?.text ?? "");
              setEditing(true);
            }}
          />
        ) : null}
        <Chip
          size="small"
          label={gt`History`}
          selected={panel === "history"}
          onPress={() => toggle("history")}
        />
        {guide ? (
          <Chip
            size="small"
            label={gt`Results`}
            selected={panel === "stats"}
            onPress={() => toggle("stats")}
          />
        ) : null}
        {canWrite && hasDefault ? (
          <Chip
            size="small"
            label={gt`Reset to default`}
            onPress={() => void apply({ action: "guide.reset", target })}
          />
        ) : null}
        {canWrite && removable && guide ? (
          <Chip
            size="small"
            label={gt`Remove`}
            onPress={() => void apply({ action: "guide.clear", target })}
          />
        ) : null}
      </View>
      {panel === "history" ? (
        <History target={target} environment={environment} canWrite={canWrite} apply={apply} />
      ) : null}
      {panel === "stats" ? <Stats stats={stats} /> : null}
    </View>
  );
}

function History({
  target,
  environment,
  canWrite,
  apply,
}: {
  readonly target: PromptGuideTarget;
  readonly environment: Target;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [open, setOpen] = useState<string | null>(null);
  const { data, error } = useEnvironmentQuery(
    serverEnvironment.promptGuideVersions({
      environmentId: environment.environmentId,
      input: { instanceId: environment.instanceId, target },
    }),
  );
  if (data === null) return <Muted>{error ?? gt`Loading…`}</Muted>;
  if (data.length === 0) return <Muted>{gt`No earlier versions.`}</Muted>;
  return (
    <View className="gap-3">
      {data.map((entry) => (
        <View key={entry.id} className="gap-1">
          <Pressable
            accessibilityRole="button"
            onPress={() => setOpen(open === entry.id ? null : entry.id)}
          >
            <Text className="text-foreground">
              {entry.status === "active"
                ? gt`Version ${{ version: entry.version }} (active)`
                : gt`Version ${{ version: entry.version }}`}
            </Text>
            <Muted>
              {`${authorLabel(entry.author, gt)} · ${new Date(entry.createdAt).toLocaleString()}`}
            </Muted>
          </Pressable>
          {open === entry.id ? <Block text={entry.text} /> : null}
          {canWrite && entry.status !== "active" ? (
            <Button
              size="compact"
              tone="secondary"
              label={gt`Restore`}
              onPress={() => void apply({ action: "guide.revert", id: entry.id })}
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}

function Stats({ stats }: { readonly stats: ReadonlyArray<PromptGuideStats> }) {
  const gt = useGT();
  if (stats.length === 0) return <Muted>{gt`No finished delegations used this guide yet.`}</Muted>;
  const percent = (part: number, whole: number) =>
    whole === 0 ? "–" : `${Math.round((part / whole) * 100)}%`;
  return (
    <View className="gap-2">
      {stats.map((row) => (
        <Text
          key={row.version}
          textRole="footnote"
          className={row.enough ? "text-foreground" : "text-foreground-muted"}
        >
          {gt`Version ${{ version: row.version }}: ${plural(
            { runs: row.runs },
            {
              one: part`${{ runs: row.runs }} delegation`,
              other: part`${{ runs: row.runs }} delegations`,
            },
          )}, ${{ ok: percent(row.ok, row.runs) }} OK, ${{ escalated: percent(row.escalated, row.runs) }} escalated, ${{ failed: percent(row.failed, row.runs) }} failed`}
        </Text>
      ))}
      <Muted>
        {gt`Greyed rows have too few delegations. Tasks differ between periods, so a difference is a hint, not proof.`}
      </Muted>
    </View>
  );
}

// Kept outside the component so switching tabs does not drop an edit.
const proposalDrafts = new Map<string, string>();

function Proposal({
  proposal,
  canWrite,
  apply,
}: {
  readonly proposal: PromptGuideProposal;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => proposalDrafts.get(proposal.id) ?? null);
  const { text, edited, blank, change } = proposalApproval(proposal, draft);
  const edit = (next: string | null) => {
    if (next === null || next === proposal.proposedText) {
      proposalDrafts.delete(proposal.id);
      setDraft(null);
    } else {
      proposalDrafts.set(proposal.id, next);
      setDraft(next);
    }
  };
  const settle = (done: PromptingAction) =>
    void apply(done).then((saved) => {
      if (saved) proposalDrafts.delete(proposal.id);
    });
  return (
    <View className="gap-2">
      <Text className="font-t3-medium text-foreground">{targetLabel(proposal.target, gt)}</Text>
      <Muted>
        {proposal.stale
          ? gt`${{ author: authorLabel(proposal.author, gt) }} · guide changed since this was proposed`
          : authorLabel(proposal.author, gt)}
      </Muted>
      {proposal.reason ? <Text className="text-foreground">{proposal.reason}</Text> : null}
      <Sources urls={proposal.sourceUrls} />
      {editing ? (
        <AppTextInput
          accessibilityLabel={targetLabel(proposal.target, gt)}
          multiline
          className="min-h-32 rounded-lg border border-border-subtle px-3 py-2 text-foreground"
          value={text}
          onChangeText={edit}
        />
      ) : (
        <View className="gap-2">
          {edited ? (
            <>
              <Muted>{gt`Approving saves your edited text:`}</Muted>
              <Block text={text} />
              <Muted>{gt`The original proposal, which will not be saved:`}</Muted>
            </>
          ) : null}
          <View className="rounded-lg border border-border-subtle px-3 py-2">
            {proposal.diff.map((line, index) => (
              <Text
                // oxlint-disable-next-line react/no-array-index-key -- diff lines repeat and have no identity
                key={index}
                textRole="footnote"
                className={
                  line.op === "+"
                    ? "text-adaptive-emerald-600"
                    : line.op === "-"
                      ? "text-danger line-through"
                      : "text-foreground-muted"
                }
              >
                {`${line.op} ${line.text}`}
              </Text>
            ))}
          </View>
        </View>
      )}
      {editing && edited ? <Muted>{gt`Approving saves your edited text.`}</Muted> : null}
      {blank ? <Muted>{gt`The text is empty, so it cannot be approved.`}</Muted> : null}
      {canWrite ? (
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            tone="primary"
            label={edited ? gt`Approve edited text` : gt`Approve`}
            disabled={blank}
            onPress={() => settle(change)}
          />
          <Button
            size="compact"
            tone="secondary"
            label={
              editing ? gt`Show changes` : edited ? gt`Keep editing` : gt`Edit before approving`
            }
            onPress={() => setEditing(!editing)}
          />
          {edited ? (
            <Button
              size="compact"
              tone="text"
              label={gt`Discard my edits`}
              onPress={() => edit(null)}
            />
          ) : null}
          <Button
            size="compact"
            tone="text"
            label={gt`Dismiss`}
            onPress={() => settle({ action: "proposal.dismiss", id: proposal.id })}
          />
        </View>
      ) : null}
    </View>
  );
}

function Briefs({ target, view }: { readonly target: Target; readonly view: PromptingView }) {
  const gt = useGT();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [cursors, setCursors] = useState<ReadonlyArray<string | undefined>>([undefined]);
  const outcomes: ReadonlyArray<{ readonly value: Outcome | null; readonly label: string }> = [
    { value: null, label: gt`All outcomes` },
    { value: "running", label: gt({ context: "delegation outcome" })`Running` },
    { value: "ok", label: gt({ context: "delegation outcome" })`OK` },
    { value: "escalated", label: gt({ context: "delegation outcome" })`Escalated` },
    { value: "failed", label: gt({ context: "delegation outcome" })`Failed` },
    { value: "cancelled", label: gt({ context: "delegation outcome" })`Cancelled` },
  ];
  const filter: DelegationBriefFilter = outcome === null ? {} : { outcome };
  return (
    <SettingsSection title={gt`Briefs sent to workers`}>
      <View className="gap-4 p-4">
        <Muted>
          {gt`The newest ${{ count: view.limits.briefsKept }} briefs from the last ${{ days: view.limits.briefDays }} days.`}
        </Muted>
        <View className="flex-row flex-wrap gap-2">
          {outcomes.map((option) => (
            <Chip
              key={option.value ?? "all"}
              size="small"
              label={option.label}
              selected={outcome === option.value}
              onPress={() => {
                setOutcome(option.value);
                setCursors([undefined]);
              }}
            />
          ))}
        </View>
        {cursors.map((cursor, index) => (
          <BriefPage
            key={cursor ?? "first"}
            target={target}
            providers={view.providers}
            filter={cursor ? { ...filter, cursor } : filter}
            last={index === cursors.length - 1}
            onMore={(next) => setCursors([...cursors, next])}
          />
        ))}
      </View>
    </SettingsSection>
  );
}

function BriefPage({
  target,
  providers,
  filter,
  last,
  onMore,
}: {
  readonly target: Target;
  readonly providers: PromptingView["providers"];
  readonly filter: DelegationBriefFilter;
  readonly last: boolean;
  readonly onMore: (cursor: string) => void;
}) {
  const gt = useGT();
  const { data, error } = useEnvironmentQuery(
    serverEnvironment.delegationBriefs({
      environmentId: target.environmentId,
      input: { instanceId: target.instanceId, filter },
    }),
  );
  if (data === null) return <Muted>{error ?? gt`Loading…`}</Muted>;
  if (data.items.length === 0 && filter.cursor === undefined) {
    return (
      <Muted>
        {filter.outcome === undefined
          ? gt`No briefs yet. They appear when the orchestrator delegates work.`
          : gt`No briefs match these filters.`}
      </Muted>
    );
  }
  return (
    <>
      {data.items.map((brief) => (
        <Brief
          key={brief.workerId}
          brief={brief}
          modelName={
            providers
              .find((provider) => provider.provider === brief.provider)
              ?.models.find((model) => model.model === brief.model)?.name ?? brief.model
          }
        />
      ))}
      {last && data.nextCursor ? (
        <Button
          size="compact"
          tone="text"
          label={gt`Show older`}
          onPress={() => onMore(data.nextCursor!)}
        />
      ) : null}
    </>
  );
}

function Brief({
  brief,
  modelName,
}: {
  readonly brief: DelegationBrief;
  readonly modelName: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const versions = brief.guideVersions;
  return (
    <View className="gap-2">
      <Pressable accessibilityRole="button" onPress={() => setOpen(!open)}>
        <Text className="font-t3-medium text-foreground">
          {`${modelName} · ${workerStatusLabel(brief.status, m)}`}
        </Text>
        <Text
          textRole="footnote"
          className="text-foreground-muted"
          numberOfLines={open ? undefined : 2}
        >
          {brief.task}
        </Text>
        <Muted>{new Date(brief.createdAt).toLocaleString()}</Muted>
      </Pressable>
      {open ? (
        <View className="gap-2">
          {brief.reason ? <Muted>{gt`Why this model: ${{ reason: brief.reason }}`}</Muted> : null}
          <Muted>{gt`Your prompt`}</Muted>
          <Block text={brief.original} />
          <Muted>{gt`Worker task`}</Muted>
          <Block text={brief.task} />
          {brief.context ? (
            <>
              <Muted>{gt`Context`}</Muted>
              <Block text={brief.context} />
            </>
          ) : null}
          <Muted>
            {gt`Guide versions: ${{ provider: versions.provider ?? "–" }} provider, ${{ model: versions.model ?? "–" }} model, ${{ rewrite: versions.rewrite ?? "–" }} rewriting`}
          </Muted>
        </View>
      ) : null}
    </View>
  );
}
