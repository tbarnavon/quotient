import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  environmentsRefreshInterval,
  invitationCountdown,
  linkedTaskStatusLabels,
  parseQuotientLink,
  peerText,
  relaysNeedReconnect,
  relayStateLabels,
  shortEnvironmentAddress,
  sortedLinkedEnvironments,
  sortedLinkedTasks,
} from "@t3tools/client-runtime/quotient-environments";
import { networkProjectFolder } from "@t3tools/client-runtime/quotient-network";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProviderInstanceId,
  QuotientEnvironmentsChange,
  QuotientEnvironmentsView,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function GroupHeading({ children }: { readonly children: ReactNode }) {
  return (
    <h3 className="px-3 pt-4 pb-1 font-medium text-muted-foreground text-xs sm:px-4">{children}</h3>
  );
}

function Problem({ children }: { readonly children: string }) {
  return (
    <span role="alert" className="break-words text-destructive-foreground">
      {children}
    </span>
  );
}

/** Text another computer chose, kept to one line. */
function PeerText({ text }: { readonly text: string }) {
  return (
    <span className="block min-w-0 truncate" title={peerText(text, 300)}>
      {peerText(text, 200)}
    </span>
  );
}

/** Reloads the view while the section is shown, and ticks while an invitation is open. */
function useLiveView(
  view: QuotientEnvironmentsView | null,
  isPending: boolean,
  refresh: () => void,
) {
  const [now, setNow] = useState(() => Date.now());
  const latest = useRef({ isPending, refresh });
  useEffect(() => {
    latest.current = { isPending, refresh };
  });
  const expiresAt = view?.invitation?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  const interval = environmentsRefreshInterval(view, now);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!latest.current.isPending) latest.current.refresh();
    }, interval);
    return () => clearInterval(timer);
  }, [interval]);
  return now;
}

/** Pairs this Quotient environment with others so their orchestrators can send each other work. */
export function QuotientEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    serverEnvironment.quotientEnvironments({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const command = serverEnvironment.updateQuotientEnvironments;
  const canWrite = useAtomValue(command.permissionAtom(props.environmentId)) && !props.readOnly;
  const run = useAtomCommand(command, { reportFailure: false });
  const now = useLiveView(data, isPending, refresh);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  /** What is running, so its button can show it. */
  const [busy, setBusy] = useState<QuotientEnvironmentsChange["action"] | null>(null);
  const busyRef = useRef(false);
  /** The last failure, shown on the row whose key it carries. */
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  /** Edits not yet saved; null shows the stored value. */
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [relayDraft, setRelayDraft] = useState<string | null>(null);
  const [linkText, setLinkText] = useState("");
  const [paired, setPaired] = useState(false);
  /** The secret link lives only here: reading the view never returns it. */
  const [invite, setInvite] = useState<{ link: string; expiresAt: number } | null>(null);

  const title = gt`Linked environments`;
  const description = gt`Let the orchestrator here send work to another computer running Quotient, and the reverse. Messages are end-to-end encrypted; the relay cannot read them.`;

  if (data === null) {
    return (
      <SettingsSection id="quotient-environments" title={title} description={description}>
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
          {error
            ? gt`Linked environments are unavailable. ${{ error }}`
            : isPending
              ? gt`Loading linked environments…`
              : null}
        </p>
      </SettingsSection>
    );
  }

  const disabled = !canWrite || busy !== null;
  const save = async (key: string, change: QuotientEnvironmentsChange) => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(change.action);
    setFailure(null);
    const result = await run({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, change },
    });
    busyRef.current = false;
    setBusy(null);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      setFailure({
        key,
        message:
          errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not change the linked environments.`,
      });
    }
    return null;
  };
  const problemFor = (key: string) =>
    failure?.key === key ? <Problem>{failure.message}</Problem> : undefined;

  const countdown =
    data.invitation === null ? null : invitationCountdown(data.invitation.expiresAt, now);
  const link =
    countdown !== null && invite !== null && invite.expiresAt === data.invitation?.expiresAt
      ? invite.link
      : null;

  const createInvitation = async () => {
    const view = await save("invite", { action: "invite" });
    const invitation = view?.invitation;
    if (invitation?.link !== undefined) {
      setInvite({ link: invitation.link, expiresAt: invitation.expiresAt });
    }
  };
  const cancelInvitation = async () => {
    if (await save("invite", { action: "cancel_invitation" })) setInvite(null);
  };
  const pair = async () => {
    const parsed = parseQuotientLink(linkText);
    if ("problem" in parsed) {
      setFailure({
        key: "accept",
        message:
          parsed.problem === "empty"
            ? gt`Paste an invitation link.`
            : gt`This is not an invitation link. It starts with quotient-link:`,
      });
      return;
    }
    setPaired(false);
    if (await save("accept", { action: "accept", link: parsed.link })) {
      setLinkText("");
      setPaired(true);
    }
  };
  const remove = async (address: string, name: string) => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove ${{ name }}? The two computers can no longer send each other work until they are paired again.`,
      { variant: "destructive" },
    );
    if (confirmed) await save(`env:${address}`, { action: "forget", address });
  };

  const textSetting = (input: {
    readonly key: "name" | "relay";
    readonly label: string;
    readonly stored: string;
    readonly draft: string | null;
    readonly setDraft: (draft: string | null) => void;
    readonly placeholder?: string;
    readonly change: (value: string) => QuotientEnvironmentsChange;
    readonly required?: boolean;
  }) => {
    const value = input.draft ?? input.stored;
    const unchanged = value.trim() === input.stored;
    const blocked = disabled || unchanged || (input.required === true && value.trim() === "");
    return canWrite ? (
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (blocked) return;
          void save(input.key, input.change(value.trim())).then((view) => {
            if (view) input.setDraft(null);
          });
        }}
      >
        <Input
          size="sm"
          className="w-56"
          aria-label={input.label}
          placeholder={input.placeholder}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          disabled={disabled}
          value={value}
          onChange={(event) => input.setDraft(event.currentTarget.value)}
        />
        <Button
          size="sm"
          type="submit"
          aria-label={gt`Save ${{ setting: input.label }}`}
          disabled={blocked}
        >
          <T>Save</T>
        </Button>
      </form>
    ) : null;
  };

  const environments = sortedLinkedEnvironments(data.environments);
  const tasks = sortedLinkedTasks(data.tasks);

  return (
    <SettingsSection id="quotient-environments" title={title} description={description}>
      {error !== null ? (
        <p className="px-3 pt-3 text-xs sm:px-4">
          <Problem>{error}</Problem>
        </p>
      ) : null}
      <SettingsRow
        title={gt`Link environments`}
        description={data.enabled ? gt`On` : gt`Off`}
        status={problemFor("enabled")}
        control={
          canWrite ? (
            <Switch
              checked={data.enabled}
              disabled={disabled}
              aria-label={gt`Link environments`}
              onCheckedChange={(on) =>
                void save("enabled", { action: "enable", enabled: Boolean(on) })
              }
            />
          ) : null
        }
      />
      {data.enabled ? (
        <>
          <SettingsRow
            title={gt`This environment's name`}
            description={canWrite ? gt`What paired environments see.` : data.name}
            status={problemFor("name")}
            control={textSetting({
              key: "name",
              label: gt`Name`,
              stored: data.name,
              draft: nameDraft,
              setDraft: setNameDraft,
              required: true,
              change: (name) => ({ action: "configure", name }),
            })}
          />
          <SettingsRow
            title={gt`Relay`}
            description={canWrite ? gt`Address of the relay that passes messages.` : data.relay}
            status={problemFor("relay")}
            control={textSetting({
              key: "relay",
              label: gt`Relay address`,
              stored: data.relay ?? "",
              draft: relayDraft,
              setDraft: setRelayDraft,
              placeholder: "wss://relay.example.com",
              change: (relay) => ({ action: "configure", relay: relay === "" ? null : relay }),
            })}
          />
          {data.relays.map((entry) => (
            <div key={entry.relay} className="px-3 py-1 text-xs sm:px-4">
              <p className="break-all text-muted-foreground">
                {entry.relay} · {messages(relayStateLabels[entry.state])}
              </p>
              {entry.error ? <Problem>{entry.error}</Problem> : null}
            </div>
          ))}
          {canWrite && relaysNeedReconnect(data) ? (
            <div className="px-3 py-1 text-xs sm:px-4">
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => void save("reconnect", { action: "reconnect" })}
              >
                <T>Reconnect</T>
              </Button>
              <p>{problemFor("reconnect")}</p>
            </div>
          ) : null}
          {canWrite ? (
            <SettingsRow
              title={gt`Invite an environment`}
              description={gt`Creates a link to paste on the other environment.`}
              status={problemFor("invite")}
              control={
                <div className="flex items-center gap-2">
                  {countdown !== null ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={disabled}
                      onClick={() => void cancelInvitation()}
                    >
                      <T>Cancel invitation</T>
                    </Button>
                  ) : null}
                  {link === null ? (
                    <Button size="sm" disabled={disabled} onClick={() => void createInvitation()}>
                      {countdown === null ? gt`Invite` : gt`New link`}
                    </Button>
                  ) : null}
                </div>
              }
            >
              {countdown !== null ? (
                <div className="space-y-2 pb-2 text-xs">
                  <p className="text-muted-foreground">
                    {gt`An invitation is open. It expires in ${{ time: countdown }}.`}
                  </p>
                  {link !== null ? (
                    <>
                      <div className="flex items-start gap-2">
                        <code className="min-w-0 flex-1 select-all break-all rounded-md border px-2 py-1">
                          {link}
                        </code>
                        <Button size="sm" variant="outline" onClick={() => copyToClipboard(link)}>
                          {isCopied ? gt`Copied` : gt`Copy`}
                        </Button>
                      </div>
                      <p className="text-warning">
                        <T>
                          Whoever has this link can pair once until it expires, so treat it like a
                          password.
                        </T>
                      </p>
                      <p className="text-muted-foreground">
                        <T>
                          Next, open Linked environments on the other environment and paste it under
                          “Join with a link”.
                        </T>
                      </p>
                    </>
                  ) : null}
                </div>
              ) : null}
            </SettingsRow>
          ) : null}
        </>
      ) : null}
      {canWrite ? (
        <SettingsRow
          title={gt`Join with a link`}
          description={gt`Paste the link created on the other environment. Pairing turns linking on.`}
          status={
            problemFor("accept") ??
            (paired ? (
              <span role="status">
                <T>
                  Paired. To receive work, turn on “Can send work here” on the computer that should
                  receive it.
                </T>
              </span>
            ) : undefined)
          }
          control={
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!disabled) void pair();
              }}
            >
              <Input
                size="sm"
                className="w-56"
                aria-label={gt`Invitation link`}
                placeholder="quotient-link:…"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={disabled}
                value={linkText}
                onChange={(event) => {
                  setLinkText(event.currentTarget.value);
                  if (failure?.key === "accept") setFailure(null);
                }}
              />
              <Button size="sm" type="submit" disabled={disabled || linkText.trim() === ""}>
                {busy === "accept" ? gt`Pairing…` : gt`Pair`}
              </Button>
            </form>
          }
        />
      ) : null}
      {environments.length > 0 ? (
        <>
          <GroupHeading>
            <T>Paired environments</T>
          </GroupHeading>
          <p className="px-3 pb-1 text-muted-foreground text-xs sm:px-4">
            <T>
              “Can send work here” lets that environment's orchestrator read and change files in
              your projects and run commands in sandboxes here, using your subscriptions. It is off
              by default. Turn it on, on the computer that should receive the work.
            </T>
          </p>
          {environments.map((environment) => {
            const name = peerText(environment.name) || shortEnvironmentAddress(environment.address);
            const key = `env:${environment.address}`;
            return (
              <SettingsRow
                key={environment.address}
                title={<PeerText text={name} />}
                description={`${shortEnvironmentAddress(environment.address)} · ${
                  environment.online ? gt`Online` : gt`Offline`
                } · ${environment.allowWork ? gt`Can send work here` : gt`Cannot send work here`}`}
                status={problemFor(key)}
                control={
                  canWrite ? (
                    <div className="flex items-center gap-2">
                      <span aria-hidden className="text-xs">
                        <T>Can send work here</T>
                      </span>
                      <Switch
                        checked={environment.allowWork}
                        disabled={disabled}
                        aria-label={gt`Can send work here: ${{ name }}`}
                        onCheckedChange={(on) =>
                          void save(key, {
                            action: "allow_work",
                            address: environment.address,
                            allowed: Boolean(on),
                          })
                        }
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={gt`Remove ${{ name }}`}
                        disabled={disabled}
                        onClick={() => void remove(environment.address, name)}
                      >
                        <T>Remove</T>
                      </Button>
                    </div>
                  ) : null
                }
              />
            );
          })}
        </>
      ) : null}
      {tasks.length > 0 ? (
        <>
          <GroupHeading>
            <T>Work received</T>
          </GroupHeading>
          {tasks.map((task) => {
            const name = peerText(task.title);
            const details = [
              peerText(task.environment, 40),
              task.project === null ? null : peerText(networkProjectFolder(task.project), 40),
              peerText(task.model, 40),
              messages(linkedTaskStatusLabels[task.status]),
              formatRelativeTimeLabel(
                new Date(task.finishedAt ?? task.startedAt).toISOString(),
                Date.now(),
                messages,
              ),
            ]
              .filter(Boolean)
              .join(" · ");
            const key = `task:${task.id}`;
            return (
              <SettingsRow
                key={task.id}
                title={<PeerText text={task.title} />}
                description={<PeerText text={details} />}
                status={problemFor(key)}
                control={
                  canWrite && task.status === "running" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={gt`Stop ${{ name }}`}
                      disabled={disabled}
                      onClick={() => void save(key, { action: "stop_task", id: task.id })}
                    >
                      <T>Stop</T>
                    </Button>
                  ) : null
                }
              />
            );
          })}
        </>
      ) : null}
    </SettingsSection>
  );
}
