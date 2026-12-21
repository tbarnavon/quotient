import { useAtomValue } from "@effect/atom-react";
import type { ProviderInstanceId, QuotientGitHubAction } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

/** Signs the Quotient core's GitHub CLI in with a device code. */
export function QuotientGitHub(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
}) {
  const gt = useGT();
  const { environmentId } = props.environment;
  const { data, error, refresh } = useEnvironmentQuery(
    serverEnvironment.quotientGitHub({ environmentId, input: { instanceId: props.instanceId } }),
  );
  const command = serverEnvironment.updateQuotientGitHub;
  const canWrite = useAtomValue(command.permissionAtom(environmentId));
  const run = useAtomCommand(command);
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
    await run({ environmentId, input: { instanceId: props.instanceId, action } });
    setBusy(false);
  };
  const problem = error ?? data?.error ?? null;

  return (
    <View className="gap-3 border-t border-border-subtle p-4">
      <View className="gap-1">
        <Text className="text-base text-foreground">{gt`GitHub`}</Text>
        <Text className="text-sm text-foreground-muted">
          {gt`Agents use this sign-in through Quotient and never see the token. Changes on GitHub follow each chat's permissions.`}
        </Text>
      </View>
      {signIn ? (
        <Text selectable className="text-base text-foreground">
          <T>
            Enter code <Var>{signIn.userCode}</Var> on GitHub to finish signing in.
          </T>
        </Text>
      ) : data?.account ? (
        <Text className="text-base text-foreground">
          <T>
            Signed in as <Var>{data.account}</Var>.
          </T>
        </Text>
      ) : data?.installed === false ? (
        <Text className="text-sm text-foreground-muted">
          {gt`The GitHub CLI is not installed on the Quotient server.`}
        </Text>
      ) : null}
      {problem ? <Text className="text-sm text-danger-foreground">{problem}</Text> : null}
      {!canWrite || !data?.installed ? null : signIn ? (
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            label={gt`Copy code & open GitHub`}
            onPress={() => {
              copyTextWithHaptic(signIn.userCode);
              void tryOpenExternalUrl(signIn.url);
            }}
          />
          <Button
            size="compact"
            tone="secondary"
            label={gt`Cancel`}
            disabled={busy}
            onPress={() => void send("cancel")}
          />
        </View>
      ) : (
        <View className="flex-row">
          {data.account && !data.error ? (
            <Button
              size="compact"
              tone="secondary"
              label={gt`Sign out`}
              loading={busy}
              disabled={busy}
              onPress={() => void send("sign-out")}
            />
          ) : (
            <Button
              size="compact"
              label={gt`Sign in with GitHub`}
              loading={busy}
              disabled={busy}
              onPress={() => void send("sign-in")}
            />
          )}
        </View>
      )}
    </View>
  );
}
