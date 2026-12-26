// oxlint-disable effecttsgo/node-builtin-import -- the link is a plain Node module.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Link, type LinkTiming } from "@t3tools/shared/deviceLink/link";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { TestRelay } from "@t3tools/shared/testing/linkRelay";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  forgetDeviceLink,
  listDeviceLinks,
  openDeviceLink,
  pairDeviceLink,
} from "../ipc/methods/deviceLink.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopDeviceLink from "./DesktopDeviceLink.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const quick: Partial<LinkTiming> = {
  reconnectMin: 20,
  reconnectMax: 100,
  retry: 150,
  retryMax: 600,
  lost: 40,
  pairing: 1000,
  signIn: 1000,
};

interface Keyring {
  available: boolean;
  backend: Option.Option<string>;
  key: string;
}

/** Reversed under a key, so that a plain-text fallback would show. */
const safeStorage = (keyring: Keyring) =>
  ElectronSafeStorage.ElectronSafeStorage.of({
    isEncryptionAvailable: Effect.sync(() => keyring.available),
    encryptString: (value) =>
      Effect.sync(() => Buffer.from(keyring.key + [...value].toReversed().join(""))),
    decryptString: (value) =>
      Effect.suspend(() => {
        const text = Buffer.from(value).toString();
        return text.startsWith(keyring.key)
          ? Effect.succeed([...text.slice(keyring.key.length)].toReversed().join(""))
          : Effect.fail(new ElectronSafeStorage.ElectronSafeStorageDecryptError({ cause: "key" }));
      }),
    selectedStorageBackend: Effect.sync(() => keyring.backend),
  });

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "desktop-device-link-" });
  const relay = yield* Effect.acquireRelease(
    Effect.promise(() => new TestRelay().listen()),
    (server) => Effect.sync(() => server.close()),
  );
  const keyring: Keyring = { available: true, backend: Option.none(), key: "one:" };
  const changes = yield* Ref.make(0);
  const network = { address: "10.0.0.2" as string | null };
  const resume: Array<() => void> = [];
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "linux",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
    ),
  );
  const layer = Layer.mergeAll(
    layerEnvironment,
    Layer.succeed(HostProcess.Hostname, "Lap\u0000top"),
    Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, safeStorage(keyring)),
    Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {
      onSimpleEvent: (_event, listener) => Effect.sync(() => void resume.push(listener)),
    }),
    Layer.mock(ElectronWindow.ElectronWindow, {
      sendAll: () => Ref.update(changes, (count) => count + 1),
    }),
  );
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment.pipe(
    Effect.provide(layerEnvironment),
  );
  const file = NodePath.join(stateDir, "device-link.json");

  /** One run of the app. */
  const start = Effect.gen(function* () {
    const scope = yield* Effect.acquireRelease(Scope.make(), (value) =>
      Scope.close(value, Exit.void),
    );
    const service = yield* DesktopDeviceLink.make({
      timing: quick,
      channelWaitMs: 1000,
      networkAddress: Effect.sync(() => network.address),
    }).pipe(Effect.provide(layer), Effect.provideService(Scope.Scope, scope));
    return { service, quit: Scope.close(scope, Exit.void) };
  });

  /** Another computer. Its link uses Node's cipher; this app's uses the one for Electron. */
  const computer = (name: string) =>
    Effect.gen(function* () {
      const link = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new Link({
              directory: NodePath.join(baseDir, name),
              name,
              relay: relay.url,
              timing: quick,
            }),
        ),
        (value) => Effect.sync(() => value.close()),
      );
      const invite = Effect.promise(async () => {
        const text = await link.createInvitation();
        await vi.waitFor(() => assert.isTrue(relay.holds(text)));
        return text;
      });
      return { link, invite };
    });
  const until = (check: () => boolean) =>
    Effect.promise(() => vi.waitFor(() => assert.isTrue(check()), { timeout: 5000 }));
  return { relay, keyring, changes, network, resume, file, start, computer, until };
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("DesktopDeviceLink", () => {
  it.effect("pairs under this computer's name, encrypted, and is reopened after a restart", () =>
    run(
      Effect.gen(function* () {
        const { computer, start, file, until, changes } = yield* setup;
        const desk = yield* computer("Desk");
        const first = yield* start;
        const paired = yield* first.service.pair(yield* desk.invite);
        assert.equal(paired.name, "Desk");
        assert.equal(paired.address, desk.link.address);
        assert.equal(desk.link.list()[0]?.name, "Laptop");
        yield* until(() => desk.link.list()[0]?.open === true);
        assert.isAbove(yield* Ref.get(changes), 0);
        const raw = NodeFS.readFileSync(file, "utf8");
        const stored = Buffer.from(JSON.parse(raw).encryptedLink, "base64").toString();
        for (const text of [raw, stored]) {
          assert.notInclude(text, "addressKey");
          assert.notInclude(text, desk.link.address);
        }
        assert.equal(NodeFS.statSync(file).mode & 0o777, 0o600);
        yield* first.quit;
        yield* until(() => desk.link.list()[0]?.open === false);

        const second = yield* start;
        const opened = yield* second.service.open(paired.address);
        assert.notEqual(opened.path, paired.path);
        yield* until(() => desk.link.list()[0]?.open === true);
        assert.equal((yield* second.service.list)[0]?.port, opened.port);
        assert.lengthOf(desk.link.list(), 1);
      }),
    ),
  );

  it.effect("keeps two computers and forgets one of them for good", () =>
    run(
      Effect.gen(function* () {
        const { computer, start } = yield* setup;
        const desk = yield* computer("Desk");
        const tower = yield* computer("Tower");
        const first = yield* start;
        yield* first.service.pair(yield* desk.invite);
        yield* first.service.pair(yield* tower.invite);
        yield* first.service.forget(desk.link.address);
        assert.deepEqual(
          (yield* first.service.list).map((peer) => peer.name),
          ["Tower"],
        );
        yield* first.quit;
        const second = yield* start;
        const error = yield* Effect.flip(second.service.open(desk.link.address));
        assert.equal(error.code, "ERR_LINK_UNKNOWN");
        yield* second.service.open(tower.link.address);
      }),
    ),
  );

  it.effect("makes nothing before the first pairing", () =>
    run(
      Effect.gen(function* () {
        const { start, file } = yield* setup;
        const { service } = yield* start;
        assert.deepEqual(yield* service.list, []);
        const error = yield* Effect.flip(service.forget("A".repeat(43)));
        assert.equal(error.code, "ERR_LINK_UNKNOWN");
        assert.isFalse(NodeFS.existsSync(file));
      }),
    ),
  );

  it.effect("reports a relay that is down and keeps nothing", () =>
    run(
      Effect.gen(function* () {
        const { computer, start, relay } = yield* setup;
        const invitation = yield* (yield* computer("Desk")).invite;
        relay.close();
        const { service } = yield* start;
        const error = yield* Effect.flip(service.pair(invitation));
        assert.equal(error.code, "ERR_LINK_RELAY");
        assert.notInclude(JSON.stringify(error) + error.message, invitation.slice(20));
        assert.deepEqual(yield* service.list, []);
      }),
    ),
  );

  it.effect("fails without secure storage, and never writes in plain text", () =>
    run(
      Effect.gen(function* () {
        const { computer, start, keyring, file } = yield* setup;
        const desk = yield* computer("Desk");
        const { service } = yield* start;
        keyring.available = false;
        const invitation = yield* desk.invite;
        assert.equal((yield* Effect.flip(service.pair(invitation))).code, "ERR_LINK_STORAGE");
        keyring.available = true;
        keyring.backend = Option.some("basic_text");
        assert.equal((yield* Effect.flip(service.pair(invitation))).code, "ERR_LINK_STORAGE");
        assert.isFalse(NodeFS.existsSync(file));
        assert.isEmpty(desk.link.list());
        // The invitation was not used up.
        keyring.backend = Option.some("gnome_libsecret");
        yield* service.pair(invitation);
      }),
    ),
  );

  it.effect("sets a file it cannot decrypt aside only to pair again", () =>
    run(
      Effect.gen(function* () {
        const { computer, start, keyring, file } = yield* setup;
        const desk = yield* computer("Desk");
        const first = yield* start;
        yield* first.service.pair(yield* desk.invite);
        yield* first.quit;
        const before = NodeFS.readFileSync(file, "utf8");
        keyring.key = "two:";
        const { service } = yield* start;
        const error = yield* Effect.flip(service.open(desk.link.address));
        assert.equal(error.code, "ERR_LINK_STORAGE");
        assert.equal(NodeFS.readFileSync(file, "utf8"), before);
        yield* service.pair(yield* desk.invite);
        const kept = NodeFS.readdirSync(NodePath.dirname(file)).filter((name) =>
          name.startsWith("device-link.json.unreadable-"),
        );
        assert.lengthOf(kept, 1);
      }),
    ),
  );

  it.effect("connects anew after sleep and on another network", () =>
    run(
      Effect.gen(function* () {
        const { computer, start, network, resume, until } = yield* setup;
        const desk = yield* computer("Desk");
        const { service } = yield* start;
        yield* service.pair(yield* desk.invite);
        yield* until(() => desk.link.list()[0]?.open === true);
        let drops = 0;
        desk.link.on("change", () => {
          if (desk.link.list()[0]?.online === false) drops += 1;
        });
        const again = until(() => drops > 0 && desk.link.list()[0]?.open === true);

        assert.lengthOf(resume, 1);
        resume[0]!();
        yield* again;

        drops = 0;
        network.address = null;
        yield* TestClock.adjust("5 seconds");
        assert.equal(drops, 0);
        network.address = "192.168.1.7";
        yield* TestClock.adjust("5 seconds");
        yield* until(() => drops > 0 && desk.link.list()[0]?.open === true);
      }),
    ),
  );

  it("names this computer", () => {
    assert.equal(DesktopDeviceLink.linkName(" Ann\u202e's Mac\n"), "Ann's Mac");
    assert.equal(DesktopDeviceLink.linkName("\u0000"), "Computer");
    assert.lengthOf(DesktopDeviceLink.linkName("x".repeat(300)), 80);
  });
});

describe("device link IPC", () => {
  const address = "A".repeat(43);
  const layerService = (seen: Array<string>) =>
    Layer.succeed(DesktopDeviceLink.DesktopDeviceLink, {
      pair: (invitation) => {
        seen.push(invitation);
        return Effect.succeed({ address, name: "Desk", port: 4000, path: "/device-link/x/" });
      },
      open: () =>
        Effect.fail(new DesktopDeviceLink.DesktopDeviceLinkError({ code: "ERR_LINK_UNKNOWN" })),
      forget: () => Effect.void,
      list: Effect.fail(new DesktopDeviceLink.DesktopDeviceLinkError({ code: null })),
    });

  it.effect("passes results and failure codes as values", () => {
    const seen: Array<string> = [];
    return Effect.gen(function* () {
      const paired = yield* pairDeviceLink.handler("quotient-link:abc");
      assert.deepEqual(paired, {
        ok: true,
        value: { address, name: "Desk", port: 4000, path: "/device-link/x/" },
      });
      assert.deepEqual(seen, ["quotient-link:abc"]);
      assert.deepEqual(yield* openDeviceLink.handler(address), {
        ok: false,
        code: "ERR_LINK_UNKNOWN",
      });
      assert.deepEqual(yield* forgetDeviceLink.handler(address), { ok: true, value: null });
      assert.deepEqual(yield* listDeviceLinks.handler(undefined), { ok: false, code: null });
    }).pipe(Effect.provide(layerService(seen)));
  });

  it.effect("refuses other input before it reaches the link, without quoting it", () => {
    const seen: Array<string> = [];
    return Effect.gen(function* () {
      const bad = [undefined, {}, "s3cret", "quotient-link:", `quotient-link:${"a".repeat(4097)}`];
      for (const input of bad) {
        assert.deepEqual(yield* pairDeviceLink.handler(input), {
          ok: false,
          code: "ERR_LINK_INVALID",
        });
      }
      assert.isEmpty(seen);
      for (const input of ["", "../x", 7, `${address}A`]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(openDeviceLink.handler(input))));
        assert.isTrue(Exit.isFailure(yield* Effect.exit(forgetDeviceLink.handler(input))));
      }
    }).pipe(Effect.provide(layerService(seen)));
  });
});
