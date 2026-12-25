import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { getProviderClient, quotientNativeClients } from "@t3tools/client-runtime/provider-clients";
import { deriveAvailableInstanceId } from "@t3tools/client-runtime/provider-instance-ids";
import { useMessages, T, useGT, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  ProviderInstanceId,
  PROVIDER_DISPLAY_NAMES,
  type ProviderAuthResponse,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Fragment, useRef, useState } from "react";
import { Pressable, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { MenuAction } from "@react-native-menu/menu";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts";
import { QuotientGitHub } from "./QuotientGitHub";
import { QuotientMemory } from "./QuotientMemory";
import { QuotientEnvironments } from "./QuotientEnvironments";
import { QuotientNetwork } from "./QuotientNetwork";
import { QuotientSettings } from "./QuotientSettings";
import { CLAUDE_DRIVER } from "./claude-accounts";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

export function SettingsProviderAccountsRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const permittedEnvironments = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt`Providers`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => {
            const providers = managedProviders(environment, providersByEnvironment);
            const orchestrators = providers.filter(
              (provider) => provider.orchestratorModel !== undefined,
            );
            const quotient = providers.filter(
              (provider) => provider.driver === "quotient" && provider.enabled,
            );
            const titleSuffix = selectedTargets.length > 1 ? environment.label : undefined;
            const sectionTitle = (title: string) =>
              titleSuffix ? `${title} · ${titleSuffix}` : title;
            return (
              <Fragment key={environment.environmentId}>
                <SettingsSection title={environment.label}>
                  {!permittedEnvironments.has(environment.environmentId) ? (
                    <View className="gap-1 p-4">
                      <Text className="text-base text-foreground">
                        <T>Limited permissions</T>
                      </Text>
                      <Text className="text-sm text-foreground-muted">
                        {gt`This session can view ${{ environment: environment.label }}'s providers but can't change their settings.`}
                      </Text>
                    </View>
                  ) : (
                    <EnvironmentProviders environment={environment} providers={providers} />
                  )}
                </SettingsSection>
                {orchestrators.length > 0 ? (
                  <SettingsSection title={sectionTitle(gt`Orchestrator model`)}>
                    {orchestrators.map((provider) => (
                      <Fragment key={provider.instanceId}>
                        <OrchestratorModelSetting environment={environment} provider={provider} />
                        {provider.backupOrchestratorModel !== undefined ? (
                          <OrchestratorModelSetting
                            backup
                            environment={environment}
                            provider={provider}
                          />
                        ) : null}
                      </Fragment>
                    ))}
                  </SettingsSection>
                ) : null}
                {quotient.length > 0 ? (
                  <SettingsSection title={sectionTitle(gt`GitHub`)}>
                    {quotient.map((provider) => (
                      <QuotientGitHub
                        key={provider.instanceId}
                        environment={environment}
                        instanceId={provider.instanceId}
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                {quotient.map((provider) => (
                  <QuotientMemory
                    key={provider.instanceId}
                    environment={environment}
                    instanceId={provider.instanceId}
                    titleSuffix={titleSuffix}
                  />
                ))}
                {quotient.map((provider) => (
                  <QuotientNetwork
                    key={provider.instanceId}
                    environment={environment}
                    instanceId={provider.instanceId}
                    titleSuffix={titleSuffix}
                  />
                ))}
                {quotient.map((provider) => (
                  <QuotientEnvironments
                    // An invitation link belongs to the environment that made it.
                    key={`${environment.environmentId}:${provider.instanceId}`}
                    environment={environment}
                    instanceId={provider.instanceId}
                    titleSuffix={titleSuffix}
                  />
                ))}
                {quotient.map((provider) => (
                  <QuotientSettings
                    key={provider.instanceId}
                    environment={environment}
                    instanceId={provider.instanceId}
                    titleSuffix={titleSuffix}
                  />
                ))}
              </Fragment>
            );
          })
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentProviders({
  environment,
  providers,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const accounts = providers.filter(canManageProvider);
  // Claude on an older server has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts = providers.filter(
    (provider) => provider.driver === CLAUDE_DRIVER && !canManageProvider(provider),
  );
  const canAddClaude =
    isManagedDriverAllowed(environment.serverConfig.managedPolicy, CLAUDE_DRIVER) &&
    getProviderClient(CLAUDE_DRIVER) !== undefined;
  const isQuotientEnvironment = providers.some((provider) => provider.driver === "quotient");
  return (
    <>
      {accounts.map((provider, index) => (
        <ProviderAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          divider={index > 0}
        />
      ))}
      {accounts.length === 0 && claudeAccounts.length === 0 && !isQuotientEnvironment ? (
        <Text className="p-4 text-foreground-muted">
          <T>Configure a provider with in-app sign-in in web or desktop Settings.</T>
        </Text>
      ) : null}
      {claudeAccounts.map((provider, index) => (
        <ClaudeAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          divider={accounts.length + index > 0}
        />
      ))}
      {canAddClaude ? <AddClaudeAccount environment={environment} /> : null}
      {isQuotientEnvironment ? (
        <View className="flex-row flex-wrap gap-2">
          <AddNativeProvider environment={environment} />
          <RemoveNativeProvider environment={environment} />
        </View>
      ) : null}
    </>
  );
}

function AddNativeProvider({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const label = gt`Add provider`;
  const settings = environment.serverConfig.settings;
  const instances = Object.values(settings.providerInstances);
  const options = quotientNativeClients.filter(
    ({ driverKind }) =>
      isManagedDriverAllowed(environment.serverConfig.managedPolicy, driverKind) &&
      !instances.some((instance) => instance?.driver === driverKind && instance.enabled !== false),
  );
  const add = useAtomCommand(serverEnvironment.mutateProviderInstance);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);

  async function select(driver: string) {
    const option = options.find((candidate) => candidate.driverKind === driver);
    if (!option || pendingRef.current) return;
    const instanceId = ProviderInstanceId.make(
      deriveAvailableInstanceId(
        () => option.driverKind,
        option.label,
        new Set(Object.keys(settings.providerInstances)),
      ),
    );
    pendingRef.current = true;
    setPending(true);
    try {
      const result = await add({
        environmentId: environment.environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            operation: "create",
            instanceId,
            instance: { driver: option.driverKind, enabled: true },
          },
        },
      });
      if (result._tag === "Success") {
        await refresh({
          environmentId: environment.environmentId,
          input: { refreshModels: true },
        });
      }
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  if (options.length === 0) return null;
  return (
    <View className="items-start p-4">
      {pending ? (
        <AppActivityIndicator />
      ) : (
        <Menu
          title={label}
          actions={options.map((option) => ({ id: option.driverKind, title: option.label }))}
          onPressAction={({ nativeEvent }) => void select(nativeEvent.event)}
        >
          <ControlPill variant="pill" label={label} accessibilityLabel={label} />
        </Menu>
      )}
    </View>
  );
}

function RemoveNativeProvider({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const label = gt`Remove provider`;
  const removable = Object.entries(environment.serverConfig.settings.providerInstances).flatMap(
    ([instanceId, instance]) => {
      const client = quotientNativeClients.find((entry) => entry.driverKind === instance?.driver);
      return client ? [{ instanceId, label: instance?.displayName ?? client.label }] : [];
    },
  );
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const [pending, setPending] = useState(false);

  function confirmRemove(instanceId: string) {
    const entry = removable.find((candidate) => candidate.instanceId === instanceId);
    if (!entry || pending) return;
    Dialog.alert(
      gt`Remove ${{ provider: entry.label }}?`,
      gt`Its models leave the model picker on ${{ environment: environment.label }}. Its sign-in on the server is kept, so adding it again needs no new login.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            setPending(true);
            void mutate({
              environmentId: environment.environmentId,
              input: {
                patch: {},
                providerInstanceMutation: {
                  operation: "remove",
                  instanceId: ProviderInstanceId.make(entry.instanceId),
                },
              },
            })
              .then((result) =>
                result._tag === "Success"
                  ? refresh({ environmentId: environment.environmentId, input: {} })
                  : undefined,
              )
              .finally(() => setPending(false));
          },
        },
      ],
    );
  }

  if (removable.length === 0) return null;
  return (
    <View className="items-start p-4">
      {pending ? (
        <AppActivityIndicator />
      ) : (
        <Menu
          title={label}
          actions={removable.map((entry) => ({
            id: entry.instanceId,
            title: entry.label,
            attributes: { destructive: true },
          }))}
          onPressAction={({ nativeEvent }) => confirmRemove(nativeEvent.event)}
        >
          <ControlPill variant="pill" label={label} accessibilityLabel={label} />
        </Menu>
      )}
    </View>
  );
}

/** Stands for "no backup" among the menu actions, whose IDs are model slugs. */
const NONE = "none:";

function OrchestratorModelSetting({
  environment,
  provider,
  backup = false,
}: {
  readonly backup?: boolean;
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const label = backup ? gt`Backup orchestrator` : gt`Orchestrator model`;
  const command = serverEnvironment.setOrchestratorModel;
  const canWrite = useAtomValue(command.permissionAtom(environment.environmentId));
  const save = useAtomCommand(command);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // The two orchestrators must differ, so each list leaves out the other one's model.
  const other = backup ? provider.orchestratorModel : provider.backupOrchestratorModel;
  const models = (
    provider.textGenerationModels ??
    provider.models.filter((model) => model.supportsTextGeneration === true)
  ).filter((model) => model.slug !== other);
  const selected = backup ? (provider.backupOrchestratorModel ?? NONE) : provider.orchestratorModel;
  const active = models.find((model) => model.slug === selected);
  async function select(model: string) {
    if (!canWrite || pending || model === selected) return;
    setPending(true);
    setFailed(false);
    try {
      const result = await save({
        environmentId: environment.environmentId,
        input: {
          instanceId: provider.instanceId,
          model: model === NONE ? null : model,
          ...(backup ? { backup } : {}),
        },
      });
      setFailed(result._tag === "Failure" && !isAtomCommandInterrupted(result));
    } finally {
      setPending(false);
    }
  }
  const value = selected === NONE ? gt`None` : (active?.name ?? selected ?? label);
  return (
    <View className="gap-2 p-4">
      <Text className="text-sm text-foreground-muted">
        {backup
          ? gt`Takes over when the Orchestrator model cannot run. Applies from your next message.`
          : gt`The model that plans work and delegates it. Applies from your next message.`}
      </Text>
      {canWrite && !pending && models.length > 0 ? (
        <Menu
          title={label}
          actions={[...(backup ? [{ slug: NONE, name: gt`None` }] : []), ...models].map(
            (model) => ({
              id: model.slug,
              title: model.name,
              state: model.slug === selected ? "on" : "off",
            }),
          )}
          onPressAction={({ nativeEvent }) => void select(nativeEvent.event)}
        >
          <ControlPill variant="pill" label={value} accessibilityLabel={label} />
        </Menu>
      ) : (
        <Text className="text-sm text-foreground">{value}</Text>
      )}
      {failed ? (
        <Text
          accessibilityRole="alert"
          className="text-sm text-foreground"
        >{gt`Could not save the Orchestrator model.`}</Text>
      ) : null}
      {backup && provider.backupOrchestratorSharesAccount ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Both models use the same provider account, so they can fail together.`}
        </Text>
      ) : null}
    </View>
  );
}

/** Providers the environment's managed policy allows; the rest cannot run or sign in. */
function managedProviders(
  environment: SettingsTarget,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
) {
  return (providersByEnvironment.get(environment.environmentId) ?? []).filter((provider) =>
    isManagedDriverAllowed(environment.serverConfig.managedPolicy, provider.driver),
  );
}

function canManageProvider(provider: ServerProvider) {
  return Boolean(
    provider.setup?.canAuthenticate || (provider.driver === "acpRegistry" && provider.installed),
  );
}

function ProviderAccount({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const state = auth.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !auth.error &&
    state?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl;
  const disabled = pending || auth.error !== null || isDiscovering;
  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not update provider sign-in.`,
      );
    }
    return false;
  }
  function send(response: ProviderAuthResponse) {
    if (!state?.flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: state.flowId!, interactionId: interaction.id, response },
      }),
    );
  }
  const callbackIsCode = interaction?.type === "browser" && interaction.callbackKind === "code";
  function field(name: string, label: string, secret: boolean) {
    const oneTimeCode = name === "callback" && callbackIsCode;
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={label}
        secureTextEntry={secret}
        autoComplete={oneTimeCode ? "off" : undefined}
        textContentType={oneTimeCode ? "none" : undefined}
        importantForAutofill={oneTimeCode ? "no" : undefined}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={secret && interaction?.type === "terminal" ? 4_095 : 16_384}
        value={values[name] ?? ""}
        onChangeText={(value) => setDraft({ id: draftId, values: { ...values, [name]: value } })}
      />
    );
  }
  const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  const name = provider.displayName ?? providerName;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const methods = state?.methods ?? [];
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const signInDisabled = disabled || state === null;
  const canSignOut =
    !active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate);
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const status =
    active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message
      : !provider.enabled
        ? gt`Turned off`
        : signedIn
          ? gt`Signed in`
          : isDiscovering
            ? gt`Discovering sign-in methods…`
            : needsExternalSetup
              ? gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`
              : !provider.installed
                ? gt`Not installed`
                : usesCredentials
                  ? gt`Connect to load models`
                  : gt`Not signed in`;
  // A provider with several sign-in methods picks one from a menu on the same control.
  const methodActions: MenuAction[] = methods.map((method) => ({
    id: `method:${method.id}`,
    title: method.name,
  }));
  const removableMethods = methods.filter((method) => method.canRemove);
  const removeActions: MenuAction[] = removableMethods.length
    ? [
        {
          id: "remove",
          title: gt`Remove incomplete connection`,
          attributes: { disabled: disabled || active || !canRemoveMethod },
          subactions: removableMethods.map((method) => ({
            id: `remove:${method.id}`,
            title: method.name,
            attributes: { destructive: true, disabled: disabled || active || !canRemoveMethod },
          })),
        },
      ]
    : [];
  function startSignIn(methodId?: string) {
    void run(() => start(methodId ? { environmentId, input: { instanceId, methodId } } : target));
  }
  function signOut() {
    Dialog.alert(
      gt`Sign out?`,
      gt`Running threads sharing this sign-in on ${{ environment: environment.label }} will stop. Thread history is kept.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Sign out`,
          style: "destructive",
          onPress: () => {
            void run(() => logout(target));
          },
        },
      ],
    );
  }
  function onMenuAction(id: string) {
    if (id === "signOut") signOut();
    // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    else if (signInDisabled) return;
    else if (id.startsWith("remove:")) {
      if (active || !canRemoveMethod) return;
      const methodId = id.slice("remove:".length);
      if (!removableMethods.some((method) => method.id === methodId)) return;
      void run(() => removeMethod({ environmentId, input: { instanceId, methodId } }));
    } else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn();
  }
  const accountActions: MenuAction[] = [
    ...removeActions,
    ...(canSignIn
      ? [
          {
            id: "change",
            title: gt`Change account`,
            image: "person.crop.circle",
            attributes: { disabled: signInDisabled },
            ...(methodActions.length > 1
              ? {
                  subactions: methodActions.map((action) => ({
                    ...action,
                    attributes: { disabled: signInDisabled },
                  })),
                }
              : {}),
          },
        ]
      : []),
    ...(canSignOut
      ? [
          {
            id: "signOut",
            title: gt`Sign out`,
            image: "rectangle.portrait.and.arrow.right",
            attributes: { destructive: true, disabled: disabled || state === null },
          },
        ]
      : []),
  ];
  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : needsExternalSetup && provider.setup?.documentationUrl ? (
    <ControlPill
      variant="pill"
      label={gt`Docs`}
      onPress={() => {
        void tryOpenExternalUrl(provider.setup!.documentationUrl!).then((opened) => {
          if (!opened) setError(gt`Could not open the provider docs.`);
        });
      }}
    />
  ) : active && state?.flowId ? (
    <ControlPill
      variant="pill"
      label={gt`Cancel`}
      accessibilityLabel={gt`Cancel ${{ provider: name }} sign-in`}
      disabled={disabled}
      onPress={() => {
        void run(() => cancel({ environmentId, input: { instanceId, flowId: state.flowId! } }));
      }}
    />
  ) : signedIn && !active && accountActions.length > 0 ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt`${{ provider: name }} account options`}
      title={name}
      actions={accountActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill icon="ellipsis" accessibilityLabel={gt`${{ provider: name }} account options`} />
    </Menu>
  ) : canSignIn && !signedIn && methodActions.length > 1 && !signInDisabled ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt`Sign in to ${{ provider: name }}`}
      title={gt`Sign in with`}
      actions={[...methodActions, ...removeActions]}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill
        variant="primary"
        label={gt`Sign in`}
        accessibilityLabel={gt`Sign in to ${{ provider: name }}`}
      />
    </Menu>
  ) : canSignIn && !signedIn ? (
    <ControlPill
      variant="primary"
      label={usesCredentials ? gt`Connect` : gt`Sign in`}
      accessibilityLabel={
        usesCredentials
          ? gt`Connect to ${{ provider: name }}`
          : gt`Sign in to ${{ provider: name }}`
      }
      disabled={signInDisabled}
      onPress={() => startSignIn()}
    />
  ) : null;
  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View
        className={
          stacked
            ? "min-h-16 items-start gap-3 px-4 py-3"
            : "min-h-16 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <View className="min-w-0 shrink grow flex-row items-center gap-3">
          <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />
          <ProviderAccountSummary
            key={email}
            name={name}
            status={
              name === providerName || provider.driver === "acpRegistry"
                ? status
                : [providerName, status].filter(Boolean).join(" · ")
            }
            email={email}
          />
        </View>
        {trailing}
      </View>
      {interaction?.type === "deviceCode" ||
      interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      showCallback ||
      error ||
      auth.error ? (
        <View className="gap-2 px-4 pb-3">
          {interaction?.type === "deviceCode" ? (
            <Text selectable className="text-foreground">
              <T>
                Enter code <Var>{interaction.userCode}</Var> on the sign-in page.
              </T>
            </Text>
          ) : null}
          {interaction?.type === "terminal" ? (
            <>
              <ScrollView className="max-h-64" nestedScrollEnabled>
                <Text selectable className="font-mono text-sm text-foreground">
                  {interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")}
                </Text>
              </ScrollView>
              {field("input", gt`Terminal response`, true)}
              <SettingsActionRow
                icon="arrow.up"
                label={gt`Send response`}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "terminal", data: `${values.input ?? ""}\r` }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {interaction?.type === "credentials" ? (
            <>
              {interaction.fields.map((entry) => (
                <View key={entry.name}>{field(entry.name, entry.label, entry.secret)}</View>
              ))}
              <SettingsActionRow
                icon="person.crop.circle"
                label={gt`Connect`}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "credentials", values }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {showCallback ? (
            <>
              {callbackIsCode
                ? field("callback", gt`Paste the code`, true)
                : field("callback", gt`Final localhost URL`, false)}
              <SettingsActionRow
                icon="arrow.right"
                label={gt`Continue`}
                disabled={disabled || !values.callback?.trim()}
                onPress={() => {
                  if (!state?.flowId) return;
                  void run(() =>
                    complete({
                      environmentId,
                      input: { instanceId, flowId: state.flowId!, callbackUrl: values.callback! },
                    }),
                  ).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {error || auth.error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error ?? auth.error}
            </Text>
          ) : null}
        </View>
      ) : null}
      {url ? (
        <SettingsActionRow
          icon="globe"
          label={gt`Open sign-in page`}
          disabled={disabled}
          onPress={() => {
            void (async () => {
              if (
                interaction?.type === "browser" &&
                interaction.requiresConsent &&
                !(await send({ type: "browser", action: "accept" }))
              )
                return;
              if (!(await tryOpenExternalUrl(url, "provider-auth")))
                setError(gt`Could not open the sign-in page.`);
            })().catch(() => setError(gt`Could not open the sign-in page.`));
          }}
        />
      ) : null}
    </View>
  );
}

function ProviderAccountSummary({
  name,
  status,
  email,
}: {
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <>
      <Text textRole="body" className="text-foreground" numberOfLines={1}>
        {name}
      </Text>
      <Text accessibilityLiveRegion="polite" textRole="footnote" className="text-foreground-muted">
        {email ? `${status} · ${revealed ? email : "••••••@••••••"}` : status}
      </Text>
    </>
  );
  if (!email) {
    return (
      <View
        accessible
        accessibilityLabel={[name, status].filter(Boolean).join(", ")}
        className="min-w-0 shrink grow gap-0.5"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, status, revealed ? email : null].filter(Boolean).join(", ")}
      accessibilityHint={revealed ? gt`Hides the account email` : gt`Reveals the account email`}
      onPress={() => setRevealed((value) => !value)}
      className="min-w-0 shrink grow gap-0.5"
    >
      {content}
    </Pressable>
  );
}
