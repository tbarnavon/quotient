// oxlint-disable effecttsgo/node-builtin-import -- the link reads and writes its storage synchronously.
import * as NodeCrypto from "node:crypto";
import * as NodeDgram from "node:dgram";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import {
  DesktopDeviceLinkErrorCodeSchema,
  type DesktopDeviceLinkEndpoint,
  type DesktopDeviceLinkPaired,
  type DesktopDeviceLinkPeer,
} from "@t3tools/contracts";
import { DeviceLinkClient, DeviceLinkClientError } from "@t3tools/shared/deviceLink/client";
import type { LinkStorage, LinkTiming } from "@t3tools/shared/deviceLink/link";
import type { Aead } from "@t3tools/shared/deviceLink/link-noise";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import { getDesktopOrigin } from "../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { DEVICE_LINK_CHANGE_CHANNEL } from "../ipc/channels.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const FILE = "device-link.json";
const NETWORK_CHECK_INTERVAL = "5 seconds";

const Document = fromLenientJson(
  Schema.Struct({ version: Schema.Literal(1), encryptedLink: Schema.String }),
);
const decodeDocument = Schema.decodeUnknownSync(Document);

/** The message says nothing about what was pasted or stored. */
export class DesktopDeviceLinkError extends Schema.TaggedError<DesktopDeviceLinkError>()(
  "DesktopDeviceLinkError",
  { code: Schema.NullOr(DesktopDeviceLinkErrorCodeSchema) },
) {
  override get message(): string {
    return `The encrypted link failed (${this.code ?? "unexpected"}).`;
  }
}

/**
 * Reaches other computers through the encrypted relay without a server on this one. To them this
 * app is a device that only opens others, like a phone: it never announces a server, so they do
 * not offer to open it or send it work.
 */
export class DesktopDeviceLink extends Context.Service<
  DesktopDeviceLink,
  {
    /** The invitation is a password. */
    readonly pair: (
      invitation: string,
    ) => Effect.Effect<DesktopDeviceLinkPaired, DesktopDeviceLinkError>;
    readonly open: (
      address: string,
    ) => Effect.Effect<DesktopDeviceLinkEndpoint, DesktopDeviceLinkError>;
    readonly forget: (address: string) => Effect.Effect<void, DesktopDeviceLinkError>;
    readonly list: Effect.Effect<ReadonlyArray<DesktopDeviceLinkPeer>, DesktopDeviceLinkError>;
  }
>()("@t3tools/desktop/app/DesktopDeviceLink") {}

/** Electron's crypto is built without ChaCha20-Poly1305. */
export const nobleAead: Aead = {
  seal: (key, nonce, plaintext, ad) =>
    Buffer.from(chacha20poly1305(key, nonce, ad).encrypt(plaintext)),
  open: (key, nonce, ciphertext, ad) => {
    try {
      return Buffer.from(chacha20poly1305(key, nonce, ad).decrypt(ciphertext));
    } catch {
      return undefined;
    }
  },
};

/** What the other computer shows: this computer's name, as the local environment gives it. */
export function linkName(hostname: string): string {
  const name = hostname.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return [...name].slice(0, 80).join("") || "Computer";
}

/**
 * The address this computer would send from, or null without a network. Connecting a UDP socket
 * asks the routing table and sends nothing. Unlike the list of interfaces it stays the same when
 * containers and virtual machines come and go.
 */
export const readNetworkAddress = Effect.callback<string | null>((resume) => {
  const probe = (type: "udp4" | "udp6", target: string, failed: () => void) => {
    const socket = NodeDgram.createSocket(type);
    let settled = false;
    const settle = (next: () => void) => {
      if (settled) return;
      settled = true;
      socket.close();
      next();
    };
    socket.once("error", () => settle(failed));
    socket.connect(9, target, () => {
      const { address } = socket.address();
      settle(() => resume(Effect.succeed(address)));
    });
  };
  // Addresses reserved for documentation: only the route to them is looked up.
  probe("udp4", "192.0.2.1", () =>
    probe("udp6", "2001:db8::1", () => resume(Effect.succeed(null))),
  );
});

/** One encrypted file. Every failure throws: nothing is ever written in plain text. */
function encryptedStorage(
  file: string,
  safeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"],
) {
  const requireEncryption = () => {
    // On Linux without a keyring Chromium "encrypts" with a key that is public.
    const backend = Effect.runSync(safeStorage.selectedStorageBackend);
    if (
      !Effect.runSync(safeStorage.isEncryptionAvailable) ||
      (Option.isSome(backend) && backend.value === "basic_text")
    ) {
      throw new Error("Secure storage is not available.");
    }
  };
  const load = (): string | undefined => {
    requireEncryption();
    let raw: string;
    try {
      raw = NodeFS.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const encrypted = Buffer.from(decodeDocument(raw).encryptedLink, "base64");
    return Effect.runSync(safeStorage.decryptString(encrypted));
  };
  const save = (text: string): void => {
    requireEncryption();
    const encrypted = Buffer.from(Effect.runSync(safeStorage.encryptString(text)));
    const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    try {
      NodeFS.writeFileSync(
        temporary,
        `${JSON.stringify({ version: 1, encryptedLink: encrypted.toString("base64") })}\n`,
        { mode: 0o600, flag: "wx", flush: true },
      );
      NodeFS.renameSync(temporary, file);
    } finally {
      NodeFS.rmSync(temporary, { force: true });
    }
  };
  /**
   * Moves a file that can no longer be read out of the way, so that pairing again is possible.
   * It is kept: a restored keyring would make it readable.
   */
  const setAsideUnreadable = (): void => {
    requireEncryption();
    try {
      load();
    } catch {
      NodeFS.renameSync(file, `${file}.unreadable-${NodeCrypto.randomUUID()}`);
    }
  };
  return { storage: { load, save } satisfies LinkStorage, setAsideUnreadable };
}

export interface DesktopDeviceLinkOptions {
  readonly networkAddress?: Effect.Effect<string | null>;
  readonly timing?: Partial<LinkTiming>;
  readonly channelWaitMs?: number;
}

export const make = Effect.fn("desktop.deviceLink.make")(function* (
  options: DesktopDeviceLinkOptions = {},
): Effect.fn.Return<
  DesktopDeviceLink["Service"],
  never,
  | DesktopEnvironment.DesktopEnvironment
  | ElectronSafeStorage.ElectronSafeStorage
  | ElectronPowerMonitor.ElectronPowerMonitor
  | ElectronWindow.ElectronWindow
  | Scope.Scope
> {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const hostname = yield* HostProcess.Hostname;
  const scope = yield* Effect.scope;
  const runFork = Effect.runForkWith(yield* Effect.context());
  const networkAddress = options.networkAddress ?? readNetworkAddress;

  const file = environment.path.join(environment.stateDir, FILE);
  const { storage, setAsideUnreadable } = encryptedStorage(file, safeStorage);
  let client: DeviceLinkClient | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => client?.close()));

  /** Follows sleep and network changes from the first use on. */
  const watch = Effect.gen(function* () {
    yield* powerMonitor.onSimpleEvent("resume", () => client?.reconnect());
    let known = yield* networkAddress;
    yield* networkAddress.pipe(
      Effect.map((current) => {
        if (current === known) return;
        known = current;
        if (current !== null) client?.reconnect();
      }),
      Effect.repeat(Schedule.spaced(NETWORK_CHECK_INTERVAL)),
      Effect.forkScoped,
    );
  });

  const create = (): DeviceLinkClient => {
    const created = new DeviceLinkClient({
      storage,
      name: linkName(hostname),
      allowedOrigins: [getDesktopOrigin(environment.isDevelopment)],
      aead: nobleAead,
      ...(options.timing === undefined ? {} : { timing: options.timing }),
      ...(options.channelWaitMs === undefined ? {} : { channelWaitMs: options.channelWaitMs }),
      onChange: () => runFork(electronWindow.sendAll(DEVICE_LINK_CHANGE_CHANNEL)),
    });
    client = created;
    runFork(watch.pipe(Effect.provideService(Scope.Scope, scope)));
    return created;
  };
  /** Undefined while nothing was ever paired: only pairing makes an identity. */
  const existing = () => client ?? (NodeFS.existsSync(file) ? create() : undefined);

  const attempt = <A>(name: string, run: () => A | Promise<A>) =>
    Effect.tryPromise({
      try: async () => run(),
      // The cause is left out: it must not carry the invitation or a key into a log or a trace.
      catch: (cause) =>
        new DesktopDeviceLinkError({
          code: cause instanceof DeviceLinkClientError ? cause.code : null,
        }),
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("The encrypted link failed.", { operation: name, code: error.code }),
      ),
      Effect.withSpan(`desktop.deviceLink.${name}`),
    );
  const unknown = () =>
    new DeviceLinkClientError("ERR_LINK_UNKNOWN", "This computer is not paired.");

  return DesktopDeviceLink.of({
    pair: (invitation) =>
      attempt("pair", async () => {
        if (client === undefined) {
          try {
            setAsideUnreadable();
          } catch {
            throw new DeviceLinkClientError("ERR_LINK_STORAGE", "Secure storage failed.");
          }
        }
        const paired = await (client ?? create()).pair(invitation);
        // It chose its name itself, and the name is shown here.
        return { ...paired, name: linkName(paired.name) };
      }),
    open: (address) =>
      attempt("open", () => {
        const current = existing();
        if (current === undefined) throw unknown();
        return current.open(address);
      }),
    forget: (address) =>
      attempt("forget", () => {
        const current = existing();
        if (current === undefined) throw unknown();
        current.forget(address);
      }),
    list: attempt("list", () => existing()?.list() ?? []),
  });
});

export const layer = Layer.effect(DesktopDeviceLink, make());
