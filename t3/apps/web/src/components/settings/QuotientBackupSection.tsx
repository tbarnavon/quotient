import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId, QuotientBackupChange } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { getFormattingLocale } from "../../i18n/runtime";
import { formatBytes } from "../../lib/formatBytes";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Props = {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
};

/** The server's backups and the encrypted copy on a paired computer. Administrators only. */
export function QuotientBackupSection(props: Props) {
  const allowed = useAtomValue(
    serverEnvironment.updateQuotientBackup.permissionAtom(props.environmentId),
  );
  return allowed ? <Backups {...props} /> : null;
}

function Backups(props: Props) {
  const gt = useGT();
  const messages = useMessages();
  const { data, error, isPending } = useEnvironmentQuery(
    serverEnvironment.quotientBackup({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const run = useAtomCommand(serverEnvironment.updateQuotientBackup, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** Shown once, until the person says it is kept. It is never stored. */
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);

  const title = gt`Backups`;
  const description = gt`The server saves its chats, settings and logins once a day and keeps the last 7.`;

  if (data === null) {
    return (
      <SettingsSection id="quotient-backup" title={title} description={description}>
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
          {error
            ? gt`Backups are unavailable. ${{ error }}`
            : isPending
              ? gt`Loading backups…`
              : null}
        </p>
      </SettingsSection>
    );
  }

  const disabled = props.readOnly || saving;
  const save = async (change: QuotientBackupChange) => {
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
      if (result.value.recoveryCode !== undefined) setRecoveryCode(result.value.recoveryCode);
      if (change.action === "disable") setRecoveryCode(null);
    } else if (!isAtomCommandInterrupted(result)) {
      setFailure(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not change the backups.`,
      );
    }
  };
  const when = (time: number) => new Date(time).toLocaleString(getFormattingLocale());
  const { offsite, lastSuccessAt, lastFailure } = data;

  const offsiteText = () => {
    if (offsite === null) return gt`Off. Backups stay on the server only, not encrypted.`;
    const name = offsite.name;
    switch (offsite.state) {
      case "preparing":
        return gt`Preparing the encrypted copy for ${{ name }}…`;
      case "waiting":
        return gt`Waiting for ${{ name }}. It is sent when that computer is reachable.`;
      case "sending":
        return gt`Sending to ${{ name }}: ${{ percent: offsite.progress ?? 0 }}%`;
      case "failed":
        return gt`Could not back up to ${{ name }}. Quotient tries again.`;
      case "sent":
        return gt`On ${{ name }}: ${{ time: when(offsite.sentAt ?? 0) }}, ${{ size: formatBytes(offsite.size ?? 0) }}`;
    }
  };

  return (
    <SettingsSection id="quotient-backup" title={title} description={description}>
      {data.available ? null : (
        <p role="status" className="px-3 pt-3 text-warning text-xs sm:px-4">
          <T>The backup service is not running on this server.</T>
        </p>
      )}
      {failure !== null || error !== null ? (
        <p role="alert" className="px-3 pt-3 text-destructive-foreground text-xs sm:px-4">
          {failure ?? error}
        </p>
      ) : null}
      <SettingsRow
        title={gt`Last backup`}
        description={
          lastSuccessAt === null
            ? gt`No backup yet.`
            : data.size === null
              ? when(lastSuccessAt)
              : gt`${{ time: when(lastSuccessAt) }}, ${{ size: formatBytes(data.size) }}`
        }
        status={
          lastFailure === null ? undefined : (
            <span className={lastFailure.at > (lastSuccessAt ?? 0) ? "text-destructive-foreground" : undefined}>
              {gt`Last failure, ${{ time: when(lastFailure.at) }}: ${{ reason: lastFailure.error }}`}
            </span>
          )
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || !data.available || data.running}
            onClick={() => void save({ action: "now" })}
          >
            {data.running ? <T>Backing up…</T> : <T>Back up now</T>}
          </Button>
        }
      />
      <SettingsRow
        title={gt`Copy on another computer`}
        description={offsiteText()}
        status={
          offsite?.error ? (
            <span className="text-destructive-foreground">{offsite.error}</span>
          ) : undefined
        }
        control={
          offsite === null ? undefined : (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => void save({ action: "disable" })}
            >
              <T>Turn off</T>
            </Button>
          )
        }
      />
      {recoveryCode !== null ? (
        <SettingsRow
          title={gt`Recovery code`}
          description={gt`Write it down and keep it away from this server. It is shown only now, and without it the copies cannot be opened.`}
          control={
            <Button size="sm" onClick={() => setRecoveryCode(null)}>
              <T>I saved it</T>
            </Button>
          }
        >
          <code className="block select-all break-all pb-3 font-mono text-sm">{recoveryCode}</code>
        </SettingsRow>
      ) : null}
      {data.computers.length === 0 ? (
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
          <T>Pair another computer to keep a copy of the backups there.</T>
        </p>
      ) : null}
      {data.computers.map((computer) => {
        const name = computer.name;
        const count = computer.received.count;
        return (
          <SettingsRow
            key={computer.address}
            title={name}
            description={computer.online ? gt`Online` : gt`Offline`}
            status={
              count > 0
                ? gt`Backups of it kept here: ${{ count }}, ${{ size: formatBytes(computer.received.bytes) }}`
                : undefined
            }
            control={
              <div className="flex flex-wrap items-center gap-3">
                {offsite === null ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled || !data.available}
                    onClick={() => void save({ action: "enable", address: computer.address })}
                  >
                    <T>Back up to this computer</T>
                  </Button>
                ) : null}
                <label className="flex items-center gap-2 text-xs">
                  <T>Accept its backups</T>
                  <Switch
                    checked={computer.receiveAllowed}
                    disabled={disabled}
                    aria-label={gt`Accept backups from ${{ name }}`}
                    onCheckedChange={(allowed) =>
                      void save({
                        action: "receive",
                        address: computer.address,
                        allowed: Boolean(allowed),
                      })
                    }
                  />
                </label>
              </div>
            }
          />
        );
      })}
    </SettingsSection>
  );
}
