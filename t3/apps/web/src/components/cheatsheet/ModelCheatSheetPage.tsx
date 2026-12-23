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
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, PlusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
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
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { providerLabel, relativeCostLabel, statusLabel } from "./cheatSheet.logic";
import { DetailBlock, ExpandRow, TabIntro } from "./ExpandRow";
import { BriefsTab, GuideProposals, GuidesTab } from "./PromptingTab";

type Target = { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId };
type Apply = (change: ModelCheatSheetAction) => Promise<boolean>;
export type CheatSheetTab = "review" | "models" | "guides" | "briefs";
const TABS: ReadonlyArray<CheatSheetTab> = ["review", "models", "guides", "briefs"];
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

/** Everything waiting for review, for the sidebar badge. */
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
  return data ? data.pendingCount + data.prompting.pendingCount : 0;
}

function pendingOf(card: ModelCheatSheetCard) {
  return (
    card.items.filter((item) => item.status === "pending").length +
    card.notes.filter((note) => note.status === "pending").length
  );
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
  const reviewCount = data ? data.pendingCount + data.prompting.pendingCount : 0;
  const requested = useSearch({ from: "/_chat/cheatsheet" }).tab;
  // The opening tab is picked once, so clearing the last review item does not switch tabs.
  const [opening, setOpening] = useState<CheatSheetTab | null>(null);
  if (opening === null && data) setOpening(reviewCount > 0 ? "review" : "models");
  const tab: CheatSheetTab = requested ?? opening ?? "models";
  const navigate = useNavigate();
  const setTab = (next: CheatSheetTab) =>
    void navigate({ to: "/cheatsheet", search: { tab: next }, replace: true });
  const apply: Apply = async (change) => {
    if (target === null) return false;
    const result = await run({
      environmentId: target.environmentId,
      input: { instanceId: target.instanceId, change },
    });
    return result._tag === "Success";
  };
  const labels: Record<CheatSheetTab, string> = {
    review: reviewCount > 0 ? gt`Review (${{ count: reviewCount }})` : gt`Review`,
    models: gt`Models`,
    guides: gt`Guides`,
    briefs: gt`Briefs`,
  };

  return (
    <AppRouteModal label={gt`Model cheat sheet`}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b ps-5 pe-2 py-1.5">
          <h1 className="min-w-0 flex-1 truncate font-medium text-sm">
            <T>Model cheat sheet</T>
          </h1>
          {target !== null ? (
            <ToggleGroup
              aria-label={gt`Cheat sheet section`}
              variant="segmented"
              value={[tab]}
              onValueChange={(value) => {
                const next = TABS.find((entry) => entry === value[0]);
                if (next) setTab(next);
              }}
            >
              {TABS.map((entry) => (
                <Toggle key={entry} value={entry}>
                  {labels[entry]}
                </Toggle>
              ))}
            </ToggleGroup>
          ) : null}
          {data ? <ResearchButton sheet={data} canWrite={canWrite} apply={apply} /> : null}
          <AppRouteModalClose />
        </header>
        {data ? <ResearchUnavailable sheet={data} canWrite={canWrite} /> : null}
        {data?.research.automatic ? (
          <p className="px-4 pb-2 text-muted-foreground text-sm">
            <T>Automatic model research is on.</T>
          </p>
        ) : null}
        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {target === null ? (
              <p className="py-12 text-center text-muted-foreground text-sm">
                <T>Connect a Quotient server to see its model cheat sheet.</T>
              </p>
            ) : tab === "guides" ? (
              <GuidesTab target={target} />
            ) : tab === "briefs" ? (
              <BriefsTab target={target} />
            ) : data === null ? (
              <p className="py-12 text-center text-muted-foreground text-sm">
                {error ?? (isPending ? gt`Loading the cheat sheet…` : null)}
              </p>
            ) : tab === "review" ? (
              <ReviewTab sheet={data} target={target} canWrite={canWrite} apply={apply} />
            ) : (
              <ModelsTab sheet={data} canWrite={canWrite} apply={apply} />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}

const RESEARCH_REASON_ID = "cheatsheet-research-reason";

function ResearchButton({
  sheet,
  canWrite,
  apply,
}: {
  readonly sheet: ModelCheatSheet;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const [starting, setStarting] = useState(false);
  const { research } = sheet;
  const due = research.dueModels + sheet.prompting.dueGuides;
  const running = research.running || starting;
  const unavailable = !canWrite || due === 0 || research.blockedReason !== null;
  return (
    <Button
      size="sm"
      variant={due > 0 && !running ? "default" : "outline"}
      disabled={running || unavailable}
      aria-describedby={unavailable && !running ? RESEARCH_REASON_ID : undefined}
      onClick={() => {
        setStarting(true);
        void apply({ action: "research.start" }).finally(() => setStarting(false));
      }}
    >
      {running ? <T>Researching…</T> : <T>Research</T>}
    </Button>
  );
}

/** Why Research is off, as visible text: a disabled button shows no tooltip. */
function ResearchUnavailable({
  sheet,
  canWrite,
}: {
  readonly sheet: ModelCheatSheet;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const { research } = sheet;
  if (research.running) return null;
  const reason = !canWrite
    ? gt`You don't have permission to start research.`
    : (research.blockedReason ??
      (research.dueModels + sheet.prompting.dueGuides === 0
        ? gt`Research is off: everything was researched in the last ${{ days: sheet.limits.researchDueDays }} days.`
        : null));
  if (reason === null) return null;
  return (
    <p id={RESEARCH_REASON_ID} className="border-b px-5 py-1.5 text-muted-foreground text-xs">
      {reason}
    </p>
  );
}

function ResearchStatus({ sheet }: { readonly sheet: ModelCheatSheet }) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const research = { ...sheet.research, dueDays: sheet.limits.researchDueDays };
  const due = research.dueModels;
  const dueGuides = sheet.prompting.dueGuides;
  const last = research.lastRun;
  const failed = !research.running && last !== null && last.status !== "ok";
  return (
    <section className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
      <span className="font-medium">
        {research.running
          ? gt`Research is running. Findings will appear here.`
          : due > 0 && dueGuides > 0
            ? gt`Due for research: ${plural(
                { count: due },
                { one: part`${{ count: due }} model`, other: part`${{ count: due }} models` },
              )} and ${plural(
                { count: dueGuides },
                {
                  one: part`${{ guides: dueGuides }} guide`,
                  other: part`${{ guides: dueGuides }} guides`,
                },
              )}`
            : due > 0
              ? gt`${plural(
                  { count: due },
                  {
                    one: part`${{ count: due }} model is due for research`,
                    other: part`${{ count: due }} models are due for research`,
                  },
                )}`
              : dueGuides > 0
                ? gt`${plural(
                    { count: dueGuides },
                    {
                      one: part`${{ guides: dueGuides }} guide is due for research`,
                      other: part`${{ guides: dueGuides }} guides are due for research`,
                    },
                  )}`
                : gt`Research is up to date: everything was researched in the last ${{ days: research.dueDays }} days`}
      </span>
      <span className="text-muted-foreground text-xs">
        {research.blockedReason ??
          (last
            ? failed
              ? gt`The last run (${{ when: formatDateTimeTimestamp(new Date(last.startedAt).toISOString(), timestampFormat) }}) did not finish:`
              : gt`Last run ${{ when: formatDateTimeTimestamp(new Date(last.startedAt).toISOString(), timestampFormat) }}.`
            : gt`Research looks models and prompting guides up online. A run covers up to 12 models.`)}
      </span>
      {failed && last?.error ? (
        <span className="break-words text-destructive-foreground text-xs">{last.error}</span>
      ) : null}
    </section>
  );
}

function ReviewTab({
  sheet,
  target,
  canWrite,
  apply,
}: {
  readonly sheet: ModelCheatSheet;
  readonly target: Target;
  readonly canWrite: boolean;
  readonly apply: Apply;
}) {
  const groups = sheet.models
    .filter((card) => !card.blocked)
    .map((card) => ({
      card,
      items: card.items.filter((item) => item.status === "pending"),
      notes: card.notes.filter((note) => note.status === "pending"),
    }))
    .filter((group) => group.items.length + group.notes.length > 0);
  const empty = groups.length === 0 && sheet.prompting.pendingCount === 0;
  return (
    <div className="flex flex-col gap-8 py-6">
      <ResearchStatus sheet={sheet} />
      {empty ? (
        <p className="py-6 text-center text-muted-foreground text-sm">
          <T>
            Nothing waiting for you. Research and the orchestrator put what they learn here for your
            approval.
          </T>
        </p>
      ) : null}
      {groups.length > 0 ? (
        <section className="flex flex-col gap-3">
          <TabIntro title={<T>Model findings and notes</T>}>
            <T>
              Approve what the orchestrator should rely on when it picks a model. Nothing is used
              until you approve it.
            </T>
          </TabIntro>
          {groups.map(({ card, items, notes }) => (
            <article key={`${card.provider}/${card.model}`} className="rounded-lg border">
              <header className="flex flex-wrap items-baseline gap-2 border-b px-3 py-2">
                <span className="font-medium text-sm">{card.name}</span>
                <span className="font-mono text-muted-foreground text-xs">
                  {providerLabel(card.provider)} · {card.model}
                </span>
              </header>
              <ul className="flex flex-col divide-y">
                {items.map((item) => (
                  <li key={item.id} className="px-3 py-2">
                    <ItemRow item={item} canWrite={canWrite} apply={apply} />
                  </li>
                ))}
                {notes.map((note) => (
                  <li key={note.id} className="px-3 py-2">
                    <NoteRow
                      note={note}
                      projects={sheet.projects}
                      canWrite={canWrite}
                      apply={apply}
                    />
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </section>
      ) : null}
      <GuideProposals target={target} />
    </div>
  );
}

type ModelFilter = "all" | "due" | "review";

function ModelsTab({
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
  const [project, setProject] = useState(ALL_PROJECTS);
  const needle = query.trim().toLowerCase();
  const matches = (card: ModelCheatSheetCard) =>
    needle === "" || `${card.name} ${card.provider} ${card.model}`.toLowerCase().includes(needle);
  const active = sheet.models.filter((card) => !card.blocked && matches(card));
  const shown = active.filter((card) =>
    filter === "due" ? card.researchDue : filter === "review" ? pendingOf(card) > 0 : true,
  );
  const blocked = sheet.models.filter((card) => card.blocked && matches(card));
  const visibleNote = (note: ModelNote) =>
    project === ALL_PROJECTS || note.scope === null || note.scope === project;
  const filters: Record<ModelFilter, string> = {
    all: gt`All (${{ count: active.length }})`,
    due: gt`Research due (${{ count: active.filter((card) => card.researchDue).length }})`,
    review: gt`To review (${{ count: active.filter((card) => pendingOf(card) > 0).length }})`,
  };
  return (
    <div className="flex flex-col gap-4 py-6">
      <TabIntro title={<T>Models the orchestrator can use</T>}>
        <T>
          What Quotient knows about each model: what it can do, what it is good at, and notes you or
          the orchestrator wrote. Open a model to edit it or block it.
        </T>
      </TabIntro>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          size="sm"
          className="min-w-48 flex-1 sm:max-w-72"
          type="search"
          aria-label={gt`Search models`}
          placeholder={gt`Search models`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ToggleGroup
          aria-label={gt`Show`}
          variant="segmented"
          value={[filter]}
          onValueChange={(value) => {
            const next = (["all", "due", "review"] as const).find((entry) => entry === value[0]);
            if (next) setFilter(next);
          }}
        >
          {(Object.keys(filters) as ModelFilter[]).map((entry) => (
            <Toggle key={entry} value={entry}>
              {filters[entry]}
            </Toggle>
          ))}
        </ToggleGroup>
        {sheet.projects.length > 0 ? (
          <ProjectFilter projects={sheet.projects} value={project} onChange={setProject} />
        ) : null}
      </div>
      {shown.length === 0 ? (
        <p className="py-6 text-center text-muted-foreground text-sm">
          <T>No models match.</T>
        </p>
      ) : (
        <ul className="flex flex-col divide-y rounded-lg border">
          {shown.map((card) => (
            <ModelRow
              key={`${card.provider}/${card.model}`}
              card={card}
              sheet={sheet}
              visibleNote={visibleNote}
              canWrite={canWrite}
              apply={apply}
            />
          ))}
        </ul>
      )}
      {blocked.length > 0 ? (
        <ul className="flex flex-col divide-y rounded-lg border">
          <ExpandRow
            title={gt`Blocked (${{ count: blocked.length }})`}
            meta={<T>The orchestrator never starts workers on these.</T>}
            muted
          >
            <ul className="flex flex-col divide-y rounded-md border">
              {blocked.map((card) => (
                <li
                  key={`${card.provider}/${card.model}`}
                  className="flex items-center gap-2 px-3 py-2"
                >
                  <span className="min-w-0 flex-1 text-muted-foreground text-sm">
                    {card.name}{" "}
                    <span className="font-mono text-xs">
                      {providerLabel(card.provider)} · {card.model}
                    </span>
                  </span>
                  {canWrite ? <BlockButton card={card} apply={apply} /> : null}
                </li>
              ))}
            </ul>
          </ExpandRow>
        </ul>
      ) : null}
    </div>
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
  const label = gt`Notes for project`;
  const active = projects.find((project) => project.path === value);
  return (
    <Select value={value} onValueChange={(next) => next && onChange(next)}>
      <SelectTrigger aria-label={label} size="sm" className="w-auto max-w-56">
        <SelectValue>
          {active ? gt`Notes for ${{ name: active.name }}` : gt`Notes for all projects`}
        </SelectValue>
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

function knownLabel(
  strengths: number,
  weaknesses: number,
  notes: number,
  gt: ReturnType<typeof useGT>,
) {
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
  gt: ReturnType<typeof useGT>,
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
  const approved = card.items.filter((item) => item.status === "approved");
  const strengths = approved.filter((item) => item.kind === "strength").length;
  const weaknesses = approved.filter((item) => item.kind === "weakness").length;
  const notes = card.notes.filter((note) => note.status === "approved" && visibleNote(note)).length;
  const pending = pendingOf(card);
  const summary = [costLabel(card, gt, resolve), knownLabel(strengths, weaknesses, notes, gt)].filter(
    (entry) => entry !== null,
  );
  return (
    <ExpandRow
      title={card.name}
      subtitle={`${providerLabel(card.provider)} · ${card.model}`}
      meta={summary.join(" · ")}
      badges={
        <>
          {pending > 0 ? <Badge variant="info">{gt`${{ count: pending }} to review`}</Badge> : null}
          {card.loggedIn === false ? (
            <Badge variant="warning">
              <T>Signed out</T>
            </Badge>
          ) : null}
          {card.offered ? null : (
            <Badge variant="warning">
              <T>Not offered</T>
            </Badge>
          )}
        </>
      }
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

function ModelResearchButton({
  card,
  sheet,
  apply,
}: {
  readonly card: ModelCheatSheetCard;
  readonly sheet: ModelCheatSheet;
  readonly apply: Apply;
}) {
  const gt = useGT();
  const [starting, setStarting] = useState(false);
  const { blockedReason, running } = sheet.research;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t pt-3">
      <Button
        size="xs"
        variant="outline"
        disabled={running || starting || blockedReason !== null}
        onClick={() => {
          setStarting(true);
          void apply({
            action: "research.start",
            model: { provider: card.provider, model: card.model },
          }).finally(() => setStarting(false));
        }}
      >
        {starting ? <T>Researching…</T> : <T>Research</T>}
      </Button>
      <span className="text-muted-foreground text-xs">
        {blockedReason ??
          (running
            ? gt`Research is running.`
            : card.researchDue
              ? gt`Research is due for this model.`
              : gt`Research only this model now, even if it was researched recently.`)}
      </span>
    </div>
  );
}

function BlockButton({
  card,
  apply,
}: {
  readonly card: ModelCheatSheetCard;
  readonly apply: Apply;
}) {
  return (
    <Button
      size="xs"
      variant={card.blocked ? "outline" : "ghost-destructive"}
      onClick={() =>
        void apply({
          action: "model.block",
          provider: card.provider,
          model: card.model,
          blocked: !card.blocked,
        })
      }
    >
      {card.blocked ? <T>Unblock</T> : <T>Block for the orchestrator</T>}
    </Button>
  );
}

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="flex flex-wrap items-center gap-1 text-sm">{children}</dd>
    </div>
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
  const [showDismissed, setShowDismissed] = useState(false);
  const [adding, setAdding] = useState<"item" | "note" | null>(null);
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
  const cost = costLabel(card, gt, resolve);
  const addButton = (kind: "item" | "note") =>
    canWrite ? (
      <Button
        size="xs"
        variant="ghost-muted"
        onClick={() => setAdding(adding === kind ? null : kind)}
      >
        <PlusIcon />
        <T>Add</T>
      </Button>
    ) : null;
  return (
    <>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
        {card.cost.creditMultiplier !== null && card.cost.relativeCost !== null ? (
          <Fact label={gt`Relative cost`}>{relativeCostLabel(card.cost, resolve)}</Fact>
        ) : null}
        <Fact label={gt`Can orchestrate`}>{card.canOrchestrate ? yes : no}</Fact>
        <Fact label={gt`Works on files`}>
          {card.adapter
            ? card.adapter.nativeFiles
              ? gt`With its own tools`
              : gt`Through Quotient`
            : gt`Unknown`}
        </Fact>
        <Fact label={gt`Web search`}>
          {card.adapter ? (card.adapter.webSearch ? yes : no) : gt`Unknown`}
        </Fact>
        <Fact label={gt`Reads images`}>
          {card.vision ? (
            <>
              {card.vision.value ? yes : no} <Source kind={card.vision.source} />
            </>
          ) : (
            gt`Unknown`
          )}
        </Fact>
        <Fact label={gt`Context size`}>
          {card.contextTokens ? (
            <>
              {gt`${{ tokens: card.contextTokens.value.toLocaleString() }} tokens`}{" "}
              <Source kind={card.contextTokens.source} />
            </>
          ) : (
            gt`Unknown`
          )}
        </Fact>
        <Fact label={gt`Cost`}>{cost ?? gt`Unknown`}</Fact>
        <Fact label={gt`CLI version`}>{card.cliVersion ?? gt`Unknown`}</Fact>
        <Fact label={gt`Last researched`}>
          {card.researchedAt === null
            ? gt`Never`
            : new Date(card.researchedAt).toLocaleDateString()}
        </Fact>
        <Fact label={gt`Signed in`}>
          {card.loggedIn === null ? gt`Unknown` : card.loggedIn ? yes : no}
        </Fact>
      </dl>

      <DetailBlock title={<T>Strengths and weaknesses</T>} action={addButton("item")}>
        {shownItems.length === 0 && adding !== "item" ? (
          <p className="text-muted-foreground text-sm">
            <T>None approved yet. Research proposes them, or add your own.</T>
          </p>
        ) : null}
        {shownItems.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {shownItems.map((item) => (
              <li key={item.id}>
                <ItemRow item={item} canWrite={canWrite} apply={apply} />
              </li>
            ))}
          </ul>
        ) : null}
        {adding === "item" ? (
          <AddItemForm card={card} apply={apply} onDone={() => setAdding(null)} />
        ) : null}
      </DetailBlock>

      <DetailBlock
        title={<T>Notes for the orchestrator</T>}
        hint={<T>Read every time the orchestrator considers this model.</T>}
        action={addButton("note")}
      >
        {shownNotes.length === 0 && adding !== "note" ? (
          <p className="text-muted-foreground text-sm">
            <T>No notes.</T>
          </p>
        ) : null}
        {shownNotes.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {shownNotes.map((note) => (
              <li key={note.id}>
                <NoteRow note={note} projects={sheet.projects} canWrite={canWrite} apply={apply} />
              </li>
            ))}
          </ul>
        ) : null}
        {adding === "note" ? (
          <AddNoteForm
            card={card}
            projects={sheet.projects}
            apply={apply}
            onDone={() => setAdding(null)}
          />
        ) : null}
      </DetailBlock>

      <EvaluationResults card={card} />
      <MeasuredTable card={card} />
      <RoutingHistory card={card} />

      {canWrite ? <ModelResearchButton card={card} sheet={sheet} apply={apply} /> : null}

      <footer className="flex flex-wrap items-center gap-2 border-t pt-3">
        {canWrite ? <BlockButton card={card} apply={apply} /> : null}
        {canWrite ? <CopyFrom card={card} sheet={sheet} apply={apply} /> : null}
        <span className="flex-1" />
        {dismissed.length > 0 ? (
          <Button size="xs" variant="ghost-muted" onClick={() => setShowDismissed(!showDismissed)}>
            {showDismissed ? gt`Hide removed` : gt`Show removed (${{ count: dismissed.length }})`}
          </Button>
        ) : null}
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
    </>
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
    <span className="text-muted-foreground text-xs">{gt`from ${{ source: labels[kind] }}`}</span>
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
  if (status === "pending") {
    return (
      <span className="flex shrink-0 gap-1">
        <Button size="xs" onClick={() => onStatus("approved")}>
          <T>Approve</T>
        </Button>
        <Button size="xs" variant="ghost-muted" onClick={onEdit}>
          <T>Edit</T>
        </Button>
        <Button size="xs" variant="ghost-muted" onClick={() => onStatus("dismissed")}>
          <T>Dismiss</T>
        </Button>
      </span>
    );
  }
  if (status === "dismissed") {
    return (
      <span className="flex shrink-0 gap-1">
        <Button size="xs" variant="outline" onClick={() => onStatus("approved")}>
          <T>Restore</T>
        </Button>
        <Button size="xs" variant="ghost-destructive" onClick={onDelete}>
          <T>Delete</T>
        </Button>
      </span>
    );
  }
  // Approved rows keep their actions out of the way until hovered or focused.
  return (
    <span className="pointer-events-none flex shrink-0 gap-1 opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
      <Button size="xs" variant="ghost-muted" onClick={onEdit}>
        <T>Edit</T>
      </Button>
      <Button size="xs" variant="ghost-destructive" onClick={() => onStatus("dismissed")}>
        <T>Remove</T>
      </Button>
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
    <div className="group flex items-start gap-2 text-sm">
      <Badge
        variant={
          item.kind === "weakness" ? "warning" : item.kind === "strength" ? "success" : "outline"
        }
      >
        {itemKindLabel(item.kind, gt)}
      </Badge>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="break-words">
          {item.kind === "context_tokens"
            ? gt`${{ tokens: Number(item.text).toLocaleString() }} tokens`
            : item.kind === "vision"
              ? item.text === "yes"
                ? gt`Yes`
                : gt`No`
              : item.text}
        </span>
        <span className="flex flex-wrap items-center gap-x-2">
          <Source kind={item.author} />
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
          ) : null}
          {item.label === "evaluated" ? (
            <span className="text-success-foreground text-xs">
              <T>checked against real runs</T>
            </span>
          ) : null}
        </span>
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
    <div className="group flex items-start gap-2 text-sm">
      <Badge variant={note.kind === "failure" ? "warning" : "outline"}>
        {noteKindLabel(note.kind, gt)}
      </Badge>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="break-words">{note.text}</span>
        <span className="flex flex-wrap items-center gap-x-2 text-xs">
          <Source kind={note.author} />
          {note.scope === null ? null : (
            <span
              className={note.scopeMissing ? "text-warning-foreground" : "text-muted-foreground"}
            >
              {note.scopeMissing
                ? gt`for an unknown project`
                : gt`for ${{ name: project?.name ?? note.scope }} only`}
            </span>
          )}
          {note.outdated ? (
            <span className="text-warning-foreground">
              {gt`may be outdated (written for CLI ${{ version: note.cliVersion ?? "" }})`}
            </span>
          ) : null}
          {note.edited ? (
            <span className="text-muted-foreground">
              <T>edited</T>
            </span>
          ) : null}
        </span>
      </span>
      {canWrite &&
      (note.scopeMissing ||
        note.scope !== null ||
        projects.some((candidate) => !candidate.missing)) ? (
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
    if (saved) onDone();
  };
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed p-2">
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
      <Button size="xs" variant="ghost-muted" onClick={onDone}>
        <T>Cancel</T>
      </Button>
    </div>
  );
}

function AddNoteForm({
  card,
  projects,
  apply,
  onDone,
}: {
  readonly card: ModelCheatSheetCard;
  readonly projects: ModelCheatSheet["projects"];
  readonly apply: Apply;
  readonly onDone: () => void;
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
    if (saved) onDone();
  };
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed p-2">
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
      <Button size="xs" variant="ghost-muted" onClick={onDone}>
        <T>Cancel</T>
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
  const label = gt`Copy notes and findings from…`;
  const copy = async (source: ModelCheatSheetCard) => {
    const message = `${gt`Copy notes and findings from ${{ source: source.name }} to ${{ target: card.name }}?`}\n${gt`The copies wait in Review until you approve them.`}`;
    const confirmed = (await requestConfirmDialog(message)) ?? window.confirm(message);
    if (!confirmed) return;
    const copied = await apply({
      action: "copy",
      from: { provider: card.provider, model: source.model },
      to: { provider: card.provider, model: card.model },
    });
    if (copied) {
      toastManager.add({
        type: "success",
        title: gt`Copied notes and findings`,
        description: gt`The copies are waiting in Review.`,
      });
    }
  };
  return (
    <Select
      value={null}
      onValueChange={(model) => {
        const source = sources.find((candidate) => candidate.model === model);
        if (source) void copy(source);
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

function EvaluationResults({ card }: { readonly card: ModelCheatSheetCard }) {
  const gt = useGT();
  const result = card.evaluation;
  const sizes = { small: gt`Small`, medium: gt`Medium`, large: gt`Large` };
  const line = (key: string, message: string) => (
    <p className="text-muted-foreground" key={key}>{message}</p>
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
    <section className="space-y-1 text-sm">
      <h3 className="font-medium">{gt`Evaluation results`}</h3>
      {content}
    </section>
  );
}

function MeasuredTable({ card }: { readonly card: ModelCheatSheetCard }) {
  const gt = useGT();
  const { measured } = card;
  return (
    <details className="flex flex-col gap-2 text-sm">
      <summary className="cursor-pointer font-medium">
        {gt`How it performed in the last ${{ days: measured.windowDays }} days`}
      </summary>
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
          {gt`${plural(
            { count: measured.rateLimitHits },
            {
              one: part`Rate-limited ${{ count: measured.rateLimitHits }} time`,
              other: part`Rate-limited ${{ count: measured.rateLimitHits }} times`,
            },
          )}`}
        </p>
      ) : null}
    </details>
  );
}

function RoutingHistory({ card }: { readonly card: ModelCheatSheetCard }) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const m = useMessages();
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
              {statusLabel(entry.status, m)}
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
