import { EnvironmentId, type ServerConfig, ThreadId, TurnItemId } from "@t3tools/contracts";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { BearerConnectionProfile } from "./connection/catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./connection/model.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import type { RelayDiscoveredEnvironment } from "./relay/discovery.ts";
import {
  linkableMachines,
  linkRequestAnswerInput,
  linkRequestFailureMessage,
  linkRequestTarget,
  linkRequestTargetName,
} from "./linkRequest.ts";

const item = {
  id: TurnItemId.make("turn-item:link-request:1"),
  threadId: ThreadId.make("thread-1"),
};

describe("linkRequestAnswerInput", () => {
  const vps = { environmentId: EnvironmentId.make("environment-vps"), label: "VPS" };

  it("answers with the machine picked and no address", () => {
    expect(
      linkRequestAnswerInput(item, {
        type: "link",
        target: vps,
        access: "auto",
        pairingCode: "  abc  ",
      }),
    ).toEqual({
      threadId: item.threadId,
      turnItemId: item.id,
      answer: { type: "link", ...vps, urls: [], access: "auto", pairingCode: "abc" },
    });
    expect(
      linkRequestAnswerInput(item, {
        type: "link",
        target: vps,
        access: "auto",
        pairingCode: " ",
      }),
    ).toBeNull();
  });
});

const presentation = (
  id: string,
  label: string,
  options: {
    readonly saved?: ReadonlyArray<string>;
    readonly reported?: ReadonlyArray<string>;
    readonly connected?: boolean;
  } = {},
): EnvironmentPresentation & { readonly environmentId: EnvironmentId } => {
  const environmentId = EnvironmentId.make(id);
  const [first, ...rest] = (options.saved ?? []).map((httpBaseUrl, index) => {
    const connectionId = `${id}-${index}`;
    return {
      target: new BearerConnectionTarget({ environmentId, label, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId,
          label,
          httpBaseUrl,
          wsBaseUrl: httpBaseUrl,
        }),
      ),
    };
  });
  return {
    environmentId,
    entry: {
      ...(first ?? {
        target: new RelayConnectionTarget({ environmentId, label }),
        profile: Option.none(),
      }),
      ...(rest.length === 0 ? {} : { alternateRoutes: rest }),
      enabled: true,
    },
    connection: {
      phase: options.connected === false ? "offline" : "connected",
      error: null,
      traceId: null,
    },
    serverConfig:
      options.reported === undefined
        ? null
        : ({
            environment: { platform: { machine: "laptop" } },
            directEndpoints: options.reported.map((httpBaseUrl) => ({
              kind: "tailnet",
              httpBaseUrl,
            })),
          } as unknown as ServerConfig),
    refusedRouteIds: [],
  };
};

const discovered = (
  id: string,
  label: string,
  machine?: "mac-mini",
): RelayDiscoveredEnvironment => ({
  environment: {
    environmentId: EnvironmentId.make(id),
    label,
    endpoint: {
      httpBaseUrl: `https://${id}.t3.example`,
      wsBaseUrl: `wss://${id}.t3.example`,
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-10-01T00:00:00.000Z",
  },
  availability: "online",
  status:
    machine === undefined
      ? Option.none()
      : Option.some({
          environmentId: EnvironmentId.make(id),
          endpoint: {
            httpBaseUrl: `https://${id}.t3.example`,
            wsBaseUrl: `wss://${id}.t3.example`,
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-10-01T00:00:00.000Z",
          descriptor: {
            environmentId: EnvironmentId.make(id),
            label,
            platform: { os: "darwin", arch: "arm64", machine },
            serverVersion: "1.0.0",
            capabilities: {},
          },
        } as unknown as RelayEnvironmentStatusResponse),
  error: Option.none(),
});

describe("linkableMachines", () => {
  it("lists the other machines with reported addresses before saved ones, once each", () => {
    const here = presentation("environment-here", "Here", { saved: ["http://localhost:3773"] });
    // A loopback address would name the linking server itself, so it is no address of the VPS.
    const vps = presentation("environment-vps", "VPS", {
      saved: ["https://vps.example.com", "https://vps.ts.net", "http://127.0.0.1:3773"],
      reported: ["https://vps.ts.net", "http://localhost:3773"],
    });
    const mini = presentation("environment-mini", "Mini", { connected: false });
    expect(
      linkableMachines({
        environments: [here, vps, mini],
        threadEnvironmentId: here.environmentId,
        links: [{ environmentId: mini.environmentId, status: "unreachable" }],
        connect: new Map(),
      }),
    ).toEqual([
      {
        environmentId: vps.environmentId,
        label: "VPS",
        machine: "laptop",
        connected: true,
        connectOnly: false,
        linked: false,
        saved: { enabled: vps.entry.enabled, connection: vps.connection },
        urls: ["https://vps.ts.net", "https://vps.example.com"],
      },
      {
        environmentId: mini.environmentId,
        label: "Mini",
        machine: "server",
        connected: false,
        connectOnly: false,
        linked: true,
        saved: { enabled: mini.entry.enabled, connection: mini.connection },
        urls: [],
      },
    ]);
  });

  it("reaches a machine saved only over T3 Connect at its Connect address", () => {
    const here = presentation("environment-here", "Here", { saved: ["http://localhost:3773"] });
    const box = presentation("environment-box", "Box");
    const [listed] = linkableMachines({
      environments: [here, box],
      threadEnvironmentId: here.environmentId,
      links: [],
      connect: new Map([[box.environmentId, discovered(box.environmentId, "Box")]]),
    });
    expect(listed?.urls).toEqual(["https://environment-box.t3.example"]);
    // Until discovery has found it, there is no address to offer.
    expect(
      linkableMachines({
        environments: [here, box],
        threadEnvironmentId: here.environmentId,
        links: [],
        connect: new Map(),
      })[0]?.urls,
    ).toEqual([]);
  });

  it("offers machines only on T3 Connect after the saved ones, at their Connect address", () => {
    const here = presentation("environment-here", "Here", { saved: ["http://localhost:3773"] });
    const vps = presentation("environment-vps", "VPS", { saved: ["https://vps.ts.net"] });
    const listed = linkableMachines({
      environments: [here, vps],
      threadEnvironmentId: here.environmentId,
      links: [{ environmentId: EnvironmentId.make("environment-old"), status: "reachable" }],
      connect: new Map([
        // This environment and saved machines are listed once, as saved.
        [here.environmentId, discovered(here.environmentId, "Here")],
        [vps.environmentId, discovered(vps.environmentId, "VPS")],
        ["environment-mini", discovered("environment-mini", "Mac mini", "mac-mini")],
        ["environment-old", discovered("environment-old", "Old box")],
      ]),
    });
    expect(listed.map((machine) => [machine.label, machine.connectOnly])).toEqual([
      ["VPS", false],
      ["Mac mini", true],
      ["Old box", true],
    ]);
    expect(listed[1]).toEqual({
      environmentId: EnvironmentId.make("environment-mini"),
      label: "Mac mini",
      machine: "mac-mini",
      connected: false,
      connectOnly: true,
      linked: false,
      saved: null,
      urls: ["https://environment-mini.t3.example"],
    });
    expect(listed[2]).toMatchObject({ machine: "server", linked: true });

    // A Connect record that publishes only a loopback address gives the machine none.
    const local = discovered("environment-local", "Local");
    const published = {
      ...local,
      environment: {
        ...local.environment,
        endpoint: { ...local.environment.endpoint, httpBaseUrl: "http://127.0.0.1:3773/" },
      },
    };
    expect(
      linkableMachines({
        environments: [],
        threadEnvironmentId: EnvironmentId.make("environment-here"),
        links: [],
        connect: new Map([["environment-local", published]]),
      })[0]?.urls,
    ).toEqual([]);
  });
});

describe("linkRequestTarget", () => {
  const box = {
    environmentId: EnvironmentId.make("environment-box"),
    label: "Box",
    machine: "server",
    connected: true,
    connectOnly: false,
    linked: false,
    saved: null,
    urls: ["http://10.0.0.2:3773", "https://box.t3connect.example/"],
  } as const;

  it("takes a machine from an address the agent gave only where this app already reaches it", () => {
    // Anything can answer at an address as the box, so an id beside one is not trusted.
    const unfamiliar = {
      url: "https://other.example",
      environmentId: box.environmentId,
      label: "Box",
    };
    const unknown = { kind: "unknown-address", address: "https://other.example" };
    expect(linkRequestTarget(unfamiliar, [box], null)).toEqual(unknown);
    expect(linkRequestTarget(unfamiliar, [box], box.environmentId)).toEqual(unknown);
    expect(linkRequestTargetName(unfamiliar)).toBe("https://other.example");
    // A username in the address must not pass for the host it leads to.
    expect(linkRequestTargetName({ url: "https://box.t3connect.example@other.example/x" })).toBe(
      "https://other.example",
    );
    // A known address in another spelling is the box.
    expect(
      linkRequestTarget({ url: "https://BOX.t3connect.example:443/mcp" }, [box], null),
    ).toEqual({
      kind: "machine",
      environmentId: box.environmentId,
      label: "Box",
      linked: false,
    });
    for (const url of [
      "http://box.t3connect.example",
      "not a url",
      "blob:https://box.t3connect.example/1",
    ]) {
      expect(linkRequestTarget({ url }, [box], null).kind).toBe("unknown-address");
    }
    // A private address two machines share names neither.
    const mini = { ...box, environmentId: EnvironmentId.make("environment-mini") };
    expect(linkRequestTarget({ url: "http://10.0.0.2:3773" }, [box, mini], null).kind).toBe(
      "unknown-address",
    );
  });

  it("links the machine the agent named or the user picked", () => {
    expect(linkRequestTarget({ environmentId: box.environmentId }, [box], null)).toMatchObject({
      kind: "machine",
      label: "Box",
    });
    expect(linkRequestTarget({}, [box], box.environmentId)).toMatchObject({ kind: "machine" });
    expect(linkRequestTarget({}, [box], null)).toEqual({ kind: "none" });
  });
});

describe("linkRequestFailureMessage", () => {
  it("passes through only known user-facing errors", () => {
    expect(
      linkRequestFailureMessage({ _tag: "PeerLinkRequestError", message: "Already answered." }),
    ).toBe("Already answered.");
    expect(linkRequestFailureMessage({ _tag: "SchemaError", message: "code=abc" })).toBe(
      "Could not answer the request. Try again.",
    );
  });
});
