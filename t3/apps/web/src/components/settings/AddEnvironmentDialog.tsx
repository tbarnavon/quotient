import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  ChevronDownIcon,
  ChevronsLeftRightEllipsisIcon,
  PlusIcon,
  TerminalIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";

import { cn } from "../../lib/utils";
import { formatDesktopSshTarget } from "./EnvironmentRow";
import { Input } from "../ui/input";
import { CommandShortcut } from "../ui/command";
import {
  Autocomplete,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "../ui/autocomplete";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { AnimatedHeight } from "../AnimatedHeight";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { environmentCatalog } from "~/connection/catalog";
import {
  connectPairing as connectPairingAtom,
  connectSshEnvironment as connectSshEnvironmentAtom,
} from "~/connection/onboarding";
import { useEnvironmentQuery } from "~/state/query";
import { desktopSshHostsStateAtom, filterDiscoveredSshHosts } from "~/state/desktopSshHosts";
import { type EnvironmentPresentation, useRelayEnvironmentDiscovery } from "~/state/environments";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { useAtomCommand } from "../../state/use-atom-command";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
} from "../../keybindings";
import {
  parseManualDesktopSshTarget,
  parsePairingUrlFields,
  parseRemotePairingFields,
  formatDesktopSshConnectionError,
} from "./ConnectionsSettings.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ensureLocalApi } from "../../localApi";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useDeviceConnect, useDeviceConnectProblem } from "./useDeviceConnect";

/** The other ways to connect. Pasting a computer's link over the relay is not one: it comes first. */
type ConnectionMode = "remote" | "ssh";

const SSH_PROTOCOL_NAME = "SSH";
const EMPTY_DISCOVERED_SSH_HOSTS: ReadonlyArray<DesktopDiscoveredSshHost> = [];
// known_hosts can list one host on several ports. Its own bracketed form keeps an IPv6
// host's port separate from the address; no portless known_hosts entry has that form.
const sshHostSuggestionValue = (target: DesktopDiscoveredSshHost) =>
  target.port === null ? target.alias : `[${target.alias}]:${target.port}`;

export function AddEnvironmentDialog({
  open,
  prefill = null,
  routeTarget,
  error,
  savedEnvironments,
  onOpenChange,
  onErrorChange,
}: {
  readonly open: boolean;
  /** A machine the user chose elsewhere to pair with; they supply only the pairing code. */
  readonly prefill?: AddEnvironmentPrefill | null;
  readonly routeTarget: EnvironmentPresentation | null;
  readonly error: string | null;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onErrorChange: (error: string | null) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const desktopBridge = window.desktopBridge;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const connectSshEnvironment = useAtomCommand(connectSshEnvironmentAtom, {
    reportFailure: false,
  });
  const registerEnvironment = useAtomCommand(environmentCatalog.register, {
    reportFailure: false,
  });
  const relayDiscoveryState = useRelayEnvironmentDiscovery();
  const connectDevice = useDeviceConnect();
  const deviceConnectProblem = useDeviceConnectProblem();
  const hasPrimaryServer = useAtomValue(primaryEnvironmentIdAtom) !== null;
  // The desktop app pairs by itself while it has no server.
  const canPasteLink = hasPrimaryServer || desktopBridge?.deviceLink !== undefined;
  // Pasting a link adds a new computer: not offered for another route or a machine already known.
  const relayOffered = !routeTarget && !prefill;
  const savedDesktopSshEnvironmentKeys = (() => {
    const keys = new Set<string>();
    for (const environment of savedEnvironments) {
      const profile = environment.entry.profile;
      if (
        environment.entry.target._tag !== "SshConnectionTarget" ||
        Option.isNone(profile) ||
        profile.value._tag !== "SshConnectionProfile"
      ) {
        continue;
      }
      const target = profile.value.target;
      keys.add(target.alias);
      keys.add(formatDesktopSshTarget(target));
    }
    return keys;
  })();
  /** Null until the user picks one: the server here may only become known after this mounts. */
  const [chosenMode, setChosenMode] = useState<ConnectionMode | null>(null);
  const savedBackendMode = chosenMode ?? "remote";
  /** Null until the user folds or unfolds the other ways. */
  const [otherOpen, setOtherOpen] = useState<boolean | null>(null);
  // Where a link cannot be pasted, the other ways are what there is.
  const otherShown = !relayOffered || (otherOpen ?? !canPasteLink);
  // Both can be on screen at once, so the one error stays with what was tried.
  const [linkTried, setLinkTried] = useState(false);
  const linkError = relayOffered && (linkTried || !otherShown) ? error : null;
  const otherError = linkError === null ? error : null;
  /** Another computer's pairing text. A password: it lives only here while the dialog is open. */
  const [pastedLink, setPastedLink] = useState("");
  const [allowBack, setAllowBack] = useState(true);
  const [savedBackendHost, setSavedBackendHost] = useState(prefill?.host ?? "");
  const [savedBackendPairingCode, setSavedBackendPairingCode] = useState("");
  const [savedBackendSshHost, setSavedBackendSshHost] = useState("");
  const [savedBackendSshUsername, setSavedBackendSshUsername] = useState("");
  const [savedBackendSshPort, setSavedBackendSshPort] = useState("");
  const [sshHostSuggestionsOpen, setSshHostSuggestionsOpen] = useState(false);
  const highlightedSshHostRef = useRef<DesktopDiscoveredSshHost | undefined>(undefined);
  const [isAddingSavedBackend, setIsAddingSavedBackend] = useState(false);
  const savedBackendSessionRef = useRef(0);
  const isSshDiscoveryActive =
    desktopBridge !== undefined && open && otherShown && savedBackendMode === "ssh";
  const desktopSshHosts = useEnvironmentQuery(
    isSshDiscoveryActive ? desktopSshHostsStateAtom : null,
    useMessages(),
  );
  // The discovery atom is kept alive across dialog opens, so re-read SSH config
  // each time the SSH tab is shown; stale hosts stay visible while it refreshes.
  const refreshDesktopSshHosts = desktopSshHosts.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads desktop SSH config through the bridge each time the SSH tab is shown
  useEffect(() => {
    if (isSshDiscoveryActive) refreshDesktopSshHosts();
  }, [isSshDiscoveryActive, refreshDesktopSshHosts]);
  const discoveredSshHosts = desktopSshHosts.data ?? EMPTY_DISCOVERED_SSH_HOSTS;
  const unsavedDiscoveredSshHosts = discoveredSshHosts.filter((target) => {
    const address = formatDesktopSshTarget(target);
    return (
      !savedDesktopSshEnvironmentKeys.has(target.alias) &&
      (target.source === "ssh-config" || !savedDesktopSshEnvironmentKeys.has(address))
    );
  });
  const filteredDiscoveredSshHosts = filterDiscoveredSshHosts(
    unsavedDiscoveredSshHosts,
    savedBackendSshHost,
  );
  const isLoadingDiscoveredSshHosts = desktopSshHosts.isPending && desktopSshHosts.data === null;
  const discoveredSshHostsError = desktopSshHosts.error;
  const hasSshHostSuggestionContent =
    desktopBridge !== undefined &&
    (isLoadingDiscoveredSshHosts || unsavedDiscoveredSshHosts.length > 0);
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      savedBackendSessionRef.current += 1;
      setChosenMode(null);
      setOtherOpen(null);
      setLinkTried(false);
      setPastedLink("");
      setAllowBack(true);
      setSavedBackendHost(prefill?.host ?? "");
      setSavedBackendPairingCode("");
      setSavedBackendSshHost("");
      setSavedBackendSshUsername("");
      setSavedBackendSshPort("");
    }
    onOpenChange(nextOpen);
  };
  const connectSavedBackendSshTarget = async (target: DesktopSshEnvironmentTarget) => {
    const session = savedBackendSessionRef.current;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    const expected = routeTarget ?? prefill;
    const result = await connectSshEnvironment({
      target,
      label: "",
      ...(expected ? { expectedEnvironmentId: expected.environmentId } : {}),
    });
    if (result._tag === "Failure") {
      if (session === savedBackendSessionRef.current && !isAtomCommandInterrupted(result)) {
        onErrorChange(formatDesktopSshConnectionError(squashAtomCommandFailure(result), m));
      }
      setIsAddingSavedBackend(false);
      return;
    }

    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    handleOpenChange(false);
    toastManager.add({
      type: "success",
      title: routeTarget ? gt`Route added` : gt`Environment connected`,
      description: routeTarget
        ? gt`${{ environment: routeTarget.label }} can now be reached over SSH ${{ host: target.alias }}.`
        : gt`${{ host: target.alias }} is ready over an SSH-managed tunnel.`,
    });
    setIsAddingSavedBackend(false);
  };

  const handleAddSavedBackend = async () => {
    setLinkTried(false);
    if (savedBackendMode === "ssh") {
      let target: DesktopSshEnvironmentTarget;
      try {
        target = parseManualDesktopSshTarget(
          {
            host: savedBackendSshHost,
            username: savedBackendSshUsername,
            port: savedBackendSshPort,
          },
          m,
        );
      } catch (error) {
        onErrorChange(formatDesktopSshConnectionError(error, m));
        return;
      }

      await connectSavedBackendSshTarget(target);
      return;
    }

    setIsAddingSavedBackend(true);
    onErrorChange(null);
    const session = savedBackendSessionRef.current;
    let remotePairingInput: ReturnType<typeof parseRemotePairingFields>;
    try {
      remotePairingInput = parseRemotePairingFields(
        {
          host: savedBackendHost,
          pairingCode: savedBackendPairingCode,
        },
        m,
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Failed to add backend.`;
      onErrorChange(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not add backend`,
          description: message,
        }),
      );
      setIsAddingSavedBackend(false);
      return;
    }

    const expected = routeTarget ?? prefill;
    const result = await connectPairing({
      ...remotePairingInput,
      ...(expected ? { expectedEnvironmentId: expected.environmentId } : {}),
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        const message =
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Failed to add backend.`;
        onErrorChange(message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not add backend`,
            description: message,
          }),
        );
      }
      setIsAddingSavedBackend(false);
      return;
    }

    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    handleOpenChange(false);
    toastManager.add(
      routeTarget
        ? {
            type: "success",
            title: gt`Route added`,
            description: gt`${{ environment: routeTarget.label }} now has another way to connect.`,
          }
        : {
            type: "success",
            title: gt`Backend added`,
            description: gt`The environment is saved and will reconnect on app startup.`,
          },
    );
    setIsAddingSavedBackend(false);
  };

  const handlePasteLink = async () => {
    const session = savedBackendSessionRef.current;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    setLinkTried(true);
    let declined = false;
    const outcome = await connectDevice(
      { _tag: "Join", text: pastedLink, allow: allowBack },
      async ({ label }) => {
        const confirmed = await ensureLocalApi().dialogs.confirm(
          gt`${{ name: label }} is already in your environments. Also reach it through the encrypted relay?`,
        );
        declined = !confirmed;
        return confirmed;
      },
    );
    setIsAddingSavedBackend(false);
    if (session !== savedBackendSessionRef.current) return;
    if (outcome._tag === "Connected") {
      handleOpenChange(false);
      toastManager.add({
        type: "success",
        title: gt`${{ name: outcome.name }} added`,
        description: gt`It is saved here and reconnects when the app starts.`,
      });
      return;
    }
    if (declined) {
      handleOpenChange(false);
      return;
    }
    const problem = deviceConnectProblem(outcome);
    if (problem !== null) onErrorChange(problem);
  };

  const handleSavedBackendSshFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && savedBackendSshHost.trim().length > 0) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSelectSshHostSuggestion = async (target: DesktopDiscoveredSshHost) => {
    if (isAddingSavedBackend || !desktopBridge) return;

    const session = savedBackendSessionRef.current;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    setLinkTried(false);
    setSavedBackendSshHost(target.alias);
    let resolved: DesktopSshEnvironmentTarget;
    try {
      resolved = await desktopBridge.resolveSshHost(target.alias);
    } catch (error) {
      if (session === savedBackendSessionRef.current) {
        onErrorChange(formatDesktopSshConnectionError(error, m));
      }
      setIsAddingSavedBackend(false);
      return;
    }
    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    if (target.port !== null) resolved = { ...resolved, port: target.port };
    setSavedBackendSshUsername(resolved.username ?? "");
    setSavedBackendSshPort(resolved.port === null ? "" : String(resolved.port));
    await connectSavedBackendSshTarget(resolved);
  };

  const handleSavedBackendSshHostKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    const isSshHostPopupVisible = sshHostSuggestionsOpen && hasSshHostSuggestionContent;
    if (isSshHostPopupVisible) {
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: { modelPickerOpen: false },
      });
      const index = threadJumpIndexFromCommand(command ?? "");
      const target = index === null ? undefined : filteredDiscoveredSshHosts[index];
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        setSshHostSuggestionsOpen(false);
        void handleSelectSshHostSuggestion(target);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    const hasHighlightedSshHost =
      isSshHostPopupVisible && highlightedSshHostRef.current !== undefined;
    if (
      !event.defaultPrevented &&
      !hasHighlightedSshHost &&
      event.key === "Enter" &&
      savedBackendSshHost.trim().length > 0
    ) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSavedBackendHostChange = (value: string) => {
    const parsedPairingUrl = parsePairingUrlFields(value);
    if (parsedPairingUrl) {
      setSavedBackendHost(parsedPairingUrl.host);
      setSavedBackendPairingCode(parsedPairingUrl.pairingCode);
      return;
    }
    setSavedBackendHost(value);
  };
  const renderConnectionModeCard = (input: {
    readonly mode: ConnectionMode;
    readonly title: string;
    readonly description: string;
    readonly icon?: ReactNode;
  }) => {
    const selected = savedBackendMode === input.mode;
    return (
      <button
        type="button"
        aria-pressed={selected}
        className={cn(
          "group flex min-h-24 items-start gap-3 rounded-lg border p-4 text-left",
          selected
            ? "border-primary/50 bg-primary/5 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2 forced-colors:focus-visible:outline-4 forced-colors:focus-visible:-outline-offset-4"
            : "border-border/60 hover:bg-muted/40",
        )}
        disabled={isAddingSavedBackend}
        onClick={() => {
          if (!selected) onErrorChange(null);
          setChosenMode(input.mode);
        }}
      >
        {input.icon ? (
          <span
            className={cn(
              "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border",
              selected
                ? "border-primary/30 bg-primary/10 text-primary"
                : "border-border/70 bg-background text-muted-foreground group-hover:text-foreground",
            )}
          >
            {input.icon}
          </span>
        ) : null}
        <span className="min-w-0">
          <span className="block text-sm font-medium text-foreground">{input.title}</span>
          <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
            {input.description}
          </span>
        </span>
      </button>
    );
  };

  const renderRemoteFields = () => (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Host</T>
          </span>
          <Input
            value={savedBackendHost}
            onChange={(event) => handleSavedBackendHostChange(event.target.value)}
            placeholder="backend.example.com"
            disabled={isAddingSavedBackend}
            spellCheck={false}
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Pairing code</T>
          </span>
          <Input
            value={savedBackendPairingCode}
            onChange={(event) => setSavedBackendPairingCode(event.target.value)}
            placeholder={gt`PAIRCODE`}
            disabled={isAddingSavedBackend}
            spellCheck={false}
          />
        </label>
      </div>
      <div>
        <span className="mt-1 block text-2xs text-muted-foreground">
          <T>Paste a full pairing URL here to fill both fields automatically.</T>
        </span>
      </div>
    </div>
  );
  const relayRouteOffer =
    routeTarget !== null &&
    !routeTarget.relayManaged &&
    relayDiscoveryState.environments.has(routeTarget.environmentId)
      ? relayDiscoveryState.environments.get(routeTarget.environmentId)!.environment
      : null;
  const addRelayRoute = async () => {
    if (relayRouteOffer === null || routeTarget === null) return;
    setIsAddingSavedBackend(true);
    const result = await registerEnvironment(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({
          environmentId: relayRouteOffer.environmentId,
          label: routeTarget.label,
        }),
      }),
    );
    setIsAddingSavedBackend(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        onErrorChange(
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Could not add the route.`,
        );
      }
      return;
    }
    handleOpenChange(false);
    toastManager.add({
      type: "success",
      title: gt`Route added`,
      description: gt`${{ environment: routeTarget.label }} falls back to T3 Connect when its other routes are unreachable.`,
    });
  };
  const renderRemoteModeBody = () => (
    <div className="space-y-4">
      {relayRouteOffer !== null ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
          <p className="text-xs text-muted-foreground">
            <T>This machine is on your T3 Connect account. Use it as a fallback route.</T>
          </p>
          <Button
            size="xs"
            variant="outline"
            disabled={isAddingSavedBackend}
            onClick={() => void addRelayRoute()}
          >
            <T>Add T3 Connect</T>
          </Button>
        </div>
      ) : null}
      {renderRemoteFields()}
      {otherError ? <p className="text-xs text-destructive">{otherError}</p> : null}
      <Button
        variant="outline"
        className="w-full"
        disabled={isAddingSavedBackend}
        onClick={() => void handleAddSavedBackend()}
      >
        <PlusIcon className="size-3.5" />
        {isAddingSavedBackend ? gt`Adding…` : routeTarget ? gt`Add route` : gt`Add environment`}
      </Button>
    </div>
  );
  const renderLinkModeBody = () => (
    <div className="space-y-4">
      {canPasteLink ? null : (
        <Alert variant="info">
          <AlertDescription>
            <T>
              Pasting a link works in the Quotient desktop app, or in Quotient opened from a
              computer of your own. Here, use another way instead.
            </T>
          </AlertDescription>
        </Alert>
      )}
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          <T>Link from the other computer</T>
        </span>
        <Textarea
          rows={3}
          value={pastedLink}
          onChange={(event) => {
            setPastedLink(event.target.value);
            onErrorChange(null);
          }}
          placeholder="quotient-device:…"
          disabled={isAddingSavedBackend || !canPasteLink}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        <span className="mt-1 block text-2xs text-muted-foreground">
          <T>
            On the other computer, open Settings → Sharing & access → Devices, choose Add a device,
            and copy the link.
          </T>
        </span>
      </label>
      {/* Without a server here there is nothing the other computer could use. */}
      {hasPrimaryServer ? (
        <label className="flex items-start gap-3 rounded-md border border-border/60 p-3">
          <Switch
            checked={allowBack}
            onCheckedChange={setAllowBack}
            disabled={isAddingSavedBackend}
            className="mt-0.5"
          />
          <span className="min-w-0">
            <span className="block text-sm font-medium text-foreground">
              <T>Let that computer use this one too</T>
            </span>
            <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
              <T>
                It can open this computer's projects and chats and send it work. Only for your own
                devices.
              </T>
            </span>
          </span>
        </label>
      ) : null}
      {linkError ? (
        <p role="alert" className="text-xs text-destructive">
          {linkError}
        </p>
      ) : null}
      <Button
        variant="outline"
        className="w-full"
        disabled={isAddingSavedBackend || !canPasteLink}
        onClick={() => void handlePasteLink()}
      >
        <PlusIcon className="size-3.5" />
        {isAddingSavedBackend ? gt`Connecting…` : gt`Connect`}
      </Button>
    </div>
  );
  const renderSshFields = () => (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="block">
          <label
            htmlFor="saved-backend-ssh-host"
            className="mb-1.5 block text-xs font-medium text-foreground"
          >
            <T>SSH host or alias</T>
          </label>
          <Autocomplete
            items={filteredDiscoveredSshHosts}
            itemToStringValue={sshHostSuggestionValue}
            mode="none"
            openOnInputClick
            open={sshHostSuggestionsOpen}
            onOpenChange={setSshHostSuggestionsOpen}
            onItemHighlighted={(target) => {
              highlightedSshHostRef.current = target;
            }}
            value={savedBackendSshHost}
            onValueChange={(value, eventDetails) => {
              setSavedBackendSshHost(value);
              if (eventDetails.reason !== "item-press") return;

              const target = filteredDiscoveredSshHosts.find(
                (host) => sshHostSuggestionValue(host) === value,
              );
              if (target) void handleSelectSshHostSuggestion(target);
            }}
          >
            <AutocompleteInput
              id="saved-backend-ssh-host"
              onKeyDown={handleSavedBackendSshHostKeyDown}
              placeholder={gt`Search hosts or type devbox`}
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
            {hasSshHostSuggestionContent ? (
              <AutocompletePopup>
                {isLoadingDiscoveredSshHosts ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    <T>Loading hosts…</T>
                  </div>
                ) : filteredDiscoveredSshHosts.length > 0 ? (
                  <AutocompleteList scrollAreaClassName="max-h-72">
                    {filteredDiscoveredSshHosts.map((target, index) => {
                      const address = formatDesktopSshTarget(target);
                      const shortcutCommand = index < 9 ? threadJumpCommandForIndex(index) : null;
                      const shortcutLabel = shortcutCommand
                        ? shortcutLabelForCommand(keybindings, shortcutCommand, navigator.platform)
                        : null;
                      return (
                        <AutocompleteItem
                          key={`${target.alias}:${target.hostname}:${target.port ?? ""}`}
                          value={target}
                          className="h-8 min-h-8 whitespace-nowrap"
                        >
                          <span className="min-w-0 truncate text-sm font-medium">
                            {target.alias}
                          </span>
                          {address !== target.alias ? (
                            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                              {address}
                            </span>
                          ) : (
                            <span className="flex-1" />
                          )}
                          {shortcutLabel ? (
                            <CommandShortcut className="shrink-0">{shortcutLabel}</CommandShortcut>
                          ) : null}
                        </AutocompleteItem>
                      );
                    })}
                  </AutocompleteList>
                ) : (
                  <AutocompleteEmpty className="break-all">
                    <T>
                      No hosts match "<Var>{savedBackendSshHost.trim()}</Var>".
                    </T>
                  </AutocompleteEmpty>
                )}
              </AutocompletePopup>
            ) : null}
          </Autocomplete>
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Username</T>
            </span>
            <Input
              value={savedBackendSshUsername}
              onChange={(event) => setSavedBackendSshUsername(event.target.value)}
              onKeyDown={handleSavedBackendSshFieldKeyDown}
              placeholder="root"
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Port</T>
            </span>
            <Input
              value={savedBackendSshPort}
              onChange={(event) => setSavedBackendSshPort(event.target.value)}
              onKeyDown={handleSavedBackendSshFieldKeyDown}
              placeholder="22"
              inputMode="numeric"
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
          </label>
        </div>
        {otherError || discoveredSshHostsError ? (
          <Alert variant="error">
            <AlertDescription>{otherError ?? discoveredSshHostsError}</AlertDescription>
          </Alert>
        ) : null}
        <Button
          variant="outline"
          className="w-full"
          disabled={isAddingSavedBackend}
          onClick={() => void handleAddSavedBackend()}
        >
          <PlusIcon className="size-3.5" />
          {isAddingSavedBackend ? gt`Adding…` : routeTarget ? gt`Add route` : gt`Add environment`}
        </Button>
      </div>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <SharedTooltipTrigger
        render={
          <DialogTrigger
            render={
              <Button size="xs" variant="ghost-muted" aria-label={gt`Add environment`}>
                <PlusIcon className="size-3" />
                <span>
                  <T>Add environment</T>
                </span>
              </Button>
            }
          />
        }
        label={
          <>
            <T>Add environment</T>
          </>
        }
      />
      <DialogPopup className="max-h-[80dvh] sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {routeTarget
              ? gt`Add a route to ${{ environment: routeTarget.label }}`
              : prefill
                ? gt`Connect to ${{ environment: prefill.label }}`
                : gt`Add Environment`}
          </DialogTitle>
          <DialogDescription>
            {routeTarget
              ? gt`Pair this machine again over another address, such as its Tailscale name. It joins the existing routes instead of adding a second machine.`
              : prefill
                ? gt`Create a pairing code on ${{ environment: prefill.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`
                : gt`Add another computer so you can use it from here.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {relayOffered ? renderLinkModeBody() : null}
            <Collapsible open={otherShown} onOpenChange={setOtherOpen}>
              {relayOffered ? (
                <CollapsibleTrigger
                  render={<Button variant="ghost-muted" size="xs" />}
                  disabled={isAddingSavedBackend}
                >
                  <ChevronDownIcon
                    aria-hidden
                    className={cn("size-3", otherShown && "rotate-180")}
                  />
                  <T>Other ways</T>
                </CollapsibleTrigger>
              ) : null}
              <CollapsiblePanel>
                <div className={cn("space-y-4", relayOffered && "pt-3")}>
                  <div className={cn("grid gap-3", desktopBridge && "sm:grid-cols-2")}>
                    {renderConnectionModeCard({
                      mode: "remote",
                      title: gt`Address and code`,
                      description: gt`Enter a backend host and pairing code.`,
                      icon: <ChevronsLeftRightEllipsisIcon aria-hidden className="size-4" />,
                    })}
                    {desktopBridge
                      ? renderConnectionModeCard({
                          mode: "ssh",
                          title: SSH_PROTOCOL_NAME,
                          description: gt`Use local SSH config, agent, and tunnels for the backend.`,
                          icon: <TerminalIcon aria-hidden className="size-4" />,
                        })
                      : null}
                  </div>
                  <AnimatedHeight>
                    {savedBackendMode === "ssh" ? renderSshFields() : renderRemoteModeBody()}
                  </AnimatedHeight>
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
