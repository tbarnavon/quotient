import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ServerProvider } from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";

export function OrchestratorModelSetting({
  environmentId,
  provider,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const label = gt`Orchestrator model`;
  const command = serverEnvironment.setOrchestratorModel;
  const canWrite = useAtomValue(command.permissionAtom(environmentId));
  const save = useAtomCommand(command);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const models =
    provider.textGenerationModels ??
    provider.models.filter((model) => model.supportsTextGeneration === true);
  const active = models.find((model) => model.slug === provider.orchestratorModel);
  async function select(model: string | null) {
    if (!model || model === provider.orchestratorModel || pending) return;
    setPending(true);
    setFailed(false);
    try {
      const result = await save({
        environmentId,
        input: { instanceId: provider.instanceId, model },
      });
      setFailed(result._tag === "Failure" && !isAtomCommandInterrupted(result));
    } finally {
      setPending(false);
    }
  }
  return (
    <SettingsRow
      id="quotient-orchestrator-model"
      title={label}
      description={gt`The model that plans work and delegates it. Applies from your next message.`}
      control={
        <Select
          value={provider.orchestratorModel}
          disabled={readOnly || !canWrite || pending || models.length === 0}
          onValueChange={(model) => void select(model)}
        >
          <SelectTrigger aria-label={label} aria-busy={pending}>
            <SelectValue>{active?.name ?? provider.orchestratorModel}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {models.map((model) => (
              <SelectItem key={model.slug} value={model.slug}>
                {model.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
      status={
        failed ? <span role="alert">{gt`Could not save the Orchestrator model.`}</span> : undefined
      }
    />
  );
}
