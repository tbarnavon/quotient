import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  networkChange,
  networkProjectFolder,
  networkSourceName,
  parseNetworkDomain,
  projectsWithNetworkAccess,
  withNetworkDomain,
  withNetworkSource,
  withoutNetworkDomain,
  type NetworkDomainProblem,
} from "@t3tools/client-runtime/quotient-network";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProviderInstanceId, QuotientNetworkChange } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import type { SettingsTarget } from "./settings-environment-filter";

function Problem(props: { readonly message: string | null }) {
  return props.message ? (
    <Text accessibilityRole="alert" className="pt-1 text-sm text-danger-foreground">
      {props.message}
    </Text>
  ) : null;
}

/** What sandboxed commands may download from, stored by the Quotient core; changes save at once. */
export function QuotientNetwork(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  /** Tells the sections of several environments apart. */
  readonly titleSuffix?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = props.environment;
  const { data, error, isPending } = useEnvironmentQuery(
    serverEnvironment.quotientNetwork({ environmentId, input: { instanceId: props.instanceId } }),
  );
  const command = serverEnvironment.updateQuotientNetwork;
  const canWrite = useAtomValue(command.permissionAtom(environmentId));
  const run = useAtomCommand(command, { reportFailure: false });
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  /** The last failure, shown on the row whose key it carries. */
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);

  const sectionTitle = (title: string) =>
    props.titleSuffix ? `${title} · ${props.titleSuffix}` : title;
  const title = sectionTitle(gt`Network access`);
  const footer = gt`Commands run without internet access. What you allow here is download-only: no uploads or sign-ins.`;

  if (data === null) {
    return (
      <SettingsSection title={title} footer={footer}>
        <Text className="p-4 text-sm text-foreground-muted">
          {error
            ? gt`Network access is unavailable. ${{ error }}`
            : isPending
              ? gt`Loading network access…`
              : ""}
        </Text>
      </SettingsSection>
    );
  }

  // Each save replaces a whole list, so the next one must start from the reloaded view.
  const disabled = !canWrite || saving || isPending || error !== null;
  const save = async (key: string, change: QuotientNetworkChange) => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setFailure(null);
    const result = await run({
      environmentId,
      input: { instanceId: props.instanceId, change },
    });
    savingRef.current = false;
    setSaving(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      setFailure({
        key,
        message:
          errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not save the network access.`,
      });
    }
    return false;
  };
  const problemFor = (key: string) => (failure?.key === key ? failure.message : null);

  const domainProblems: Record<NetworkDomainProblem, string> = {
    empty: gt`Enter a domain.`,
    insecure: gt`Only HTTPS downloads are allowed. Enter the domain alone.`,
    credentials: gt`Remove the user name: downloads cannot sign in.`,
    path: gt`Enter the domain alone, without a path.`,
    port: gt`Enter the domain alone, without a port.`,
    wildcard: gt`A wildcard must be a leading *. before a full domain, as in *.example.com.`,
    address: gt`Enter a domain name, not an IP address.`,
    "single-label": gt`Enter a full domain, such as example.com.`,
    invalid: gt`Use letters, digits, hyphens and dots, as in example.com.`,
  };
  const add = async () => {
    if (disabled) return;
    const parsed = parseNetworkDomain(text);
    if ("problem" in parsed) {
      setFailure({ key: "add", message: domainProblems[parsed.problem] });
      return;
    }
    if (data.global.domains.includes(parsed.domain)) {
      setFailure({ key: "add", message: gt`This domain is already allowed.` });
      return;
    }
    const saved = await save(
      "add",
      networkChange(null, withNetworkDomain(data.global, parsed.domain)),
    );
    if (saved) setText("");
  };
  const removable = (name: string, key: string, change: QuotientNetworkChange) => (
    <View key={key} className="border-t border-border-subtle px-4 py-3">
      <View className="flex-row items-center gap-3">
        <Text selectable className="flex-1 text-base text-foreground">
          {name}
        </Text>
        {canWrite ? (
          <Button
            tone="secondary"
            size="compact"
            label={gt`Remove`}
            accessibilityLabel={gt`Remove ${{ name }}`}
            disabled={disabled}
            onPress={() => void save(key, change)}
          />
        ) : null}
      </View>
      <Problem message={problemFor(key)} />
    </View>
  );
  const projects = projectsWithNetworkAccess(data);

  return (
    <>
      <SettingsSection title={title} footer={footer}>
        {data.available ? null : (
          <Text className="px-4 pt-3 text-sm text-foreground">
            {gt`The download gateway is not running. Saved choices apply once it is.`}
          </Text>
        )}
        {error !== null ? (
          <View className="px-4 pt-3">
            <Problem message={error} />
          </View>
        ) : null}
        <Text className="px-4 pt-3 pb-1 text-sm font-t3-medium text-foreground-muted">
          {gt`All projects`}
        </Text>
        {data.sources.map((source) => (
          <View key={source.id} className="border-t border-border-subtle px-4 py-3">
            <View className="flex-row items-center gap-3">
              <View className="flex-1 gap-0.5">
                <Text className="text-base text-foreground">{source.name}</Text>
                <Text className="text-sm text-foreground-muted">{source.domains.join(", ")}</Text>
              </View>
              <ThemedSwitch
                accessibilityLabel={source.name}
                disabled={disabled}
                value={data.global.sources.includes(source.id)}
                onValueChange={(on) =>
                  void save(
                    `source:${source.id}`,
                    networkChange(null, withNetworkSource(data.global, source.id, on)),
                  )
                }
              />
            </View>
            <Problem message={problemFor(`source:${source.id}`)} />
          </View>
        ))}
        {data.global.domains.map((domain) =>
          removable(
            domain,
            `domain:${domain}`,
            networkChange(null, withoutNetworkDomain(data.global, domain)),
          ),
        )}
        {canWrite ? (
          <View className="border-t border-border-subtle px-4 py-3">
            <View className="flex-row items-center gap-3">
              <TextInput
                accessibilityLabel={gt`Domain`}
                className="flex-1 rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
                placeholder="example.com"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                returnKeyType="done"
                editable={!disabled}
                value={text}
                onChangeText={(next) => {
                  setText(next);
                  if (failure?.key === "add") setFailure(null);
                }}
                onSubmitEditing={() => void add()}
              />
              <Button
                size="compact"
                label={gt`Add`}
                disabled={disabled || text.trim() === ""}
                onPress={() => void add()}
              />
            </View>
            <Problem message={problemFor("add")} />
          </View>
        ) : null}
      </SettingsSection>
      {projects.length > 0 ? (
        <SettingsSection
          title={sectionTitle(gt`Allowed for one project`)}
          footer={gt`Access that agents asked for and you approved.`}
        >
          {projects.map((entry) => {
            const scratch = entry.project === "scratch";
            return (
              <View key={entry.project}>
                <View className="px-4 pt-3 pb-1">
                  <Text className="text-base font-t3-medium text-foreground">
                    {scratch ? gt`Chats without a project` : networkProjectFolder(entry.project)}
                  </Text>
                  {scratch ? null : (
                    <Text selectable className="text-sm text-foreground-muted">
                      {entry.project}
                    </Text>
                  )}
                </View>
                {entry.sources.map((id) =>
                  removable(
                    networkSourceName(data, id),
                    `${entry.project}\nsource:${id}`,
                    networkChange(entry.project, withNetworkSource(entry, id, false)),
                  ),
                )}
                {entry.domains.map((domain) =>
                  removable(
                    domain,
                    `${entry.project}\ndomain:${domain}`,
                    networkChange(entry.project, withoutNetworkDomain(entry, domain)),
                  ),
                )}
              </View>
            );
          })}
        </SettingsSection>
      ) : null}
    </>
  );
}
