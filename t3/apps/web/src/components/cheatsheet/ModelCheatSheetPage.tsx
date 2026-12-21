import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ModelCheatSheet,
  ModelCheatSheetAction,
  ModelCheatSheetCard,
  ModelNote,
  ModelNoteKind,
  ModelProfileItem,
  ModelProfileItemKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { PromptingTab } from "./PromptingTab";

type Target = { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId };
type Apply = (change: ModelCheatSheetAction) => Promise<boolean>;
const ALL_PROJECTS = "__all__";
const GLOBAL_SCOPE = "__global__";

/**
 * The Quotient provider that owns the cheat sheet: the primary environment's, else the first
 * connected environment running one (desktop's primary is its local server, not Quotient).
 */
export function useModelCheatSheetTarget(): Target | null {
  const primaryId = usePrimaryEnvironmentId();
  const providers = useEnvironmentProviders();
  const ids = [
    ...(primaryId === null ? [] : [primaryId]),
    ...[...providers.keys()].filter((id) => id !== primaryId),
  ];
  for (const environmentId of ids) {
    const provider = providers
      .get(environmentId)
      ?.find((candidate) => candidate.driver === "quotient" && candidate.enabled);
    if (provider) return { environmentId, instanceId: provider.instanceId };
  }
  return null;
}

/** Everything waiting for review or research on both tabs, for the sidebar badge. */
export function useModelCheatSheetPendingCount(): number {
  const target = useModelCheatSheetTarget();
  const { data } = useEnvironmentQuery(
    target === null
      ? null
      : serverEnvironment.modelCheatSheet({
          environmentId: target.environmentId,
          input: { instanceId: target.instanceId },
        }),
  );
  return data
    ? data.pendingCount +
        data.research.dueModels +
        data.prompting.pendingCount +
        data.prompting.dueGuides
    : 0;
}

export function ModelCheatSheetPage() {
  const gt = useGT();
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
  const [project, setProject] = useState(ALL_PROJECTS);
  const tab = useSearch({ from: "/_chat/cheatsheet" }).tab ?? "models";
  const navigate = useNavigate();
  const setTab = (next: "models" | "prompting") =>
    void navigate({
      to: "/cheatsheet",
      search: next === "prompting" ? { tab: next } : {},
      replace: true,
    });
  const apply: Apply = async (change) => {
    if (target === null) return false;
    const result = await run({
      environmentId: target.environmentId,
      input: { instanceId: target.instanceId, change },
    });
    return result._tag === "Success";
  };

  return (
    <AppRouteModal label={gt`Model cheat sheet`}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
          <h1 className="min-w-0 flex-1 truncate font-medium text-sm">
            <T>Model cheat sheet</T>
          </h1>
          {target !== null ? (
            <ToggleGroup
              aria-label={gt`Cheat sheet section`}
              variant="segmented"
              value={[tab]}
              onValueChange={(value) => {
                const next = value[0];
                if (next === "models" || next === "prompting") setTab(next);
              }}
            >
              <Toggle value="models">
                <T>Models</T>
              </Toggle>
              <Toggle value="prompting">
                {data && data.prompting.pendingCount + data.prompting.dueGuides > 0
                  ? gt`Prompting (${{ count: data.prompting.pendingCount + data.prompting.dueGuides }})`
                  : gt`Prompting`}
              </Toggle>
            </ToggleGroup>
          ) : null}
          {data && tab === "models" ? (
            <ProjectFilter projects={data.projects} value={project} onChange={setProject} />
          ) : null}
          <AppRouteModalClose />
        </header>
        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {target === null ? (
              <p className="py-12 text-center text-muted-foreground text-sm">
                <T>Connect a Quotient server to see its model cheat sheet.</T>
              </p>
            ) : tab === "prompting" ? (
              <PromptingTab
                target={target}
                researchRunning={data?.research.running ?? false}
                onResearch={async () => {
                  await apply({ action: "research.start" });
                }}
              />
            ) : data === null ? (
              <p className="py-12 text-center text-muted-foreground text-sm">
                {error ?? (isPending ? gt`Loading the cheat sheet…` : null)}
              </p>
            ) : (
              <CheatSheetBody sheet={data} project={project} canWrite={canWrite} apply={apply} />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}

function ProjectFilter({
  projects,
  value,
  onChange,
}: {
  readonly projects: ModelCheatSheet["projects"];
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const label = gt`Project`;
  const active = projects.find((project) => project.path === value);
  return (
    <Select value={value} onValueChange={(next) => next && onChange(next)}>
      <SelectTrigger aria-label={label} size="sm" className="w-auto max-w-56">
        <SelectValue>{active?.name ?? gt`All projects`}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value={ALL_PROJECTS}>{gt`All projects`}</SelectItem>
        {projects.map((project) => (
          <SelectItem key={project.path} value={project.path}>
            {project.missing ? gt`${{ name: project.name }} (missing)` : project.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function CheatSheetBody({
  sheet,
  project,
  canWrite,
  apply,
}: {
  readonly sheet: ModelCheatSheet;
  readonly project: string;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const visibleNote = (note: ModelNote) =>
    project === ALL_PROJECTS || note.scope === null || note.scope === project;
  const pending = sheet.models.flatMap((card) =>
    card.blocked
      ? []
      : [
          ...card.items
            .filter((item) => item.status === "pending")
            .map((item) => ({ card, item, note: null })),
          ...card.notes
            .filter((note) => note.status === "pending" && visibleNote(note))
            .map((note) => ({ card, item: null, note })),
        ],
  );
  return (
    <div className="flex flex-col gap-6 py-6">
      <ResearchPanel sheet={sheet} canWrite={canWrite} apply={apply} />
      {pending.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h2 className="font-medium text-sm">
            <T>Waiting for your review</T>
          </h2>
          <ul className="flex flex-col divide-y rounded-lg border">
            {pending.map(({ card, item, note }) => (
              <li key={item?.id ?? note?.id} className="flex flex-col gap-1 p-3">
                <span className="text-muted-foreground text-xs">{card.name}</span>
                {item ? (
                  <ItemRow item={item} canWrite={canWrite} apply={apply} />
                ) : note ? (
                  <NoteRow
                    note={note}
                    projects={sheet.projects}
                    canWrite={canWrite}
                    apply={apply}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </section>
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
    </div>
  );
}

function ResearchPanel({
  sheet,
  canWrite,
  apply,
}: {
  readonly sheet: ModelCheatSheet;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [starting, setStarting] = useState(false);
  const { research } = sheet;
  const due = research.dueModels;
  const dueGuides = sheet.prompting.dueGuides;
  const last = research.lastRun;
  const start = async () => {
    setStarting(true);
    try {
      await apply({ action: "research.start" });
    } finally {
      setStarting(false);
    }
  };
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-lg border p-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-sm">
        <span className="font-medium">
          {research.running
            ? gt`Model research is running`
            : due > 0
              ? gt`Research due for ${{ due }} models`
              : dueGuides > 0
                ? gt`Research due for ${{ due: dueGuides }} provider guides`
                : gt`Model research is up to date`}
        </span>
        <span className="text-muted-foreground text-xs">
          {research.blockedReason ??
            (last
              ? gt`Last run ${{ when: formatDateTimeTimestamp(new Date(last.startedAt).toISOString(), timestampFormat) }}: ${{ status: last.status }}`
              : gt`The orchestrator picks a model with web search. Findings wait for your approval.`)}
        </span>
        {!research.running && last?.error ? (
          <span className="break-words text-destructive text-xs">{last.error}</span>
        ) : null}
      </div>
      <Button
        size="sm"
        variant={due + dueGuides > 0 ? "default" : "outline"}
        disabled={!canWrite || research.running || starting || research.blockedReason !== null}
        onClick={() => void start()}
      >
        <T>Research now</T>
      </Button>
    </section>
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
      size="xs"
      variant={card.blocked ? "outline" : "ghost-muted"}
      className="ms-auto"
      title={
        card.blocked
          ? gt`Let the orchestrator start workers on this model again`
          : gt`Stop the orchestrator from starting workers on this model`
      }
      onClick={() =>
        void apply({
          action: "model.block",
          provider: card.provider,
          model: card.model,
          blocked: !card.blocked,
        })
      }
    >
      {card.blocked ? <T>Unblock</T> : <T>Block</T>}
    </Button>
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
  const shownItems = card.items.filter(
    (item) =>
      item.status === "approved" && item.kind !== "vision" && item.kind !== "context_tokens",
  );
  const shownNotes = card.notes.filter((note) => note.status === "approved" && visibleNote(note));
  const dismissed = [
    ...card.items.filter((item) => item.status === "dismissed"),
    ...card.notes.filter((note) => note.status === "dismissed" && visibleNote(note)),
  ];
  const yes = gt`Yes`;
  const no = gt`No`;
  if (card.blocked) {
    return (
      <section className="flex flex-wrap items-center gap-2 rounded-lg border p-4">
        <h2 className="font-medium text-muted-foreground">{card.name}</h2>
        {canWrite ? <BlockButton card={card} apply={apply} /> : null}
      </section>
    );
  }
  return (
    <section className="flex flex-col gap-4 rounded-lg border p-4">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="font-medium">{card.name}</h2>
        <span className="font-mono text-muted-foreground text-xs">
          {card.provider} · {card.model}
        </span>
        {card.offered ? null : (
          <Badge variant="warning">
            <T>Not currently offered</T>
          </Badge>
        )}
        {card.loggedIn === false ? (
          <Badge variant="warning">
            <T>Not logged in</T>
          </Badge>
        ) : null}
        {card.researchDue ? (
          <Badge variant="info">
            <T>Research due</T>
          </Badge>
        ) : null}
        {card.cliVersion ? (
          <Badge variant="outline">{gt`CLI ${{ version: card.cliVersion }}`}</Badge>
        ) : null}
        {canWrite ? <BlockButton card={card} apply={apply} /> : null}
      </header>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">
          <T>Quotient can send it</T>
        </dt>
        <dd className="flex flex-wrap gap-1">
          {card.adapter ? (
            <>
              {card.canOrchestrate ? <Chip label={gt`Can orchestrate`} /> : null}
              <Chip label={card.adapter.nativeFiles ? gt`Native file tools` : gt`Files via MCP`} />
              {card.adapter.webSearch ? <Chip label={gt`Web search`} /> : null}
              <Chip
                label={card.adapter.image ? gt`Images` : gt`No images`}
                muted={!card.adapter.image}
              />
              {card.adapter.audio ? <Chip label={gt`Audio`} /> : null}
              <Source kind="adapter" />
            </>
          ) : (
            <span className="text-muted-foreground">
              <T>Unknown: this CLI is not configured</T>
            </span>
          )}
        </dd>
        <dt className="text-muted-foreground">
          <T>Reads images</T>
        </dt>
        <dd>
          {card.vision ? (
            <>
              {card.vision.value ? yes : no} <Source kind={card.vision.source} />
            </>
          ) : (
            <Unknown />
          )}
        </dd>
        <dt className="text-muted-foreground">
          <T>Context size</T>
        </dt>
        <dd>
          {card.contextTokens ? (
            <>
              {gt`${{ tokens: card.contextTokens.value.toLocaleString() }} tokens`}{" "}
              <Source kind={card.contextTokens.source} />
            </>
          ) : (
            <Unknown />
          )}
        </dd>
        <dt className="text-muted-foreground">
          <T>Cost</T>
        </dt>
        <dd className="flex flex-wrap items-center gap-1">
          {card.cost.creditMultiplier !== null ? (
            <>
              {gt`${{ rate: card.cost.creditMultiplier }}× credits`} <Source kind="provider" />
            </>
          ) : card.cost.relativeCost !== null ? (
            <>
              {gt`Relative cost ${{ cost: card.cost.relativeCost }}`} <Source kind="estimate" />
            </>
          ) : (
            <Unknown />
          )}
        </dd>
      </dl>

      <div className="flex flex-col gap-2">
        <h3 className="font-medium text-sm">
          <T>Strengths and weaknesses</T>
        </h3>
        {shownItems.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            <T>Nothing approved yet.</T>
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {shownItems.map((item) => (
              <li key={item.id}>
                <ItemRow item={item} canWrite={canWrite} apply={apply} />
              </li>
            ))}
          </ul>
        )}
        {canWrite ? <AddItemForm card={card} apply={apply} /> : null}
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="font-medium text-sm">
          <T>Notes</T>
        </h3>
        {shownNotes.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            <T>No approved notes.</T>
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {shownNotes.map((note) => (
              <li key={note.id}>
                <NoteRow note={note} projects={sheet.projects} canWrite={canWrite} apply={apply} />
              </li>
            ))}
          </ul>
        )}
        {canWrite ? <AddNoteForm card={card} projects={sheet.projects} apply={apply} /> : null}
      </div>

      <MeasuredTable card={card} />
      <RoutingHistory card={card} />

      <footer className="flex flex-wrap items-center gap-2">
        {dismissed.length > 0 ? (
          <Button size="xs" variant="ghost-muted" onClick={() => setShowDismissed(!showDismissed)}>
            {showDismissed
              ? gt`Hide dismissed`
              : gt`Show dismissed (${{ count: dismissed.length }})`}
          </Button>
        ) : null}
        {canWrite ? <CopyFrom card={card} sheet={sheet} apply={apply} /> : null}
      </footer>
      {showDismissed ? (
        <ul className="flex flex-col gap-1 opacity-80">
          {dismissed.map((entry) => (
            <li key={entry.id}>
              {"label" in entry ? (
                <ItemRow item={entry} canWrite={canWrite} apply={apply} />
              ) : (
                <NoteRow note={entry} projects={sheet.projects} canWrite={canWrite} apply={apply} />
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function Chip({ label, muted }: { readonly label: string; readonly muted?: boolean }) {
  return <Badge variant={muted ? "secondary" : "outline"}>{label}</Badge>;
}

function Unknown() {
  return (
    <span className="text-muted-foreground">
      <T>Unknown</T>
    </span>
  );
}

type SourceKind =
  | "adapter"
  | "provider"
  | "estimate"
  | "measured"
  | "research"
  | "user"
  | "orchestrator"
  | "discovery";

function Source({ kind }: { readonly kind: SourceKind }) {
  const gt = useGT();
  const labels: Record<SourceKind, string> = {
    adapter: gt({ context: "source of a value: the CLI adapter" })`adapter`,
    provider: gt({ context: "source of a value: reported by the provider" })`provider`,
    estimate: gt({ context: "source of a value: Quotient's estimate" })`estimate`,
    measured: gt({ context: "source of a value: measured usage" })`measured`,
    research: gt({ context: "source of a value: model research" })`research`,
    user: gt({ context: "source of a value: written by the operator" })`you`,
    orchestrator: gt({ context: "source of a value: proposed by the orchestrator" })`orchestrator`,
    discovery: gt({ context: "source of a value: model discovery" })`discovery`,
  };
  return (
    <Badge variant="secondary" size="sm">
      {labels[kind]}
    </Badge>
  );
}

function ReviewActions({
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
  if (!canWrite) return null;
  return (
    <span className="flex shrink-0 gap-1">
      {status !== "approved" ? (
        <Button size="xs" variant="outline" onClick={() => onStatus("approved")}>
          {status === "dismissed" ? <T>Restore</T> : <T>Approve</T>}
        </Button>
      ) : null}
      <Button size="xs" variant="ghost-muted" onClick={onEdit}>
        <T>Edit</T>
      </Button>
      {status !== "dismissed" ? (
        <Button size="xs" variant="ghost-muted" onClick={() => onStatus("dismissed")}>
          <T>Dismiss</T>
        </Button>
      ) : (
        <Button size="xs" variant="ghost-destructive" onClick={onDelete}>
          <T>Delete</T>
        </Button>
      )}
    </span>
  );
}

function itemKindLabel(kind: ModelProfileItemKind, gt: ReturnType<typeof useGT>) {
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

function noteKindLabel(kind: ModelNoteKind, gt: ReturnType<typeof useGT>) {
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
  const [text, setText] = useState(item.text);
  if (editing) {
    return (
      <EditBox
        text={text}
        onText={setText}
        onCancel={() => setEditing(false)}
        onSave={async () => {
          if (await apply({ action: "item.update", id: item.id, text })) setEditing(false);
        }}
      />
    );
  }
  return (
    <div className="flex items-start gap-2 text-sm">
      <Badge variant={item.kind === "weakness" ? "warning" : "outline"}>
        {itemKindLabel(item.kind, gt)}
      </Badge>
      <span className="min-w-0 flex-1 break-words">
        {item.kind === "context_tokens"
          ? gt`${{ tokens: Number(item.text).toLocaleString() }} tokens`
          : item.kind === "vision"
            ? item.text === "yes"
              ? gt`Yes`
              : gt`No`
            : item.text}{" "}
        {item.sourceUrl ? (
          <a
            href={item.sourceUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-0.5 text-muted-foreground text-xs underline-offset-2 hover:underline"
          >
            {safeHost(item.sourceUrl)}
            <ExternalLinkIcon className="size-3" />
          </a>
        ) : null}{" "}
        <Source kind={item.author} />{" "}
        {item.label === "evaluated" ? (
          <Badge variant="success" size="sm">
            <T>evaluated</T>
          </Badge>
        ) : (
          <Badge variant="secondary" size="sm">
            <T>provisional</T>
          </Badge>
        )}
      </span>
      <ReviewActions
        status={item.status}
        canWrite={canWrite}
        onStatus={(status) => void apply({ action: "item.update", id: item.id, status })}
        onEdit={() => {
          setText(item.text);
          setEditing(true);
        }}
        onDelete={() => void apply({ action: "item.delete", id: item.id })}
      />
    </div>
  );
}

function NoteRow({
  note,
  projects,
  canWrite,
  apply,
}: {
  readonly note: ModelNote;
  readonly projects: ModelCheatSheet["projects"];
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note.text);
  const project = projects.find((candidate) => candidate.path === note.scope);
  if (editing) {
    return (
      <EditBox
        text={text}
        onText={setText}
        onCancel={() => setEditing(false)}
        onSave={async () => {
          if (await apply({ action: "note.update", id: note.id, text })) setEditing(false);
        }}
      />
    );
  }
  return (
    <div className="flex items-start gap-2 text-sm">
      <Badge variant={note.kind === "failure" ? "warning" : "outline"}>
        {noteKindLabel(note.kind, gt)}
      </Badge>
      <span className="min-w-0 flex-1 break-words">
        {note.text} <Source kind={note.author} />{" "}
        {note.scope === null ? null : (
          <Badge variant={note.scopeMissing ? "warning" : "secondary"} size="sm">
            {note.scopeMissing
              ? gt`Unknown project`
              : gt`Project: ${{ name: project?.name ?? note.scope }}`}
          </Badge>
        )}{" "}
        {note.outdated ? (
          <Badge variant="warning" size="sm">
            {gt`Possibly outdated (CLI ${{ version: note.cliVersion ?? "" }})`}
          </Badge>
        ) : null}{" "}
        {note.edited ? (
          <span className="text-muted-foreground text-xs">
            <T>edited</T>
          </span>
        ) : null}
      </span>
      {canWrite && (note.scopeMissing || note.scope !== null) ? (
        <ScopeSelect
          value={note.scope}
          projects={projects}
          onChange={(scope) => void apply({ action: "note.update", id: note.id, scope })}
        />
      ) : null}
      <ReviewActions
        status={note.status}
        canWrite={canWrite}
        onStatus={(status) => void apply({ action: "note.update", id: note.id, status })}
        onEdit={() => {
          setText(note.text);
          setEditing(true);
        }}
        onDelete={() => void apply({ action: "note.delete", id: note.id })}
      />
    </div>
  );
}

function ScopeSelect({
  value,
  projects,
  onChange,
}: {
  readonly value: string | null;
  readonly projects: ModelCheatSheet["projects"];
  readonly onChange: (scope: string | null) => void;
}) {
  const gt = useGT();
  const label = gt`Applies to`;
  const active = projects.find((project) => project.path === value);
  return (
    <Select
      value={value ?? GLOBAL_SCOPE}
      onValueChange={(next) => {
        if (next) onChange(next === GLOBAL_SCOPE ? null : next);
      }}
    >
      <SelectTrigger aria-label={label} size="sm" className="w-auto max-w-40">
        <SelectValue>{value === null ? gt`All projects` : (active?.name ?? value)}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value={GLOBAL_SCOPE}>{gt`All projects`}</SelectItem>
        {projects
          .filter((project) => !project.missing)
          .map((project) => (
            <SelectItem key={project.path} value={project.path}>
              {project.name}
            </SelectItem>
          ))}
      </SelectPopup>
    </Select>
  );
}

function EditBox({
  text,
  onText,
  onSave,
  onCancel,
}: {
  readonly text: string;
  readonly onText: (text: string) => void;
  readonly onSave: () => Promise<void>;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        aria-label={gt`Text`}
        value={text}
        maxLength={500}
        onChange={(event) => onText(event.target.value)}
      />
      <span className="flex gap-2">
        <Button size="xs" disabled={text.trim().length === 0} onClick={() => void onSave()}>
          <T>Save</T>
        </Button>
        <Button size="xs" variant="ghost-muted" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
      </span>
    </div>
  );
}

function AddItemForm({
  card,
  apply,
}: {
  readonly card: ModelCheatSheetCard;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [kind, setKind] = useState<ModelProfileItemKind>("strength");
  const [text, setText] = useState("");
  const [url, setUrl] = useState("");
  const kinds: ModelProfileItemKind[] = ["strength", "weakness", "vision", "context_tokens"];
  const placeholder =
    kind === "vision"
      ? gt`yes or no`
      : kind === "context_tokens"
        ? gt`Tokens, e.g. 200000`
        : gt`One specific sentence`;
  const save = async () => {
    const saved = await apply({
      action: "item.create",
      provider: card.provider,
      model: card.model,
      kind,
      text: text.trim(),
      sourceUrl: url.trim() === "" ? null : url.trim(),
      label: "provisional",
    });
    if (saved) {
      setText("");
      setUrl("");
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select value={kind} onValueChange={(next) => next && setKind(next as ModelProfileItemKind)}>
        <SelectTrigger aria-label={gt`Kind`} size="sm" className="w-auto">
          <SelectValue>{itemKindLabel(kind, gt)}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {kinds.map((option) => (
            <SelectItem key={option} value={option}>
              {itemKindLabel(option, gt)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Input
        size="sm"
        className="min-w-48 flex-1"
        aria-label={gt`Finding`}
        placeholder={placeholder}
        value={text}
        maxLength={200}
        onChange={(event) => setText(event.target.value)}
      />
      <Input
        size="sm"
        className="w-56"
        aria-label={gt`Source link`}
        placeholder={gt`https:// source (optional)`}
        value={url}
        onChange={(event) => setUrl(event.target.value)}
      />
      <Button size="xs" disabled={text.trim().length === 0} onClick={() => void save()}>
        <T>Add</T>
      </Button>
    </div>
  );
}

function AddNoteForm({
  card,
  projects,
  apply,
}: {
  readonly card: ModelCheatSheetCard;
  readonly projects: ModelCheatSheet["projects"];
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [kind, setKind] = useState<ModelNoteKind>("quirk");
  const [text, setText] = useState("");
  const [scope, setScope] = useState<string | null>(null);
  const kinds: ModelNoteKind[] = ["failure", "strength", "quirk", "cost"];
  const save = async () => {
    const saved = await apply({
      action: "note.create",
      provider: card.provider,
      model: card.model,
      kind,
      text: text.trim(),
      scope,
    });
    if (saved) setText("");
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select value={kind} onValueChange={(next) => next && setKind(next as ModelNoteKind)}>
        <SelectTrigger aria-label={gt`Kind`} size="sm" className="w-auto">
          <SelectValue>{noteKindLabel(kind, gt)}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {kinds.map((option) => (
            <SelectItem key={option} value={option}>
              {noteKindLabel(option, gt)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Input
        size="sm"
        className="min-w-48 flex-1"
        aria-label={gt`Note`}
        placeholder={gt`Add a note for the orchestrator`}
        value={text}
        maxLength={500}
        onChange={(event) => setText(event.target.value)}
      />
      <ScopeSelect value={scope} projects={projects} onChange={setScope} />
      <Button size="xs" disabled={text.trim().length === 0} onClick={() => void save()}>
        <T>Add</T>
      </Button>
    </div>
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
  const sources = sheet.models.filter(
    (other) =>
      other.provider === card.provider &&
      other.model !== card.model &&
      (other.notes.length > 0 || other.items.length > 0),
  );
  if (sources.length === 0) return null;
  const label = gt`Copy notes from…`;
  return (
    <Select
      value={null}
      onValueChange={(model) => {
        if (model)
          void apply({
            action: "copy",
            from: { provider: card.provider, model },
            to: { provider: card.provider, model: card.model },
          });
      }}
    >
      <SelectTrigger aria-label={label} size="sm" className="w-auto">
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {sources.map((source) => (
          <SelectItem key={source.model} value={source.model}>
            {source.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function MeasuredTable({ card }: { readonly card: ModelCheatSheetCard }) {
  const gt = useGT();
  const { measured } = card;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="flex items-center gap-2 font-medium text-sm">
        {gt`Measured, last ${{ days: measured.windowDays }} days`} <Source kind="measured" />
      </h3>
      {measured.byTask.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          <T>No runs yet.</T>
        </p>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-left text-muted-foreground text-xs">
            <tr>
              <th className="font-normal">
                <T>Task type</T>
              </th>
              <th className="font-normal">
                <T>Runs</T>
              </th>
              <th className="font-normal">
                <T>Succeeded</T>
              </th>
              <th className="font-normal">
                <T>Escalated</T>
              </th>
              <th className="font-normal">
                <T>Failed</T>
              </th>
              <th className="font-normal">
                <T>Average tokens</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {measured.byTask.map((row) => (
              <tr key={row.taskType}>
                <td>{row.taskType}</td>
                <td>{row.runs}</td>
                {row.enoughData ? (
                  <>
                    <td>{row.ok}</td>
                    <td>{row.escalated}</td>
                    <td>{row.failed}</td>
                    <td>{row.avgTokens?.toLocaleString() ?? ""}</td>
                  </>
                ) : (
                  <td colSpan={4} className="text-muted-foreground">
                    {gt`Not enough data (needs ${{ runs: measured.minRuns }} measured runs)`}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {measured.rateLimitHits > 0 ? (
        <p className="text-muted-foreground text-xs">
          {gt`Rate-limited ${{ count: measured.rateLimitHits }} times`}
        </p>
      ) : null}
    </div>
  );
}

function RoutingHistory({ card }: { readonly card: ModelCheatSheetCard }) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  if (card.routing.length === 0) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">
        <T>Why the orchestrator picked it</T>
      </summary>
      <ul className="mt-2 flex flex-col gap-1">
        {card.routing.map((entry) => (
          <li key={`${entry.promptId}:${entry.at}:${entry.reason}`} className="flex gap-2">
            <span className="shrink-0 text-muted-foreground text-xs">
              {formatDateTimeTimestamp(new Date(entry.at).toISOString(), timestampFormat)}
            </span>
            <span className="min-w-0 flex-1 break-words">{entry.reason}</span>
            <Badge variant={entry.status === "ok" ? "success" : "warning"} size="sm">
              {entry.status}
            </Badge>
          </li>
        ))}
      </ul>
    </details>
  );
}

function safeHost(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
