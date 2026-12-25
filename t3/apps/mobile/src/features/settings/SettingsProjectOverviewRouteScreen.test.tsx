import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, Nothing, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  Nothing: () => null,
  mocks: { filter: {} as Record<string, unknown>, selectProject: vi.fn() },
}));

vi.mock("react-native", () => ({ Platform: { OS: "android" }, Pressable: Children, View: Children }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ isFocused: () => true }) }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children, AppTextInput: Nothing }));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: { label: string; description?: string; onPress: () => void }) => (
    <button onClick={props.onPress}>
      {props.label}|{props.description}
    </button>
  ),
}));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: Nothing }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../state/projects", () => ({ projectEnvironment: {} }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/shell", () => ({ environmentShell: {} }));
vi.mock("../../state/threads", () => ({ environmentThreadShells: {} }));
vi.mock("../../state/use-composer-drafts", () => ({}));
vi.mock("../../state/session", () => ({}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/olderSettledShelf", () => ({}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./components/SettingsSwitchRow", () => ({ SettingsSwitchRow: Nothing }));
vi.mock("./ProjectRepositoriesSection", () => ({ ProjectRepositoriesSection: Nothing }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({}),
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => mocks.filter,
}));
vi.mock("./settings-navigation", () => ({ leaveSettingsPage: vi.fn() }));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../layout/workspace/workspace-tab-navigation", () => ({ DEFAULT_SETTINGS_PAGE: "" }));

import { SettingsProjectOverviewRouteScreen } from "./SettingsProjectOverviewRouteScreen";

const server = { environmentId: EnvironmentId.make("server"), label: "Server" };
const group = {
  key: "quotient",
  label: "quotient",
  archived: false,
  members: [
    { project: { environmentId: server.environmentId, workspaceRoot: "/projects/quotient" } },
    { project: { environmentId: EnvironmentId.make("other"), workspaceRoot: "/elsewhere" } },
  ],
};

describe("SettingsProjectOverviewRouteScreen", () => {
  let host: HTMLDivElement;
  let root: Root;

  const show = async (filter: Record<string, unknown>) => {
    mocks.filter = {
      availableTargets: [server],
      selectedTargets: [server],
      projectGroups: [],
      selectableProjectGroups: [],
      selectedProjectKey: null,
      selectProject: mocks.selectProject,
      getSelectedProjectKey: () => null,
      ...filter,
    };
    await act(async () => root.render(<SettingsProjectOverviewRouteScreen />));
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.selectProject.mockReset();
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("lists the projects of the selected environments and opens one", async () => {
    await show({ projectGroups: [group], selectableProjectGroups: [group] });
    const row = host.querySelector("button")!;
    expect(row.textContent).toBe("quotient|Server · /projects/quotient");
    await act(async () => row.click());
    expect(mocks.selectProject).toHaveBeenCalledWith("quotient");
  });

  it("says why the list is empty", async () => {
    await show({});
    expect(host.textContent).toContain("There are no projects");
    await show({ availableTargets: [], selectedTargets: [] });
    expect(host.textContent).toContain("No environment is connected");
  });

  it("goes back to the list from a project", async () => {
    await show({ selectedProjectKey: "gone" });
    const back = [...host.querySelectorAll("button")].find((b) => b.textContent === "All projects");
    await act(async () => back!.click());
    expect(mocks.selectProject).toHaveBeenCalledWith(null);
  });
});
