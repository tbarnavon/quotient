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
import type { EnvironmentId, ProviderInstanceId, QuotientNetworkChange } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState, type ReactNode } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function GroupHeading({ children }: { readonly children: ReactNode }) {
  return (
    <h3 className="px-3 pt-4 pb-1 font-medium text-muted-foreground text-xs sm:px-4">{children}</h3>
  );
}

function Problem({ children }: { readonly children: string }) {
  return (
    <span role="alert" className="text-destructive-foreground">
      {children}
    </span>
  );
}

/** What sandboxed commands may download from, stored by the Quotient core; changes save at once. */
export function QuotientNetworkSection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { data, error, isPending } = useEnvironmentQuery(
    serverEnvironment.quotientNetwork({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const command = serverEnvironment.updateQuotientNetwork;
  const canWrite = useAtomValue(command.permissionAtom(props.environmentId)) && !props.readOnly;
  const run = useAtomCommand(command, { reportFailure: false });
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  /** The last failure, shown on the row whose key it carries. */
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);

  const title = gt`Network access`;
  const description = gt`Commands run without internet access. What you allow here is download-only: no uploads or sign-ins.`;

  if (data === null) {
    return (
      <SettingsSection id="quotient-network" title={title} description={description}>
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
          {error
            ? gt`Network access is unavailable. ${{ error }}`
            : isPending
              ? gt`Loading network access…`
              : null}
        </p>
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
      environmentId: props.environmentId,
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
  const problemFor = (key: string) =>
    failure?.key === key ? <Problem>{failure.message}</Problem> : undefined;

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
  const removeButton = (name: string, key: string, change: QuotientNetworkChange) =>
    canWrite ? (
      <Button
        size="sm"
        variant="ghost"
        aria-label={gt`Remove ${{ name }}`}
        disabled={disabled}
        onClick={() => void save(key, change)}
      >
        <T>Remove</T>
      </Button>
    ) : null;
  const projects = projectsWithNetworkAccess(data);

  return (
    <SettingsSection id="quotient-network" title={title} description={description}>
      {data.available ? null : (
        <p role="status" className="px-3 pt-3 text-warning text-xs sm:px-4">
          <T>The download gateway is not running. Saved choices apply once it is.</T>
        </p>
      )}
      {error !== null ? (
        <p className="px-3 pt-3 text-xs sm:px-4">
          <Problem>{error}</Problem>
        </p>
      ) : null}
      <GroupHeading>
        <T>All projects</T>
      </GroupHeading>
      {data.sources.map((source) => (
        <SettingsRow
          key={source.id}
          title={source.name}
          description={source.domains.join(", ")}
          status={problemFor(`source:${source.id}`)}
          control={
            <Switch
              checked={data.global.sources.includes(source.id)}
              disabled={disabled}
              aria-label={source.name}
              onCheckedChange={(on) =>
                void save(
                  `source:${source.id}`,
                  networkChange(null, withNetworkSource(data.global, source.id, Boolean(on))),
                )
              }
            />
          }
        />
      ))}
      {data.global.domains.map((domain) => (
        <SettingsRow
          key={`domain:${domain}`}
          title={domain}
          status={problemFor(`domain:${domain}`)}
          control={removeButton(
            domain,
            `domain:${domain}`,
            networkChange(null, withoutNetworkDomain(data.global, domain)),
          )}
        />
      ))}
      {canWrite ? (
        <SettingsRow
          title={gt`Add a domain`}
          description={gt`For example example.com, or *.example.com for its subdomains.`}
          status={problemFor("add")}
          control={
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!disabled) void add();
              }}
            >
              <Input
                size="sm"
                className="w-56"
                aria-label={gt`Domain`}
                aria-invalid={failure?.key === "add" || undefined}
                placeholder="example.com"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={disabled}
                value={text}
                onChange={(event) => {
                  setText(event.currentTarget.value);
                  if (failure?.key === "add") setFailure(null);
                }}
              />
              <Button size="sm" type="submit" disabled={disabled || text.trim() === ""}>
                <T>Add</T>
              </Button>
            </form>
          }
        />
      ) : null}
      {projects.length > 0 ? (
        <>
          <GroupHeading>
            <T>Allowed for one project</T>
          </GroupHeading>
          <p className="px-3 pb-1 text-muted-foreground text-xs sm:px-4">
            <T>Access that agents asked for and you approved.</T>
          </p>
          {projects.map((entry) => {
            const scratch = entry.project === "scratch";
            const project = scratch
              ? gt`Chats without a project`
              : networkProjectFolder(entry.project);
            const items = [
              ...entry.sources.map((id) => ({
                key: `${entry.project}\nsource:${id}`,
                name: networkSourceName(data, id),
                next: withNetworkSource(entry, id, false),
              })),
              ...entry.domains.map((domain) => ({
                key: `${entry.project}\ndomain:${domain}`,
                name: domain,
                next: withoutNetworkDomain(entry, domain),
              })),
            ];
            return (
              <div key={entry.project}>
                <h4
                  className="px-3 pt-2 font-medium text-foreground text-sm sm:px-4"
                  title={scratch ? undefined : entry.project}
                >
                  {project}
                </h4>
                {scratch ? null : (
                  <p className="break-all px-3 text-muted-foreground text-xs sm:px-4">
                    {entry.project}
                  </p>
                )}
                {items.map((item) => (
                  <SettingsRow
                    key={item.key}
                    title={item.name}
                    status={problemFor(item.key)}
                    control={removeButton(
                      item.name,
                      item.key,
                      networkChange(entry.project, item.next),
                    )}
                  />
                ))}
              </div>
            );
          })}
        </>
      ) : null}
    </SettingsSection>
  );
}
