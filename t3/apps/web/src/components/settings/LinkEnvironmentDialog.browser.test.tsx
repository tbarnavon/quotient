import type { IntroduceEnd, IntroduceOutcome } from "@t3tools/client-runtime/introduce";
import { type AuthMcpClientAccess, EnvironmentId } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => {
  /** Links by "from>to". */
  const levels = new Map<string, string>();
  return {
    levels,
    introduce: vi.fn(
      async (ends: ReadonlyArray<IntroduceEnd>): Promise<IntroduceOutcome> => {
        const [first, second] = ends.map((end) => end.environmentId);
        for (const key of [`${first}>${second}`, `${second}>${first}`]) {
          if (!levels.has(key)) levels.set(key, "approval-required");
        }
        return { kind: "linked" };
      },
    ),
    set: vi.fn(
      async (
        _from: { readonly environmentId: string },
        _to: { readonly environmentId: string },
        _access: string,
      ): Promise<string | null> => null,
    ),
  };
});

vi.mock(import("~/state/linkAccess"), () => ({
  useLinkAccessIO: () => ({
    read: async (from, to) => ({
      known: true,
      access: (mocks.levels.get(`${from}>${to}`) ?? null) as AuthMcpClientAccess | null,
    }),
    set: mocks.set,
  }),
}));

vi.mock(import("~/state/introduce"), () => ({
  useIntroduce: () => ({
    end: (environmentId: EnvironmentId, label = "") => ({
      environmentId,
      label: label || environmentId,
      connected: environmentId !== "gone",
      writable: true,
      offersLinks: true,
    }),
    introduce: mocks.introduce,
  }),
}));
vi.mock(import("~/state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkableMachines: (() => []) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === null ? null : { environmentId, label: environmentId }) as never,
}));

import { LinkEnvironmentDialog } from "./LinkedEnvironmentsSettings";

const sourceId = EnvironmentId.make("mac");

function renderDialog(target: string, onOpenChange: (open: boolean) => void = () => {}) {
  return render(
    <AppAtomRegistryProvider>
      <LinkEnvironmentDialog
        environmentId={sourceId}
        open
        onOpenChange={onOpenChange}
        target={EnvironmentId.make(target)}
        targetLabel={target}
      />
    </AppAtomRegistryProvider>,
  );
}

const linkButton = () => page.getByRole("button", { name: "Link", exact: true });
const accessPicker = () =>
  page.getByRole("combobox", { name: "What agents on each computer may do on the other" });
const setDirections = () =>
  mocks.set.mock.calls.map(
    ([from, to, access]) => `${from.environmentId}>${to.environmentId} ${access}`,
  );
const reset = () => {
  mocks.levels.clear();
  mocks.introduce.mockClear();
  mocks.set.mockClear();
};
const pickFullAccess = async () => {
  await userEvent.click(accessPicker());
  await userEvent.click(page.getByRole("option", { name: /Full access/ }));
};

describe("LinkEnvironmentDialog", () => {
  it("links two computers with one press and nothing to type", async () => {
    reset();
    const onOpenChange = vi.fn();
    await using _screen = await renderDialog("vm", onOpenChange);

    await expect.element(page.getByRole("textbox")).not.toBeInTheDocument();
    await userEvent.click(linkButton());

    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(mocks.introduce.mock.calls[0]![0].map((end) => end.environmentId)).toEqual([
      "mac",
      "vm",
    ]);
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it("preselects supervised access and applies another choice both ways", async () => {
    reset();
    const onOpenChange = vi.fn();
    await using _screen = await renderDialog("vm", onOpenChange);

    await expect.element(accessPicker()).toHaveTextContent("Supervised");
    await pickFullAccess();
    await userEvent.click(linkButton());

    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(setDirections()).toEqual(["mac>vm full-access", "vm>mac full-access"]);
  });

  it("keeps the level of a link back that is there already", async () => {
    reset();
    mocks.levels.set("vm>mac", "read-only");
    const onOpenChange = vi.fn();
    await using _screen = await renderDialog("vm", onOpenChange);

    await pickFullAccess();
    await userEvent.click(linkButton());

    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(setDirections()).toEqual(["mac>vm full-access"]);
  });

  it("stays open and says which level was not set", async () => {
    reset();
    mocks.set.mockResolvedValueOnce(null).mockResolvedValueOnce("Unreachable");
    const onOpenChange = vi.fn();
    await using _screen = await renderDialog("vm", onOpenChange);

    await pickFullAccess();
    await userEvent.click(linkButton());

    await expect
      .element(
        page.getByText("agents on vm still have this access on mac: Supervised. Unreachable", {
          exact: false,
        }),
      )
      .toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("stays open and says why the two did not link", async () => {
    reset();
    mocks.introduce.mockResolvedValueOnce({ kind: "no-relay", labels: ["mac", "vm"] });
    const onOpenChange = vi.fn();
    await using _screen = await renderDialog("vm", onOpenChange);

    await userEvent.click(linkButton());

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "Set a relay address first: on mac or vm, open Settings → Sharing & access → Devices.",
      );
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("names the computer this app is not connected to", async () => {
    reset();
    await using _screen = await renderDialog("gone");

    await expect
      .element(page.getByText("This app is not connected to gone.", { exact: false }))
      .toBeInTheDocument();
    await expect.element(linkButton()).toBeDisabled();
    expect(mocks.introduce).not.toHaveBeenCalled();
  });
});
