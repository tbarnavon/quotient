import { type DeviceLinkStatus, type LinkedDevice, WS_METHODS } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { connectionRoutes, isAttachedTarget } from "../src/connection/routes.ts";
import * as Story from "../testkit/story/Story.ts";

const desk = Story.Host.define("env-desk", {
  label: "Desk",
  httpBaseUrl: "https://desk.example.test",
  dpopEnabled: true,
  capabilities: { repositoryIdentity: true, connectionProbe: true, deviceLink: true },
});
const tower = Story.Host.define("env-tower", {
  label: "Tower",
  httpBaseUrl: "https://tower.example.test",
  dpopEnabled: true,
  capabilities: {
    repositoryIdentity: true,
    connectionProbe: true,
    accessTokenRenewal: true,
    deviceLink: true,
  },
});

const towerDevice: LinkedDevice = {
  address: "peer-tower",
  name: "Tower",
  kind: "computer",
  online: true,
  connected: true,
  allowed: true,
  allowsThis: true,
  environmentId: tower.environmentId,
  orchestrator: "ready",
};
const phone: LinkedDevice = {
  ...towerDevice,
  address: "peer-phone",
  kind: "phone",
  allowsThis: null,
  environmentId: null,
  orchestrator: null,
};
const statusWith = (
  devices: ReadonlyArray<LinkedDevice>,
  error: string | null = null,
): DeviceLinkStatus => ({
  unavailable: null,
  relayUrl: "https://relay.example.test",
  relaySource: "server",
  connection: "ready",
  error,
  devices,
  invitation: null,
  paired: null,
  tasks: [],
});

/** What the desk answers about its devices, and what it was asked. */
function deskLink(initial: ReadonlyArray<LinkedDevice>) {
  let status = statusWith(initial);
  let secret = 0;
  const asked: Array<string> = [];
  const push = new Set<(next: DeviceLinkStatus) => void>();
  const path = () => `/device-link/${tower.environmentId}.${++secret}/`;
  return {
    asked,
    serve: Story.Host.configure(desk, "lists its devices", (host) => {
      host.setRpcHandler(WS_METHODS.subscribeDeviceLink, ({ socket, request }) => {
        const send = (next: DeviceLinkStatus) => socket.sendChunk(request.id, [next]);
        push.add(send);
        send(status);
        return Effect.never.pipe(Effect.ensuring(Effect.sync(() => push.delete(send))));
      });
      host.setRpcHandler(WS_METHODS.serverOpenDevice, ({ socket, request }) =>
        Effect.sync(() => {
          asked.push("open");
          socket.sendExitSuccess(request.id, {
            address: "peer-tower",
            name: "Tower",
            environmentId: tower.environmentId,
            path: path(),
            credential: "one-time",
          });
        }),
      );
      host.setRpcHandler(WS_METHODS.serverResolveDeviceEndpoint, ({ socket, request }) =>
        Effect.sync(() => {
          asked.push("resolve");
          socket.sendExitSuccess(request.id, { path: path() });
        }),
      );
    }),
    lists: (devices: ReadonlyArray<LinkedDevice>, error: string | null = null) =>
      Story.do(`desk lists ${devices.length} devices`, () => {
        status = statusWith(devices, error);
        for (const send of push) send(status);
      }),
  };
}

/** This client has no server of its own, which is waited for first. */
const platformWait = Story.advance("10 seconds");

const expectSaved = (saved: boolean) =>
  Story.do(`tower is ${saved ? "" : "not "}saved`, (state) =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.get(state.registry().entries);
      expect(entries.has(tower.environmentId)).toBe(saved);
    }),
  );

const awaitGone = Story.do("tower leaves", (state) =>
  SubscriptionRef.changes(state.registry().entries).pipe(
    Stream.filter((entries) => !entries.has(tower.environmentId)),
    Stream.runHead,
    Effect.asVoid,
  ),
);

describe("Spec: computers an environment is paired with", () => {
  it.effect("connects to them through it, and lets them go with their pairing", () => {
    const link = deskLink([phone, towerDevice]);
    return Story.make({ name: "attached-computers", hosts: [desk, tower] })(
      link.serve,
      Story.Client.pair(desk, { pairingCode: "code" }),
      Story.Client.awaitConnected(desk),
      platformWait,
      Story.Client.awaitConnected(tower),
      Story.do("tower is reached through desk, with no secret saved", (state) =>
        Effect.gen(function* () {
          const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(
            tower.environmentId,
          )!;
          const route = connectionRoutes(entry)[0]!;
          expect(isAttachedTarget(route.target)).toBe(true);
          expect(Option.getOrThrow(route.profile)).toMatchObject({
            link: "peer-tower",
            via: desk.environmentId,
            httpBaseUrl: "https://desk.example.test/device-link/",
          });
          const saved = [...state.storage.profiles.values()];
          expect(JSON.stringify(saved)).not.toContain(`${tower.environmentId}.`);
          expect(link.asked).toEqual(["open", "resolve"]);
          // One hop: what the tower itself is paired with is not asked for.
          expect(
            state.host(tower).sockets.some((socket) =>
              JSON.stringify(socket.sent).includes(WS_METHODS.subscribeDeviceLink),
            ),
          ).toBe(false);
        }),
      ),

      // The path changes with every restart: it is asked for again.
      Story.Host.dropSockets(tower, { code: 1012 }),
      Story.advance("5 seconds"),
      Story.Client.awaitConnected(tower, { minGeneration: 2 }),
      Story.do("a new path was asked for", () => {
        expect(link.asked.filter((entry) => entry === "resolve").length).toBeGreaterThan(1);
      }),

      // A list that may be incomplete ends nothing.
      link.lists([], "Could not read the devices"),
      Story.settle(200),
      expectSaved(true),
      link.lists([phone]),
      awaitGone,
      Story.do("it does not count as removed by the user", (state) => {
        expect([...state.storage.removedEnvs]).toEqual([]);
      }),
      link.lists([phone, towerDevice]),
      Story.advance("1 second"),
      Story.Client.awaitConnected(tower),

      // One the user removed stays away.
      Story.Client.remove(tower),
      Story.advance("10 minutes"),
      expectSaved(false),
    );
  });

  it.effect("signs in again after its access was taken away and given back", () => {
    const link = deskLink([towerDevice]);
    return Story.make({ name: "attached-computers-signed-out", hosts: [desk, tower] })(
      link.serve,
      Story.Client.pair(desk, { pairingCode: "code" }),
      Story.Client.awaitConnected(desk),
      platformWait,
      Story.Client.awaitConnected(tower),
      Story.Auth.setHostFault(tower, {
        wsTicket: { status: 401, credentialFailureReason: "session_revoked" },
      }),
      link.lists([{ ...towerDevice, allowsThis: false }]),
      Story.Host.dropSockets(tower, { code: 1012 }),
      Story.advance("5 seconds"),
      Story.Client.awaitPhase(tower, "blocked"),
      Story.Auth.setHostFault(tower, { wsTicket: null }),
      Story.advance("2 minutes"),
      Story.do("nothing is asked for while it is not allowed", () => {
        expect(link.asked.filter((entry) => entry === "open")).toHaveLength(1);
      }),
      link.lists([towerDevice]),
      Story.advance("1 minute"),
      Story.Client.awaitConnected(tower),
    );
  });

  it.effect("goes with the environment it was reached through", () => {
    const link = deskLink([towerDevice]);
    return Story.make({ name: "attached-computers-removed", hosts: [desk, tower] })(
      link.serve,
      Story.Client.pair(desk, { pairingCode: "code" }),
      Story.Client.awaitConnected(desk),
      platformWait,
      Story.Client.awaitConnected(tower),
      Story.Client.remove(desk),
      awaitGone,
    );
  });

  it.effect("leaves a computer saved over its own address alone", () => {
    const link = deskLink([towerDevice]);
    return Story.make({ name: "attached-computers-known", hosts: [desk, tower] })(
      link.serve,
      Story.Client.pair(tower, { pairingCode: "own" }),
      Story.Client.awaitConnected(tower),
      Story.Client.pair(desk, { pairingCode: "code" }),
      Story.Client.awaitConnected(desk),
      platformWait,
      Story.advance("2 minutes"),
      Story.do("nothing was asked for", () => {
        expect(link.asked).toEqual([]);
      }),
      link.lists([]),
      Story.settle(200),
      expectSaved(true),
    );
  });
});
