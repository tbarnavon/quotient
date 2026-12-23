import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId, QuotientGitHubAction } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useEffect, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Signs the Quotient core's GitHub CLI in with a device code. */
export function QuotientGitHubSection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const { data, error, refresh } = useEnvironmentQuery(
    serverEnvironment.quotientGitHub({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const command = serverEnvironment.updateQuotientGitHub;
  const canWrite = useAtomValue(command.permissionAtom(props.environmentId)) && !props.readOnly;
  const run = useAtomCommand(command);
  const { copyToClipboard } = useCopyToClipboard();
  const [busy, setBusy] = useState(false);
  const signIn = data?.signIn ?? null;
  const waiting = signIn !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the core while the user approves the code on GitHub
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(refresh, 3_000);
    return () => clearInterval(timer);
  }, [waiting, refresh]);

  const send = async (action: QuotientGitHubAction) => {
    setBusy(true);
    await run({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, action },
    });
    setBusy(false);
  };

  const problem = error ?? data?.error ?? null;
  const description = signIn ? (
    <T>
      Enter code <Var>{<span className="font-mono text-foreground">{signIn.userCode}</span>}</Var>{" "}
      on GitHub to finish signing in.
    </T>
  ) : data?.account ? (
    <T>
      Signed in as <Var>{data.account}</Var>.
    </T>
  ) : data?.installed === false ? (
    gt`The GitHub CLI is not installed on the Quotient server.`
  ) : (
    gt`Lets Quotient work with your repositories, pull requests, issues and CI runs.`
  );

  return (
    <SettingsSection
      id="quotient-github"
      title={gt`GitHub`}
      description={gt`Agents use this sign-in through Quotient and never see the token. Changes on GitHub follow each chat's permissions.`}
    >
      <SettingsRow
        title={gt`GitHub account`}
        description={description}
        status={problem ? <span className="text-destructive-foreground">{problem}</span> : null}
        control={
          !canWrite || !data?.installed ? null : signIn ? (
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void send("cancel")}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                render={<a href={signIn.url} target="_blank" rel="noreferrer noopener" />}
                onClick={() => copyToClipboard(signIn.userCode, undefined)}
              >
                <T>Copy code & open GitHub</T>
              </Button>
            </div>
          ) : data.account && !data.error ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void send("sign-out")}
            >
              <T>Sign out</T>
            </Button>
          ) : (
            <Button size="sm" disabled={busy} onClick={() => void send("sign-in")}>
              <T>Sign in with GitHub</T>
            </Button>
          )
        }
      />
    </SettingsSection>
  );
}
