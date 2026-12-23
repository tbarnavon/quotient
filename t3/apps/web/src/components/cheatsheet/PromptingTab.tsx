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
import { plural, T, part, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { briefModelName, proposalApproval, providerLabel, statusLabel } from "./cheatSheet.logic";
import { DetailBlock, ExpandRow, TabIntro } from "./ExpandRow";

type Target = { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId };
type Apply = (change: PromptingAction) => Promise<boolean>;
const ANY = "__any__";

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
    <p className="py-12 text-center text-muted-foreground text-sm">
      {error ?? (isPending ? gt`Loading the prompting guides…` : null)}
    </p>
  );
}

/** Guide changes waiting for approval, shown on the Review tab. */
export function GuideProposals({ target }: { readonly target: Target }) {
  const { data, canWrite, apply } = usePrompting(target);
  if (data === null || data.pending.length === 0) return null;
  return (
    <section className="flex flex-col gap-2">
      <TabIntro title={<T>Prompting guide changes</T>}>
        <T>
          Proposed by research or by the orchestrator. Nothing reaches a model until you approve it.
        </T>
      </TabIntro>
      <ul className="flex flex-col gap-3">
        {data.pending.map((proposal) => (
          <li key={proposal.id}>
            <ProposalCard proposal={proposal} canWrite={canWrite} apply={apply} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function guideMeta(guide: PromptGuideVersion | null, gt: ReturnType<typeof useGT>, empty: string) {
  return guide
    ? gt`Version ${{ version: guide.version }} · ${{ chars: guide.text.length.toLocaleString() }} characters`
    : empty;
}

export function GuidesTab({ target }: { readonly target: Target }) {
  const gt = useGT();
  const { data, error, isPending, canWrite, apply } = usePrompting(target);
  if (data === null) return <Loading error={error} isPending={isPending} />;
  const pendingFor = (matches: (proposal: PromptGuideProposal) => boolean) =>
    data.pending.filter(matches).length;
  return (
    <div className="flex flex-col gap-8 py-6">
      <section className="flex flex-col gap-3">
        <TabIntro title={<T>Model guides</T>}>
          {gt`How to write a task for each CLI's models. The orchestrator follows them when it briefs a worker, and the worker gets its own. Up to ${{ chars: data.limits.promptChars.toLocaleString() }} characters reach the orchestrator; model additions are cut first.`}
        </TabIntro>
        <ul className="flex flex-col divide-y rounded-lg border">
          {data.providers.map((provider) => {
            const pending = pendingFor(
              (proposal) =>
                proposal.target.kind !== "instructions" &&
                proposal.target.provider === provider.provider,
            );
            const additions = provider.models.filter((model) => model.addition !== null).length;
            return (
              <ExpandRow
                key={provider.provider}
                title={providerLabel(provider.provider)}
                meta={`${guideMeta(provider.guide, gt, gt`No guide yet`)}${
                  additions > 0
                    ? ` · ${gt`${plural(
                        { count: additions },
                        {
                          one: part`${{ count: additions }} model addition`,
                          other: part`${{ count: additions }} model additions`,
                        },
                      )}`}`
                    : ""
                }`}
                badges={
                  <>
                    {pending > 0 ? (
                      <Badge variant="info">{gt`${{ count: pending }} to review`}</Badge>
                    ) : null}
                    {provider.researchDue ? (
                      <Badge variant="outline">
                        <T>Research due</T>
                      </Badge>
                    ) : null}
                    {provider.offered ? null : (
                      <Badge variant="warning">
                        <T>Not currently offered</T>
                      </Badge>
                    )}
                  </>
                }
              >
                <GuideEditor
                  target={{ kind: "provider", provider: provider.provider }}
                  guide={provider.guide}
                  hasDefault={provider.hasDefault}
                  removable
                  limit={data.limits.providerChars}
                  stats={provider.stats}
                  minRuns={data.limits.minRuns}
                  canWrite={canWrite}
                  apply={apply}
                  environment={target}
                />
                {provider.models.length > 0 ? (
                  <DetailBlock
                    title={<T>Model additions</T>}
                    hint={<T>Extra advice for one model, sent after the provider guide.</T>}
                  >
                    <ul className="flex flex-col divide-y rounded-md border">
                      {provider.models.map((model) => (
                        <ExpandRow
                          key={model.model}
                          title={model.name}
                          subtitle={model.model}
                          meta={guideMeta(model.addition, gt, gt`No addition`)}
                          muted={model.addition === null}
                          badges={
                            model.offered ? null : (
                              <Badge variant="warning" size="sm">
                                <T>Not currently offered</T>
                              </Badge>
                            )
                          }
                        >
                          <GuideEditor
                            target={{
                              kind: "model",
                              provider: provider.provider,
                              model: model.model,
                            }}
                            guide={model.addition}
                            hasDefault={false}
                            removable
                            limit={data.limits.modelChars}
                            stats={model.stats}
                            minRuns={data.limits.minRuns}
                            canWrite={canWrite}
                            apply={apply}
                            environment={target}
                            emptyLabel={gt`No addition for this model.`}
                            addLabel={gt`Write an addition`}
                          />
                        </ExpandRow>
                      ))}
                    </ul>
                  </DetailBlock>
                ) : null}
              </ExpandRow>
            );
          })}
        </ul>
      </section>

      <section className="flex flex-col gap-3">
        <TabIntro title={<T>Orchestrator instructions</T>}>
          <T>
            How the orchestrator rewrites tasks, picks models and delegates. Only you can change
            these.
          </T>
        </TabIntro>
        <ul className="flex flex-col divide-y rounded-lg border">
          {data.instructions.map((entry) => (
            <ExpandRow
              key={entry.name}
              title={instructionLabel(entry.name, gt)}
              meta={guideMeta(entry.guide, gt, gt`Not set`)}
            >
              <GuideEditor
                target={{ kind: "instructions", name: entry.name }}
                guide={entry.guide}
                hasDefault={entry.hasDefault}
                removable={false}
                limit={data.limits.instructionChars}
                stats={entry.stats}
                minRuns={data.limits.minRuns}
                canWrite={canWrite}
                apply={apply}
                environment={target}
              />
            </ExpandRow>
          ))}
          <ExpandRow
            title={<T>Fixed boundaries</T>}
            meta={
              <T>Always sent after the guides. Part of the server installation, not editable.</T>
            }
          >
            <GuideText text={data.boundaries} />
          </ExpandRow>
        </ul>
      </section>
    </div>
  );
}

export function BriefsTab({ target }: { readonly target: Target }) {
  const { data, error, isPending } = usePrompting(target);
  if (data === null) return <Loading error={error} isPending={isPending} />;
  return (
    <div className="py-6">
      <BriefHistory target={target} view={data} />
    </div>
  );
}

function targetLabel(target: PromptGuideTarget, gt: ReturnType<typeof useGT>) {
  switch (target.kind) {
    case "provider":
      return gt`${{ provider: providerLabel(target.provider) }} guide`;
    case "model":
      return gt`${{ provider: providerLabel(target.provider) }} · ${{ model: target.model }} addition`;
    case "instructions":
      return instructionLabel(target.name, gt);
  }
}

function instructionLabel(name: PromptInstructionName, gt: ReturnType<typeof useGT>) {
  switch (name) {
    case "rewrite":
      return gt`Task rewriting`;
    case "delegate":
      return gt`Delegation and escalation`;
    case "routing":
      return gt`Routing`;
  }
}

function AuthorBadge({ author }: { readonly author: PromptGuideAuthor }) {
  const gt = useGT();
  const labels: Record<PromptGuideAuthor, string> = {
    seed: gt({ context: "who wrote a guide version: the default file" })`default`,
    user: gt({ context: "who wrote a guide version: the operator" })`you`,
    research: gt({ context: "who wrote a guide version: model research" })`research`,
    orchestrator: gt({ context: "who wrote a guide version: the orchestrator" })`orchestrator`,
  };
  return (
    <Badge variant="secondary" size="sm">
      {labels[author]}
    </Badge>
  );
}

function GuideText({ text }: { readonly text: string }) {
  return (
    <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/40 p-3 font-sans text-sm">
      {text}
    </pre>
  );
}

function SourceLinks({ urls }: { readonly urls: ReadonlyArray<string> }) {
  if (urls.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-2">
      {urls.map((url) => (
        <a
          key={url}
          href={url}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex items-center gap-0.5 text-muted-foreground text-xs underline-offset-2 hover:underline"
        >
          {safeHost(url)}
          <ExternalLinkIcon className="size-3" />
        </a>
      ))}
    </span>
  );
}

function safeHost(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function GuideEditor({
  target,
  guide,
  hasDefault,
  removable,
  limit,
  stats,
  minRuns,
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
  readonly minRuns: number;
  readonly canWrite: boolean;
  readonly apply: Apply;
  readonly environment: Target;
  readonly emptyLabel?: string;
  readonly addLabel?: string;
}) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [panel, setPanel] = useState<"history" | "stats" | null>(null);
  const toggle = (next: "history" | "stats") => setPanel(panel === next ? null : next);
  if (editing) {
    return (
      <div className="flex flex-col gap-2">
        <Textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={Math.min(16, Math.max(4, text.split("\n").length + 1))}
          aria-label={targetLabel(target, gt)}
        />
        <div className="flex items-center gap-2">
          <span
            className={
              text.length > limit
                ? "flex-1 text-destructive text-xs"
                : "flex-1 text-muted-foreground text-xs"
            }
          >
            {gt`${{ used: text.length.toLocaleString() }} / ${{ limit: limit.toLocaleString() }} characters`}
          </span>
          <Button size="xs" variant="ghost-muted" onClick={() => setEditing(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            size="xs"
            disabled={text.trim().length === 0 || text.length > limit}
            onClick={async () => {
              const saved = await apply({
                action: "guide.save",
                target,
                text,
                baseVersion: guide?.version ?? null,
              });
              if (saved) setEditing(false);
            }}
          >
            <T>Save</T>
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {guide ? (
        <>
          <span className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
            {gt`Version ${{ version: guide.version }}`}
            <AuthorBadge author={guide.author} />
            {formatDateTimeTimestamp(new Date(guide.createdAt).toISOString(), timestampFormat)}
            {guide.reason ? <span>· {guide.reason}</span> : null}
            <SourceLinks urls={guide.sourceUrls} />
          </span>
          <GuideText text={guide.text} />
        </>
      ) : (
        <p className="text-muted-foreground text-sm">{emptyLabel ?? gt`No guide yet.`}</p>
      )}
      <div className="flex flex-wrap gap-1">
        {canWrite ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setText(guide?.text ?? "");
              setEditing(true);
            }}
          >
            {guide ? <T>Edit</T> : (addLabel ?? gt`Write a guide`)}
          </Button>
        ) : null}
        <Button size="xs" variant="ghost-muted" onClick={() => toggle("history")}>
          {panel === "history" ? <T>Hide history</T> : <T>History</T>}
        </Button>
        {guide ? (
          <Button size="xs" variant="ghost-muted" onClick={() => toggle("stats")}>
            {panel === "stats" ? <T>Hide results</T> : <T>Results</T>}
          </Button>
        ) : null}
        {canWrite && hasDefault ? (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => void apply({ action: "guide.reset", target })}
          >
            <T>Reset to default</T>
          </Button>
        ) : null}
        {canWrite && removable && guide ? (
          <Button
            size="xs"
            variant="ghost-destructive"
            onClick={() => void apply({ action: "guide.clear", target })}
          >
            <T>Remove</T>
          </Button>
        ) : null}
      </div>
      {panel === "history" ? (
        <VersionHistory
          target={target}
          environment={environment}
          canWrite={canWrite}
          apply={apply}
        />
      ) : null}
      {panel === "stats" ? <StatsTable stats={stats} minRuns={minRuns} /> : null}
    </div>
  );
}

function VersionHistory({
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
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [open, setOpen] = useState<string | null>(null);
  const { data, error } = useEnvironmentQuery(
    serverEnvironment.promptGuideVersions({
      environmentId: environment.environmentId,
      input: { instanceId: environment.instanceId, target },
    }),
  );
  if (data === null) {
    return <p className="text-muted-foreground text-xs">{error ?? gt`Loading…`}</p>;
  }
  if (data.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        <T>No earlier versions.</T>
      </p>
    );
  }
  return (
    <ul className="flex flex-col divide-y rounded-md border text-sm">
      {data.map((entry) => (
        <li key={entry.id} className="flex flex-col gap-2 p-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{gt`Version ${{ version: entry.version }}`}</span>
            <AuthorBadge author={entry.author} />
            {entry.status === "active" ? (
              <Badge variant="success" size="sm">
                <T>active</T>
              </Badge>
            ) : null}
            <span className="text-muted-foreground text-xs">
              {formatDateTimeTimestamp(new Date(entry.createdAt).toISOString(), timestampFormat)}
            </span>
            <span className="flex-1" />
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => setOpen(open === entry.id ? null : entry.id)}
            >
              {open === entry.id ? <T>Hide</T> : <T>Show</T>}
            </Button>
            {canWrite && entry.status !== "active" ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void apply({ action: "guide.revert", id: entry.id })}
              >
                <T>Restore</T>
              </Button>
            ) : null}
          </div>
          {open === entry.id ? <GuideText text={entry.text} /> : null}
        </li>
      ))}
    </ul>
  );
}

function StatsTable({
  stats,
  minRuns,
}: {
  readonly stats: ReadonlyArray<PromptGuideStats>;
  readonly minRuns: number;
}) {
  const gt = useGT();
  if (stats.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        <T>No finished delegations used this guide yet.</T>
      </p>
    );
  }
  const percent = (part: number, whole: number) =>
    whole === 0 ? "–" : `${Math.round((part / whole) * 100)}%`;
  return (
    <div className="flex flex-col gap-1">
      <table className="w-full text-left text-xs">
        <thead className="text-muted-foreground">
          <tr>
            <th className="font-normal">
              <T>Version</T>
            </th>
            <th className="font-normal">
              <T>Delegations</T>
            </th>
            <th className="font-normal">
              <T>OK</T>
            </th>
            <th className="font-normal">
              <T>Escalated</T>
            </th>
            <th className="font-normal">
              <T>Failed</T>
            </th>
            <th className="font-normal">
              <T>Failed commands per run</T>
            </th>
            <th className="font-normal">
              <T>Avg. tokens</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {stats.map((row) => (
            <tr key={row.version} className={row.enough ? "" : "text-muted-foreground"}>
              <td>{row.version}</td>
              <td>{row.runs}</td>
              <td>{percent(row.ok, row.runs)}</td>
              <td>{percent(row.escalated, row.runs)}</td>
              <td>{percent(row.failed, row.runs)}</td>
              <td>{row.avgFailures.toFixed(1)}</td>
              <td>{row.avgTokens === null ? "–" : row.avgTokens.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-muted-foreground text-xs">
        {gt`Greyed rows have fewer than ${{ minRuns }} delegations. Tasks differ between periods, so a difference is a hint, not proof.`}
      </p>
    </div>
  );
}

function ProposalCard({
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
  // Null until the operator types, so a changed proposal is never mistaken for their edit.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? proposal.proposedText;
  const approval = proposalApproval(proposal, draft);
  return (
    <article className="flex flex-col gap-2 rounded-lg border p-3">
      <header className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-sm">{targetLabel(proposal.target, gt)}</span>
        <AuthorBadge author={proposal.author} />
        {proposal.mode === "append" ? (
          <Badge variant="outline" size="sm">
            <T>addition</T>
          </Badge>
        ) : null}
        {proposal.stale ? (
          <Badge variant="warning" size="sm">
            <T>Guide changed since this was proposed</T>
          </Badge>
        ) : null}
      </header>
      {proposal.reason ? <p className="text-sm">{proposal.reason}</p> : null}
      <SourceLinks urls={proposal.sourceUrls} />
      {editing ? (
        <Textarea
          value={text}
          onChange={(event) => setDraft(event.target.value)}
          rows={Math.min(16, Math.max(4, text.split("\n").length + 1))}
          aria-label={targetLabel(proposal.target, gt)}
        />
      ) : approval.edited ? (
        <>
          <p className="font-medium text-xs">
            <T>Your edited text will be saved:</T>
          </p>
          <GuideText text={text} />
          <p className="text-muted-foreground text-xs">
            <T>The changes below describe the original proposal, not your edit.</T>
          </p>
          <Diff lines={proposal.diff} />
        </>
      ) : (
        <Diff lines={proposal.diff} />
      )}
      {approval.blocked ? (
        <p role="alert" className="text-destructive-foreground text-xs">
          <T>The text is empty, so it cannot be approved.</T>
        </p>
      ) : null}
      {canWrite ? (
        <div className="flex flex-wrap gap-1">
          <Button size="xs" disabled={approval.blocked} onClick={() => void apply(approval.action)}>
            {approval.edited ? <T>Approve edited text</T> : <T>Approve</T>}
          </Button>
          <Button size="xs" variant="ghost-muted" onClick={() => setEditing(!editing)}>
            {editing ? (
              <T>Show changes</T>
            ) : approval.edited ? (
              <T>Keep editing</T>
            ) : (
              <T>Edit before approving</T>
            )}
          </Button>
          {approval.edited ? (
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                setDraft(null);
                setEditing(false);
              }}
            >
              <T>Discard my edits</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => void apply({ action: "proposal.dismiss", id: proposal.id })}
          >
            <T>Dismiss</T>
          </Button>
        </div>
      ) : null}
    </article>
  );
}

function Diff({ lines }: { readonly lines: PromptGuideProposal["diff"] }) {
  return (
    <pre className="max-h-96 overflow-auto rounded-md border font-mono text-xs">
      {lines.map((line, index) => (
        <div
          // oxlint-disable-next-line react/no-array-index-key -- diff lines repeat and have no identity
          key={index}
          className={
            line.op === "+"
              ? "whitespace-pre-wrap bg-success/10 px-2"
              : line.op === "-"
                ? "whitespace-pre-wrap bg-destructive/10 px-2 line-through decoration-destructive/40"
                : "whitespace-pre-wrap px-2 text-muted-foreground"
          }
        >
          {line.op}
          {line.text ? ` ${line.text}` : ""}
        </div>
      ))}
    </pre>
  );
}

function BriefHistory({ target, view }: { readonly target: Target; readonly view: PromptingView }) {
  const gt = useGT();
  const [outcome, setOutcome] = useState<string>(ANY);
  const [model, setModel] = useState<string>(ANY);
  const [project, setProject] = useState<string>(ANY);
  const [cursors, setCursors] = useState<ReadonlyArray<string | undefined>>([undefined]);
  const models = view.providers.flatMap((provider) =>
    provider.models.map((entry) => ({
      key: `${provider.provider}/${entry.model}`,
      entry,
      provider,
    })),
  );
  const chosen = models.find((entry) => entry.key === model);
  const filter: DelegationBriefFilter = {
    ...(outcome === ANY
      ? {}
      : { outcome: outcome as NonNullable<DelegationBriefFilter["outcome"]> }),
    ...(chosen ? { provider: chosen.provider.provider, model: chosen.entry.model } : {}),
    ...(project === ANY ? {} : { project }),
  };
  const reset = () => setCursors([undefined]);
  const outcomes: Record<string, string> = {
    [ANY]: gt`All outcomes`,
    running: gt({ context: "delegation outcome" })`Running`,
    ok: gt({ context: "delegation outcome" })`OK`,
    escalated: gt({ context: "delegation outcome" })`Escalated`,
    failed: gt({ context: "delegation outcome" })`Failed`,
    cancelled: gt({ context: "delegation outcome" })`Cancelled`,
  };
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="font-medium text-sm">
            <T>Briefs sent to workers</T>
          </h2>
          <p className="text-muted-foreground text-xs">
            {gt`The newest ${{ count: view.limits.briefsKept.toLocaleString() }} briefs from the last ${{ days: view.limits.briefDays }} days.`}
          </p>
        </div>
        <FilterSelect
          label={gt`Outcome`}
          value={outcome}
          options={Object.entries(outcomes).map(([value, label]) => ({ value, label }))}
          onChange={(next) => {
            setOutcome(next);
            reset();
          }}
        />
        <FilterSelect
          label={gt`Model`}
          value={model}
          options={[
            { value: ANY, label: gt`All models` },
            ...models.map((entry) => ({ value: entry.key, label: entry.entry.name })),
          ]}
          onChange={(next) => {
            setModel(next);
            reset();
          }}
        />
        {view.projects.length > 0 ? (
          <FilterSelect
            label={gt`Project`}
            value={project}
            options={[
              { value: ANY, label: gt`All projects` },
              ...view.projects.map((path) => ({
                value: path,
                label: path.split("/").pop() || path,
              })),
            ]}
            onChange={(next) => {
              setProject(next);
              reset();
            }}
          />
        ) : null}
      </div>
      <ul className="flex flex-col divide-y rounded-lg border">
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
      </ul>
    </section>
  );
}

function FilterSelect({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => next && onChange(next)}>
      <SelectTrigger aria-label={label} size="sm" className="w-auto max-w-48">
        <SelectValue>{options.find((option) => option.value === value)?.label}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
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
  if (data === null) {
    return <li className="p-3 text-muted-foreground text-sm">{error ?? gt`Loading…`}</li>;
  }
  if (data.items.length === 0 && filter.cursor === undefined) {
    return (
      <li className="p-3 text-muted-foreground text-sm">
        {filter.provider || filter.model || filter.project || filter.outcome ? (
          <T>No briefs match these filters.</T>
        ) : (
          <T>No briefs yet. They appear when the orchestrator delegates work.</T>
        )}
      </li>
    );
  }
  return (
    <>
      {data.items.map((brief) => (
        <BriefRow key={brief.workerId} brief={brief} providers={providers} />
      ))}
      {last && data.nextCursor ? (
        <li className="p-2">
          <Button size="xs" variant="ghost-muted" onClick={() => onMore(data.nextCursor!)}>
            <T>Show older</T>
          </Button>
        </li>
      ) : null}
    </>
  );
}

function BriefRow({
  brief,
  providers,
}: {
  readonly brief: DelegationBrief;
  readonly providers: PromptingView["providers"];
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [open, setOpen] = useState(false);
  const versions = brief.guideVersions;
  const outcome =
    brief.outcome === null ? (
      <Badge variant="info" size="sm">
        <T>running</T>
      </Badge>
    ) : (
      <Badge
        variant={
          brief.outcome === "ok"
            ? "success"
            : brief.outcome === "cancelled"
              ? "secondary"
              : "warning"
        }
        size="sm"
      >
        {statusLabel(brief.status ?? brief.outcome, m)}
      </Badge>
    );
  return (
    <li className="flex flex-col gap-2 p-3 text-sm">
      <button
        type="button"
        className="flex flex-wrap items-center gap-2 text-left"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <span className="font-medium">{briefModelName(providers, brief)}</span>
        {outcome}
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{brief.task}</span>
        <span className="text-muted-foreground text-xs">
          {formatDateTimeTimestamp(new Date(brief.createdAt).toISOString(), timestampFormat)}
        </span>
      </button>
      {open ? (
        <div className="flex flex-col gap-2">
          {brief.reason ? (
            <p className="text-muted-foreground text-xs">{gt`Why this model: ${{ reason: brief.reason }}`}</p>
          ) : null}
          <BriefPart label={gt`Your prompt`} text={brief.original} />
          <BriefPart label={gt`Worker task`} text={brief.task} />
          <BriefPart label={gt`Context`} text={brief.context} />
          <p className="text-muted-foreground text-xs">
            {gt`Guide versions: ${{ provider: versions.provider ?? "–" }} provider, ${{ model: versions.model ?? "–" }} model, ${{ rewrite: versions.rewrite ?? "–" }} rewriting`}
            {brief.failures !== null
              ? ` · ${gt`${plural(
                  { count: brief.failures },
                  {
                    one: part`${{ count: brief.failures }} failed command`,
                    other: part`${{ count: brief.failures }} failed commands`,
                  },
                )}`}`
              : ""}
            {brief.tokens ? ` · ${gt`${{ tokens: brief.tokens.toLocaleString() }} tokens`}` : ""}
          </p>
        </div>
      ) : null}
    </li>
  );
}

function BriefPart({ label, text }: { readonly label: string; readonly text: string }) {
  if (!text) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-muted-foreground text-xs">{label}</span>
      <GuideText text={text} />
    </div>
  );
}
