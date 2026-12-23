import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ServerProvider } from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";

/** Stands for "no backup" in the select, which cannot hold null. */
const NONE = "none:";

export function OrchestratorModelSetting({
  environmentId,
  provider,
  readOnly,
  backup = false,
}: {
  readonly backup?: boolean;
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const label = backup ? gt`Backup orchestrator` : gt`Orchestrator model`;
  const command = serverEnvironment.setOrchestratorModel;
  const canWrite = useAtomValue(command.permissionAtom(environmentId));
  const save = useAtomCommand(command);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // The two orchestrators must differ, so each list leaves out the other one's model.
  const other = backup ? provider.orchestratorModel : provider.backupOrchestratorModel;
  const models = (
    provider.textGenerationModels ??
    provider.models.filter((model) => model.supportsTextGeneration === true)
  ).filter((model) => model.slug !== other);
  const value = backup ? (provider.backupOrchestratorModel ?? NONE) : provider.orchestratorModel;
  const active = models.find((model) => model.slug === value);
  async function select(model: string | null) {
    if (!model || model === value || pending) return;
    setPending(true);
    setFailed(false);
    try {
      const result = await save({
        environmentId,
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
  return (
    <SettingsRow
      id={backup ? "quotient-backup-orchestrator" : "quotient-orchestrator-model"}
      title={label}
      description={
        backup
          ? gt`Takes over when the Orchestrator model cannot run. Applies from your next message.`
          : gt`The model that plans work and delegates it. Applies from your next message.`
      }
      control={
        <Select
          value={value}
          disabled={readOnly || !canWrite || pending || models.length === 0}
          onValueChange={(model) => void select(model)}
        >
          <SelectTrigger aria-label={label} aria-busy={pending}>
            <SelectValue>{value === NONE ? gt`None` : (active?.name ?? value)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {backup ? <SelectItem value={NONE}>{gt`None`}</SelectItem> : null}
            {models.map((model) => (
              <SelectItem key={model.slug} value={model.slug}>
                {model.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
      status={
        failed ? (
          <span role="alert">{gt`Could not save the Orchestrator model.`}</span>
        ) : backup && provider.backupOrchestratorSharesAccount ? (
          <span>{gt`Both models use the same provider account, so they can fail together.`}</span>
        ) : undefined
      }
    />
  );
}
