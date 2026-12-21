import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";

type Target = { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId };

/** The first connected environment running an enabled Quotient provider. */
const cheatSheetTargetAtom = Atom.make((get): Target | null => {
  for (const environmentId of get(environmentPresentations.presentationsAtom).keys()) {
    const provider = (get(serverEnvironment.providersValueAtom(environmentId)) ?? []).find(
      (candidate) => candidate.driver === "quotient" && candidate.enabled,
    );
    if (provider) return { environmentId, instanceId: provider.instanceId };
  }
  return null;
});

export function useModelCheatSheetTarget() {
  return useAtomValue(cheatSheetTargetAtom);
}
