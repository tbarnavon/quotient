import { T, useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useDeadlinePassed } from "../../lib/clock";
import {
  type AppUpdateCheckState,
  discardPendingAppUpdate,
  isAppUpdateCheckAvailable,
  runAppUpdateCheck,
} from "../updates/app-updates";
import { type AppUpdateChannel, builtUpdateChannel } from "../updates/apk-update";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`About`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <AppSettingsSection />
        {isAppUpdateCheckAvailable() ? <AppUpdateSection /> : null}
      </ScrollView>
    </SettingsScreen>
  );
}

function AppSettingsSection() {
  const gt = useGT();
  const version = Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // EAS assigns build numbers remotely; only the installed binary knows its own.
  const build = Application.nativeBuildVersion;
  const versionWithBuild = build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;
  const versionRow = (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name="info.circle"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">
        <T>Version</T>
      </Text>
      <View className="items-end">
        <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
      </View>
    </View>
  );

  return (
    <SettingsSection title={gt({ context: "settings section about this mobile app" })`App`}>
      <SettingsRow icon="internaldrive" label={gt`Client Storage`} target="SettingsClientStorage" />
      <SettingsRow icon="stethoscope" label={gt`Diagnostics`} target="SettingsDiagnostics" />
      <SettingsRow
        icon="doc.on.doc"
        label={gt`Open source licenses`}
        target="SettingsOpenSourceLicenses"
      />
      <SettingsRow icon="doc.text" label={gt`Legal`} fullScreenTarget="SettingsLegal" />
      {versionRow}
    </SettingsSection>
  );
}

function AppUpdateSection() {
  const gt = useGT();
  const [checkState, setCheckState] = useState<{
    readonly state: AppUpdateCheckState;
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
  const updateInFlight = useRef(false);

  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const channel = AsyncResult.isSuccess(preferences)
    ? (preferences.value.updateChannel ?? builtUpdateChannel)
    : undefined;
  const busy =
    updateState === "checking" || updateState === "downloading" || updateState === "restarting";

  async function checkForUpdate(applyMode: "background" | "immediate") {
    // disabled updates next render; the ref blocks same-frame double taps.
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    // Failures arrive through onFailure; the settled result only matters for unlocking.
    await settlePromise(() =>
      runAppUpdateCheck({
        applyMode,
        onFailure: (message) => Dialog.alert(gt`Update failed`, message),
        onStateChange: (state) =>
          setCheckState({
            state,
            settledUntil: state === "current" ? Date.now() + 3000 : null,
          }),
      }),
    );
    updateInFlight.current = false;
  }

  const statusLabel =
    updateState === "checking"
      ? gt`Checking…`
      : updateState === "downloading"
        ? gt`Downloading…`
        : updateState === "ready"
          ? gt`Update ready`
          : updateState === "restarting"
            ? gt`Installing…`
            : updateState === "current"
              ? gt`Up to date`
              : undefined;

  const choices: ReadonlyArray<{
    readonly value: AppUpdateChannel;
    readonly label: string;
    readonly description: string;
  }> = [
    {
      value: "release",
      label: gt({ context: "release track" })`Release`,
      description: gt`Installs published releases only.`,
    },
    {
      value: "preview",
      label: gt({ context: "release track" })`Preview`,
      description: gt`Installs every new build of the main branch.`,
    },
  ];

  return (
    <SettingsSection title={gt`Update channel`}>
      {choices.map((choice, index) => (
        <ListChoiceRow
          key={choice.value}
          label={choice.label}
          description={choice.description}
          selected={channel === choice.value}
          separated={index > 0}
          disabled={!ready || busy}
          onPress={() => {
            if (channel === choice.value) return;
            void savePreferences({ updateChannel: choice.value });
            discardPendingAppUpdate();
            void checkForUpdate("background");
          }}
        />
      ))}
      <ListActionRow
        icon="arrow.down.circle"
        label={gt`Check for updates`}
        description={statusLabel}
        loading={busy}
        onPress={() => void checkForUpdate("immediate")}
      />
    </SettingsSection>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
