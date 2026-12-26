import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Linking } from "react-native";
import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentScope } from "../../state/session";
import {
  environmentConnectedAtom,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import { supportsPrivateAndroidPush } from "../agent-awareness/androidNotifications";
import { enablePrivateAndroidPush } from "../agent-awareness/privateAndroidPush";
import { registerPrivateAndroidPush } from "../agent-awareness/privatePushRegistration";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

function EnvironmentPushRow(props: { readonly id: EnvironmentId; readonly label: string }) {
  const gt = useGT();
  const connected = useAtomValue(environmentConnectedAtom(props.id));
  const canOperate = useEnvironmentScope(props.id, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(props.id, AuthOrchestrationReadScope);
  const [status, setStatus] = useState<{ available: boolean; enabled: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the paired server's current registration when its connection opens.
  useEffect(() => {
    if (!connected || !canOperate || !canRead) return;
    let active = true;
    void registerPrivateAndroidPush(props.id, { action: "status" }).then((result) => {
      if (active) setStatus(result ?? { available: false, enabled: false });
    });
    return () => {
      active = false;
    };
  }, [props.id, connected, canOperate, canRead]);

  const apply = async (enabled: boolean) => {
    if (enabled) {
      const result = await enablePrivateAndroidPush(props.id, gt`Quotient run alerts`);
      if (result === "permission-denied") {
        Dialog.alert(
          gt`Allow notifications`,
          gt`Allow Quotient notifications in Android Settings.`,
          [
            { text: gt`Cancel`, style: "cancel" },
            {
              text: gt`Open Settings`,
              onPress: () => {
                void Linking.openSettings();
              },
            },
          ],
        );
        return;
      }
      if (result !== "enabled") throw new Error("Android push registration failed");
      setStatus({ available: true, enabled: true });
    } else {
      const result = await registerPrivateAndroidPush(props.id, { action: "disable" });
      if (!result) throw new Error("Android push unregistration failed");
      setStatus(result);
    }
  };
  const change = async (enabled: boolean) => {
    setSaving(true);
    await apply(enabled)
      .catch(() => {
        Dialog.alert(
          gt`Could not update notifications`,
          gt`Reconnect to the environment and try again.`,
        );
      })
      .finally(() => setSaving(false));
  };

  if (!connected || !canOperate || !canRead || status?.available === false) {
    return (
      <SettingsRow
        label={props.label}
        icon={undefined}
        valuePosition="below"
        value={
          !connected
            ? gt`Connect to change notifications`
            : !canOperate || !canRead
              ? gt`This pairing cannot operate threads`
              : gt`Private push is unavailable on this server`
        }
        disabled
      />
    );
  }
  return (
    <SettingsSwitchRow
      label={props.label}
      value={status?.enabled ?? false}
      disabled={saving || status === null}
      onValueChange={(enabled) => {
        void change(enabled);
      }}
    />
  );
}

export function PrivateAndroidNotifications() {
  const gt = useGT();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const connections = Object.values(savedConnectionsById).filter(
    (connection) => !connection.relayManaged,
  );
  if (!supportsPrivateAndroidPush())
    return (
      <SettingsSection>
        <SettingsRow
          icon={undefined}
          label={gt`Private Android push is unavailable in this build`}
          disabled
        />
      </SettingsSection>
    );
  return (
    <SettingsSection
      title={gt`Paired environments`}
      footer={gt`Get alerts for approvals, finished runs, quota resets that need a manual resume, and quotas that reach 80% or 95%.`}
    >
      {connections.length ? (
        connections.map((connection) => (
          <EnvironmentPushRow
            key={connection.environmentId}
            id={connection.environmentId}
            label={connection.environmentLabel}
          />
        ))
      ) : (
        <SettingsRow icon={undefined} label={gt`Pair an environment to receive alerts`} disabled />
      )}
    </SettingsSection>
  );
}
