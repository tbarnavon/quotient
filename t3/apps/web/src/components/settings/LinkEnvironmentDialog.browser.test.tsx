import type { IntroduceEnd, IntroduceOutcome } from "@t3tools/client-runtime/introduce";
import { EnvironmentId } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  introduce: vi.fn(
    async (_ends: ReadonlyArray<IntroduceEnd>): Promise<IntroduceOutcome> => ({ kind: "linked" }),
  ),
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

describe("LinkEnvironmentDialog", () => {
  it("links two computers with one press and nothing to type", async () => {
    mocks.introduce.mockClear();
    const onOpenChange = vi.fn();
    await using _screen = await renderDialog("vm", onOpenChange);

    await expect.element(page.getByRole("textbox")).not.toBeInTheDocument();
    await userEvent.click(linkButton());

    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(mocks.introduce.mock.calls[0]![0].map((end) => end.environmentId)).toEqual([
      "mac",
      "vm",
    ]);
  });

  it("stays open and says why the two did not link", async () => {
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
    mocks.introduce.mockClear();
    await using _screen = await renderDialog("gone");

    await expect
      .element(page.getByText("This app is not connected to gone.", { exact: false }))
      .toBeInTheDocument();
    await expect.element(linkButton()).toBeDisabled();
    expect(mocks.introduce).not.toHaveBeenCalled();
  });
});
