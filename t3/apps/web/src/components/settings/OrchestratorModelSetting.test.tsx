import { EnvironmentId, type ServerProvider } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { OrchestratorModelSetting } from "./OrchestratorModelSetting";

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("gt-react", () => ({ useGT: () => (text: string) => text }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { setOrchestratorModel: { permissionAtom: () => null } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("./settingsLayout", () => ({
  SettingsRow: (props: Record<string, React.ReactNode>) => (
    <div>
      {props.title}
      {props.control}
      {props.status}
    </div>
  ),
}));
vi.mock("../ui/select", () => {
  const Part = (props: { children?: React.ReactNode }) => <div>{props.children}</div>;
  return {
    Select: Part,
    SelectItem: (props: { children?: React.ReactNode }) => <li>{props.children}</li>,
    SelectPopup: Part,
    SelectTrigger: Part,
    SelectValue: Part,
  };
});

const provider = (backupModel: string | null, shared = false) =>
  ({
    instanceId: "quotient",
    models: [],
    textGenerationModels: [
      { slug: "opus", name: "Opus" },
      { slug: "gpt", name: "GPT" },
    ],
    orchestratorModel: "opus",
    backupOrchestratorModel: backupModel,
    backupOrchestratorSharesAccount: shared,
  }) as unknown as ServerProvider;

const render = (value: ServerProvider, backup: boolean) =>
  renderToStaticMarkup(
    <OrchestratorModelSetting
      backup={backup}
      environmentId={EnvironmentId.make("local")}
      provider={value}
      readOnly={false}
    />,
  );

describe("OrchestratorModelSetting", () => {
  it("offers None and every model but the main one as the backup", () => {
    const html = render(provider(null), true);
    expect(html).toContain("Backup orchestrator");
    expect(html).toContain("<li>None</li><li>GPT</li>");
    expect(html).not.toContain("Opus");
    expect(html).not.toContain("fail together");
  });

  it("leaves the backup out of the main model's list", () => {
    const html = render(provider("gpt"), false);
    expect(html).toContain("<li>Opus</li>");
    expect(html).not.toContain("GPT");
  });

  it("notes a shared provider account beside the backup only", () => {
    expect(render(provider("gpt", true), true)).toContain("can fail together");
    expect(render(provider("gpt", true), false)).not.toContain("can fail together");
  });
});
