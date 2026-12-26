import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  invitationCountdown,
  linkedTaskStatusLabels,
  peerText,
  sortedLinkedTasks,
} from "@t3tools/client-runtime/quotient-environments";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  DeviceLinkInvitation,
  DeviceLinkStatus,
  DeviceOrchestratorState,
  EnvironmentId,
  LinkedDevice,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, LaptopIcon, PlusIcon, SmartphoneIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { desktopLink, forgetRemovedLinks } from "../../connection/desktopLink";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { deviceLinkEnvironment } from "../../state/deviceLink";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useDeviceConnect, useDeviceConnectProblem } from "./useDeviceConnect";

function Problem({ children }: { readonly children: string }) {
  return (
    <span role="alert" className="block break-words text-destructive-foreground">
      {children}
    </span>
  );
}

/** Keeps the failure of a command to show. */
function useFailure() {
  const gt = useGT();
  const messages = useMessages();
  const [failure, setFailure] = useState<string | null>(null);
  const report = (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    setFailure(
      errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
        gt`Something went wrong. Try again.`,
    );
  };
  return { failure, setFailure, report };
}

/** The QR code and link. It makes an invitation when it opens and cancels it when it closes. */
function AddDeviceDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly status: DeviceLinkStatus;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const create = useAtomCommand(deviceLinkEnvironment.createInvitation, { reportFailure: false });
  const cancel = useAtomCommand(deviceLinkEnvironment.cancelInvitation, { reportFailure: false });
  const { failure, setFailure, report } = useFailure();
  /** The text is a password: it lives only here, for as long as the dialog is open. */
  const [invitation, setInvitation] = useState<DeviceLinkInvitation | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [copyFailed, setCopyFailed] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => setCopyFailed(true),
  });
  /** A request answered after a newer one, or after closing, is cancelled. */
  const generation = useRef(0);
  const open = useRef<string | null>(null);
  /** Whether the status stream has shown this invitation, so its disappearance means it ended. */
  const listed = useRef<string | null>(null);

  const discard = (id: string) => {
    void cancel({ environmentId: props.environmentId, input: { id } });
  };
  const start = async () => {
    const current = ++generation.current;
    open.current = null;
    setInvitation(null);
    setFailure(null);
    setCopyFailed(false);
    const result = await create({ environmentId: props.environmentId, input: {} });
    if (current !== generation.current) {
      if (result._tag === "Success") discard(result.value.id);
      return;
    }
    if (result._tag !== "Success") return report(result);
    open.current = result.value.id;
    setNow(Date.now());
    setInvitation(result.value);
  };
  const stop = () => {
    generation.current += 1;
    if (open.current !== null) discard(open.current);
    open.current = null;
  };

  const actions = useRef({ start, stop });
  useEffect(() => {
    actions.current = { start, stop };
  });
  useEffect(() => {
    void actions.current.start();
    return () => actions.current.stop();
  }, []);
  useEffect(() => {
    if (invitation === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [invitation]);

  const { paired } = props.status;
  const pairedName =
    invitation !== null && paired?.invitationId === invitation.id ? peerText(paired.name) : null;
  const shown = props.status.invitation?.id;
  if (invitation !== null && shown === invitation.id) listed.current = invitation.id;
  const ended = invitation !== null && listed.current === invitation.id && shown !== invitation.id;
  const countdown =
    invitation === null || ended ? null : invitationCountdown(invitation.expiresAt, now);
  const expired = invitation !== null && pairedName === null && countdown === null;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            <T>Add a device</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              A phone scans this code in the Quotient app. On another computer, choose Add
              environment, then Paste link, and paste the link.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex min-h-72 flex-col items-center justify-center gap-3 text-center text-sm">
            {pairedName !== null ? (
              <p role="status" className="break-words font-medium">
                {gt`${{ name: pairedName }} is paired.`}
              </p>
            ) : failure !== null ? (
              <Problem>{failure}</Problem>
            ) : expired ? (
              <p role="status">
                <T>This code no longer works.</T>
              </p>
            ) : invitation === null ? (
              <p role="status" className="flex items-center gap-2 text-muted-foreground">
                <Spinner />
                <T>Creating a code…</T>
              </p>
            ) : (
              <>
                <div className="rounded-lg bg-white p-1">
                  <QRCodeSvg
                    value={invitation.text}
                    size={272}
                    level="L"
                    marginSize={4}
                    title={gt`QR code to add a device`}
                  />
                </div>
                <p className="text-muted-foreground tabular-nums">
                  {gt`Expires in ${{ time: countdown }}.`}
                </p>
                <p className="text-muted-foreground text-xs">
                  <T>Do not share this code or link. Whoever has it can use this computer.</T>
                </p>
                {copyFailed ? (
                  <Textarea
                    readOnly
                    rows={4}
                    aria-label={gt`Pairing link`}
                    value={invitation.text}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                ) : null}
              </>
            )}
            {props.status.error !== null && pairedName === null ? (
              <Problem>{gt`Relay problem: ${{ error: props.status.error }}`}</Problem>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={props.onClose}>
            {pairedName !== null ? gt`Done` : gt`Cancel`}
          </Button>
          {pairedName !== null ? null : expired || failure !== null ? (
            <Button onClick={() => void start()}>
              <T>New code</T>
            </Button>
          ) : invitation !== null ? (
            <Button variant="outline" onClick={() => copyToClipboard(invitation.text)}>
              {isCopied ? gt`Copied` : gt`Copy link`}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RelayField(props: {
  readonly environmentId: EnvironmentId;
  readonly status: DeviceLinkStatus;
}) {
  const gt = useGT();
  const setRelay = useAtomCommand(deviceLinkEnvironment.setRelay, { reportFailure: false });
  const { failure, setFailure, report } = useFailure();
  /** Edits not yet saved; null shows the stored value. */
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const stored = props.status.relayUrl ?? "";
  const value = draft ?? stored;
  const blocked = saving || value.trim() === stored;

  const save = async (relayUrl: string | null) => {
    if (relayUrl !== null && !/^https?:\/\//i.test(relayUrl)) {
      setFailure(gt`Enter an address that starts with https://`);
      return;
    }
    setSaving(true);
    setFailure(null);
    const result = await setRelay({ environmentId: props.environmentId, input: { relayUrl } });
    setSaving(false);
    if (result._tag === "Success") setDraft(null);
    else report(result);
  };

  return (
    <div className="space-y-1 pb-2 text-xs">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!blocked) void save(value.trim() || null);
        }}
      >
        <Input
          size="sm"
          className="w-64 max-w-full"
          aria-label={gt`Relay address`}
          placeholder="https://relay.example.com"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          disabled={saving}
          value={value}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setFailure(null);
          }}
        />
        <Button size="sm" type="submit" disabled={blocked}>
          <T>Save</T>
        </Button>
        {props.status.relaySource === "settings" ? (
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => void save(null)}>
            <T>Use default</T>
          </Button>
        ) : null}
      </form>
      <p className="text-muted-foreground">
        <T>The relay passes encrypted messages between your devices. It cannot read them.</T>
      </p>
      {failure !== null ? <Problem>{failure}</Problem> : null}
    </div>
  );
}

/** Whether the orchestrator here can send work to a computer, in plain words. */
function orchestratorText(
  state: DeviceOrchestratorState | null,
  gt: ReturnType<typeof useGT>,
): string | null {
  switch (state) {
    case "ready":
      return gt`The orchestrator here can send it work.`;
    case "pending":
      return gt`Getting ready so the orchestrator here can send it work…`;
    case "not-allowed":
      return gt`It doesn't let this computer use it, so the orchestrator here can't send it work.`;
    case "unavailable":
      return gt`Sending it work needs the Quotient orchestrator on both computers.`;
    case null:
      return null;
  }
}

function DeviceRow(props: {
  readonly environmentId: EnvironmentId;
  readonly device: LinkedDevice;
  /** Whether this client's own server is the one listed, so it can open the computer. */
  readonly canOpen: boolean;
  readonly busy: boolean;
  readonly onRun: (address: string, run: () => Promise<void>) => Promise<void>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { device } = props;
  const name = peerText(device.name);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const setAllowed = useAtomCommand(deviceLinkEnvironment.setAllowed, { reportFailure: false });
  const removeDevice = useAtomCommand(deviceLinkEnvironment.remove, { reportFailure: false });
  const setEnabled = useAtomCommand(environmentCatalog.setEnabled, { reportFailure: false });
  const removeRoute = useAtomCommand(environmentCatalog.removeRoute, { reportFailure: false });
  const connect = useDeviceConnect();
  const connectProblem = useDeviceConnectProblem();
  const { failure, setFailure, report } = useFailure();
  const saved =
    device.environmentId === null ? undefined : catalog.entries.get(device.environmentId);
  const isComputer = device.kind === "computer";
  const status = device.connected ? gt`Connected` : device.online ? gt`Online` : gt`Offline`;
  const orchestrator = isComputer ? orchestratorText(device.orchestrator, gt) : null;

  const toggle = (allowed: boolean) =>
    props.onRun(device.address, async () => {
      setFailure(null);
      const result = await setAllowed({
        environmentId: props.environmentId,
        input: { address: device.address, allowed },
      });
      report(result);
    });

  const open = () =>
    props.onRun(device.address, async () => {
      setFailure(null);
      if (saved !== undefined) {
        if (!saved.enabled) {
          const result = await setEnabled({ environmentId: saved.target.environmentId, enabled: true });
          if (result._tag !== "Success") return report(result);
        }
      } else {
        const outcome = await connect({ _tag: "Open", address: device.address }, () =>
          Promise.resolve(true),
        );
        if (outcome._tag !== "Connected") {
          const problem = connectProblem(outcome);
          if (problem !== null) setFailure(problem);
          return;
        }
      }
      toastManager.add({
        type: "success",
        title: gt`${{ name }} is open`,
        description: gt`Its projects and chats are in the sidebar.`,
      });
      void navigate({ to: "/" });
    });

  const remove = () =>
    props.onRun(device.address, async () => {
      const confirmed = await ensureLocalApi().dialogs.confirm(
        gt`Remove ${{ name }}? It is signed out, and the pairing ends on both devices. To use it again, add it again.`,
        { variant: "destructive" },
      );
      if (!confirmed) return;
      setFailure(null);
      const result = await removeDevice({
        environmentId: props.environmentId,
        input: { address: device.address },
      });
      if (result._tag !== "Success") return report(result);
      // Its saved route through the relay cannot work any more.
      if (saved !== undefined) {
        for (const route of [
          { target: saved.target, profile: saved.profile },
          ...(saved.alternateRoutes ?? []),
        ]) {
          const profile = Option.getOrUndefined(route.profile);
          if (
            route.target._tag === "BearerConnectionTarget" &&
            profile?._tag === "BearerConnectionProfile" &&
            profile.link === device.address
          ) {
            const routeId = route.target.connectionId;
            const removed = await removeRoute({
              environmentId: saved.target.environmentId,
              routeId,
            });
            if (removed._tag !== "Success") continue;
            await forgetRemovedLinks(
              desktopLink(),
              { entry: route, routeId },
              appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.values(),
            );
          }
        }
      }
    });

  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-2">
          {isComputer ? (
            <LaptopIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <SmartphoneIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="block min-w-0 truncate" dir="auto" title={name}>
            {name}
          </span>
        </span>
      }
      description={
        <>
          <span className="block">
            {isComputer ? gt`Computer · ${{ status }}` : gt`Phone · ${{ status }}`}
          </span>
          {orchestrator !== null ? <span className="block">{orchestrator}</span> : null}
        </>
      }
      status={failure !== null ? <Problem>{failure}</Problem> : undefined}
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <label className="flex items-center gap-2 text-xs">
            <Switch
              size="sm"
              checked={device.allowed}
              disabled={props.busy}
              aria-label={gt`${{ name }} can use this computer`}
              onCheckedChange={(checked) => void toggle(checked)}
            />
            <T>Can use this computer</T>
          </label>
          {isComputer && props.canOpen ? (
            <Button
              size="sm"
              variant="outline"
              aria-label={gt`Open ${{ name }}`}
              disabled={props.busy || (saved === undefined && device.allowsThis === false)}
              title={
                saved === undefined && device.allowsThis === false
                  ? gt`It doesn't let this computer use it.`
                  : undefined
              }
              onClick={() => void open()}
            >
              <T>Open</T>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            aria-label={gt`Remove ${{ name }}`}
            disabled={props.busy}
            onClick={() => void remove()}
          >
            <T>Remove</T>
          </Button>
        </div>
      }
    />
  );
}

/**
 * Devices: phones and computers paired through the encrypted relay, and what each may do. Needs
 * permission to manage access.
 */
export function DevicesSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const { data: status, error } = useEnvironmentQuery(
    deviceLinkEnvironment.status({ environmentId, input: {} }),
  );
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const stopTask = useAtomCommand(deviceLinkEnvironment.stopTask, { reportFailure: false });
  const { failure, report } = useFailure();
  const [adding, setAdding] = useState(false);
  /** The device whose change is running, so its controls wait. */
  const [busy, setBusy] = useState<string | null>(null);
  const isHere = primaryEnvironmentId === environmentId;

  const section = searchableSetting("devices-pairing");
  const description = gt`Your phones and other computers. Paired devices talk through an encrypted relay, on any network.`;

  if (status === null) {
    return (
      <SettingsSection {...section} description={description}>
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4" role="status">
          {error !== null ? gt`Devices are unavailable. ${{ error }}` : gt`Loading…`}
        </p>
      </SettingsSection>
    );
  }

  const run = async (key: string, task: () => Promise<void>) => {
    setBusy(key);
    try {
      await task();
    } finally {
      setBusy(null);
    }
  };

  const unavailable =
    status.unavailable === "policy"
      ? gt`Your organization does not allow connections from other devices.`
      : status.unavailable === "no-auth"
        ? gt`This server runs without sign-in, so it cannot pair devices.`
        : null;
  const needsRelay = status.relayUrl === null;
  const relayProblem =
    status.connection === "replaced"
      ? gt`Another Quotient server on this computer took over the connection. Restart this one to take it back.`
      : status.error !== null
        ? gt`Relay problem: ${{ error: status.error }}`
        : status.connection === "waiting"
          ? gt`Cannot reach the relay. Trying again…`
          : null;
  const tasks = sortedLinkedTasks(status.tasks);

  return (
    <SettingsSection
      {...section}
      description={description}
      headerAction={
        unavailable === null ? (
          <Button size="xs" disabled={needsRelay} onClick={() => setAdding(true)}>
            <PlusIcon aria-hidden />
            <T>Add a device</T>
          </Button>
        ) : undefined
      }
    >
      {error !== null ? (
        <p className="px-3 pt-3 text-xs sm:px-4">
          <Problem>{error}</Problem>
        </p>
      ) : null}
      {unavailable !== null ? (
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">{unavailable}</p>
      ) : (
        <>
          {relayProblem !== null ? (
            <p className="px-3 pt-3 text-xs sm:px-4">
              <Problem>{relayProblem}</Problem>
            </p>
          ) : null}
          {needsRelay ? (
            <div className="px-3 pt-3 sm:px-4">
              <p className="pb-2 text-xs">
                <T>No relay is set up. Enter a relay address to add a device.</T>
              </p>
              <RelayField environmentId={environmentId} status={status} />
            </div>
          ) : null}
          {status.devices.length === 0 ? (
            <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
              <T>
                No devices yet. Add your phone to use this computer from anywhere, or another
                computer so each can use the other.
              </T>
            </p>
          ) : (
            status.devices.map((device) => (
              <DeviceRow
                key={device.address}
                environmentId={environmentId}
                device={device}
                canOpen={isHere}
                busy={busy !== null}
                onRun={run}
              />
            ))
          )}
          {needsRelay ? null : (
            <details className="group px-3 sm:px-4">
              <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-md text-muted-foreground text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                <T>Advanced</T>
                <ChevronRightIcon aria-hidden className="size-3 group-open:rotate-90" />
              </summary>
              <RelayField environmentId={environmentId} status={status} />
            </details>
          )}
        </>
      )}
      {tasks.length > 0 ? (
        <>
          <h3 className="px-3 pt-3 pb-1 font-medium text-muted-foreground text-xs sm:px-4">
            <T>Work received from other computers</T>
          </h3>
          {tasks.map((task) => {
            const title = peerText(task.title);
            const details = [
              peerText(task.environment, 40),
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
            return (
              <SettingsRow
                key={task.id}
                title={
                  <span className="block min-w-0 truncate" dir="auto" title={title}>
                    {title}
                  </span>
                }
                description={details}
                control={
                  task.status === "running" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={gt`Stop ${{ name: title }}`}
                      disabled={busy !== null}
                      onClick={() =>
                        void run(`task:${task.id}`, async () => {
                          report(await stopTask({ environmentId, input: { id: task.id } }));
                        })
                      }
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
      {failure !== null ? (
        <p className="px-3 py-2 text-xs sm:px-4">
          <Problem>{failure}</Problem>
        </p>
      ) : null}
      {adding ? (
        <AddDeviceDialog
          environmentId={environmentId}
          status={status}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </SettingsSection>
  );
}
