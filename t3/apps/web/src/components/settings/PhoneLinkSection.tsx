import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { invitationCountdown } from "@t3tools/client-runtime/quotient-environments";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PhoneLinkInvitation, PhoneLinkStatus } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, QrCodeIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { phoneLinkEnvironment } from "../../state/phoneLink";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function Problem({ children }: { readonly children: string }) {
  return (
    <span role="alert" className="block break-words text-destructive-foreground">
      {children}
    </span>
  );
}

/** Runs one of the phone link commands and keeps its failure to show. */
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

/** The QR code. It makes an invitation when it opens and cancels it when it closes. */
function PairPhoneDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly status: PhoneLinkStatus;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const create = useAtomCommand(phoneLinkEnvironment.createInvitation, { reportFailure: false });
  const cancel = useAtomCommand(phoneLinkEnvironment.cancelInvitation, { reportFailure: false });
  const { failure, setFailure, report } = useFailure();
  /** The text is a password: it lives only here, for as long as the dialog is open. */
  const [invitation, setInvitation] = useState<PhoneLinkInvitation | null>(null);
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
    invitation !== null && paired?.invitationId === invitation.id ? paired.name : null;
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
            <T>Pair a phone</T>
          </DialogTitle>
          <DialogDescription>
            <T>In the Quotient Android app, choose to pair with a QR code and scan this one.</T>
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
                    title={gt`QR code to pair a phone`}
                  />
                </div>
                <p className="text-muted-foreground tabular-nums">
                  {gt`Expires in ${{ time: countdown }}.`}
                </p>
                <p className="text-muted-foreground text-xs">
                  <T>Do not share this code. Whoever has it can use this computer.</T>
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
  readonly status: PhoneLinkStatus;
}) {
  const gt = useGT();
  const setRelay = useAtomCommand(phoneLinkEnvironment.setRelay, { reportFailure: false });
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
        <T>The relay passes encrypted messages between the phone and this computer.</T>
      </p>
      {failure !== null ? <Problem>{failure}</Problem> : null}
    </div>
  );
}

/** Pairs Android phones by QR code, over the encrypted relay. Needs permission to manage access. */
export function PhoneLinkSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { data: status, error } = useEnvironmentQuery(
    phoneLinkEnvironment.status({ environmentId, input: {} }),
  );
  const removePhone = useAtomCommand(phoneLinkEnvironment.removePhone, { reportFailure: false });
  const { failure, setFailure, report } = useFailure();
  const [pairing, setPairing] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  if (status === null) {
    return (
      <SettingsSection {...searchableSetting("pair-phone")}>
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
          {error !== null ? gt`Phone pairing is unavailable. ${{ error }}` : gt`Loading…`}
        </p>
      </SettingsSection>
    );
  }

  const remove = async (address: string, name: string) => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove ${{ name }}? It can no longer connect through the relay. To also sign it out, revoke it under Authorized clients.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setRemoving(address);
    setFailure(null);
    const result = await removePhone({ environmentId, input: { address } });
    setRemoving(null);
    if (result._tag !== "Success") report(result);
  };

  const unavailable =
    status.unavailable === "policy"
      ? gt`Your organization does not allow connections from other devices.`
      : status.unavailable === "no-auth"
        ? gt`This server runs without sign-in, so it cannot pair phones.`
        : null;
  const needsRelay = status.relayUrl === null;
  const relayProblem =
    status.connection === "replaced"
      ? gt`Another server took over the phone connection. Restart this one to take it back.`
      : status.error !== null
        ? gt`Relay problem: ${{ error: status.error }}`
        : status.connection === "waiting"
          ? gt`Cannot reach the relay. Trying again…`
          : null;

  return (
    <SettingsSection {...searchableSetting("pair-phone")}>
      {error !== null ? (
        <p className="px-3 pt-3 text-xs sm:px-4">
          <Problem>{error}</Problem>
        </p>
      ) : null}
      {unavailable !== null ? (
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">{unavailable}</p>
      ) : (
        <>
          <SettingsRow
            title={gt`Scan a QR code`}
            description={gt`Use the Android app on any network. The connection is end-to-end encrypted.`}
            status={relayProblem !== null ? <Problem>{relayProblem}</Problem> : undefined}
            control={
              <Button disabled={needsRelay} onClick={() => setPairing(true)}>
                <QrCodeIcon aria-hidden />
                <T>Pair a phone</T>
              </Button>
            }
          >
            {needsRelay ? (
              <>
                <p className="pb-2 text-xs">
                  <T>No relay is set up. Enter a relay address to pair a phone.</T>
                </p>
                <RelayField environmentId={environmentId} status={status} />
              </>
            ) : null}
          </SettingsRow>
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
      {status.phones.length > 0 ? (
        <>
          <h3 className="px-3 pt-3 pb-1 font-medium text-muted-foreground text-xs sm:px-4">
            <T>Paired phones</T>
          </h3>
          {status.phones.map((phone) => (
            <SettingsRow
              key={phone.address}
              title={
                <span className="block min-w-0 truncate" dir="auto" title={phone.name}>
                  {phone.name}
                </span>
              }
              description={
                phone.connected ? gt`Connected` : phone.online ? gt`Online` : gt`Offline`
              }
              control={
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={gt`Remove ${{ name: phone.name }}`}
                  disabled={removing !== null}
                  onClick={() => void remove(phone.address, phone.name)}
                >
                  <T>Remove</T>
                </Button>
              }
            />
          ))}
        </>
      ) : null}
      {failure !== null ? (
        <p className="px-3 py-2 text-xs sm:px-4">
          <Problem>{failure}</Problem>
        </p>
      ) : null}
      <p className="px-3 py-2 text-muted-foreground text-xs sm:px-4">
        <T>Other way to pair: use an address and code, under Authorized clients below.</T>
      </p>
      {pairing ? (
        <PairPhoneDialog
          environmentId={environmentId}
          status={status}
          onClose={() => setPairing(false)}
        />
      ) : null}
    </SettingsSection>
  );
}
