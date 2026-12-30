import {
  AuthMcpClientAccess,
  AuthMcpRegistrationError,
  AuthMcpTokenError,
  EnvironmentHttpApi,
  EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type ExecutionEnvironmentDescriptor,
  managedCapabilityDenial,
  MCP_PEER_LINK_SOFTWARE_ID,
  type PeerLink,
  type PeerLinkCreateInput,
  PeerLinkError,
  type PeerLinkName,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { cleanText } from "../phoneLink/deviceApi.ts";
import { type PairedLinkAccess, PairedComputers } from "../phoneLink/pairedComputers.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PairedComputerHttp from "./pairedComputerHttp.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";

const PeerHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** The redirect registered for a link. Nothing ever listens there: the code comes back in the response. */
const LINK_REDIRECT_URI = "http://127.0.0.1/t3code-peer-link";
/**
 * How long a peer's descriptor or MCP handshake may take before a route counts
 * as unreachable. A tailnet or relayed route to a machine that is waking up takes longer.
 */
export const probeTimeout = (origin: string) =>
  isLocalLoopbackHost(new URL(origin).hostname) ? Duration.seconds(3) : Duration.seconds(10);
/** The most a paired computer may answer while it says who it is or signs this one in. */
const MAX_SIGN_IN_ANSWER = ByteSize.kibibytes(256);
const MAX_LABEL = 80;
/** How long a listing waits on a link's addresses; a real call still gives a waking peer `probeTimeout`. */
const LIST_PROBE_TIMEOUT = Duration.seconds(3);

/** Node's TLS verification code in a failed request's cause chain, if any. */
const certificateErrorCode = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 6 && Predicate.isObject(current); depth++) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|INVALID_(CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH/.test(
        current.code,
      )
    )
      return current.code;
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
};

/** A usable link: where to reach the peer and the token to send there. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The first address that answered as this peer. */
  readonly url: string;
  readonly token: string;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
  /** The only client that reaches `url`, when that is a paired computer over the encrypted link. */
  readonly httpClient?: HttpClient.HttpClient;
}

/** A way to a peer: an address, or the encrypted link to the computer it runs on. */
interface PeerRoute {
  readonly url: string;
  /** What messages call it. */
  readonly name: string;
  /** The paired computer's link address, when it is one. */
  readonly device: string | null;
  readonly httpClient: HttpClient.HttpClient;
}

/** What the links that make themselves need to know of a stored link. */
export interface StoredPeerLink {
  readonly environmentId: EnvironmentId;
  readonly deviceAddress: string | null;
  readonly automatic: boolean;
  readonly expired: boolean;
  /** Changes each time it is linked anew. */
  readonly linkId: string;
}

export interface AutomaticPeerLinkInput {
  readonly environmentId: EnvironmentId;
  readonly deviceAddress: string;
  /** When that computer was paired: a link the user removed since then stays removed. */
  readonly pairedAt: number;
  readonly pairingCode: string;
  readonly access: PairedLinkAccess;
  /** The `linkId` of a link the user made that no longer works, which this one may replace. */
  readonly replaces?: string | undefined;
}

/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "Quotient · ";

/**
 * Links from this environment to others. Linking signs this environment in to
 * the peer's `/mcp` as an outside agent with a pairing code from the peer, the
 * same MCP OAuth flow an outside agent uses, without a browser. The peer's
 * session token is kept in the server secret store; the table keeps the rest.
 */
export class PeerLinks extends Context.Service<
  PeerLinks,
  {
    /** Why links are off here, when a managed policy switches them off; links stay unlinkable. */
    readonly disabled?: string | undefined;
    readonly link: (input: PeerLinkCreateInput) => Effect.Effect<PeerLink, PeerLinkError>;
    /**
     * Links like `link`, except that a machine whose link has not expired is
     * left as it is, with its pairing code unused.
     */
    readonly linkUnlessLinked: (
      input: PeerLinkCreateInput,
    ) => Effect.Effect<{ readonly link: PeerLink; readonly alreadyLinked: boolean }, PeerLinkError>;
    readonly list: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /** The unexpired links' names, from what is stored, without asking any peer. */
    readonly names: Effect.Effect<ReadonlyArray<PeerLinkName>, PeerLinkError>;
    /** The stored link, without asking the peer whether it answers. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
    /** Forgets the link here, then asks the peer to end the link's session. */
    readonly unlink: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<{ readonly removed: boolean; readonly endedThere: boolean }, PeerLinkError>;
    /** An address that answers as the linked peer, with its token, ready to call. */
    readonly resolve: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
    /** Records the outcome of a call, so listing shows whether the peer answered last time. */
    readonly recordOutcome: (
      environmentId: EnvironmentId,
      outcome: { readonly error: string | null },
    ) => Effect.Effect<void>;
    /** Records a later end the peer gives the link's session: using a link renews it there. */
    readonly recordExpiry: (
      environmentId: EnvironmentId,
      expiresAt: DateTime.Utc,
    ) => Effect.Effect<void>;
    /** The links between paired computers that nobody made by hand. Not for clients or agents. */
    readonly automatic: {
      readonly stored: Effect.Effect<ReadonlyArray<StoredPeerLink>, PeerLinkError>;
      /** Whether the user removed a link to it at or after `since`, and made none again. */
      readonly removedSince: (
        environmentId: EnvironmentId,
        since: number,
      ) => Effect.Effect<boolean, PeerLinkError>;
      /** Whether that environment no longer accepts the stored link. Fails when it did not answer. */
      readonly refused: (environmentId: EnvironmentId) => Effect.Effect<boolean, PeerLinkError>;
      /** Calls `listener` after the user linked or unlinked an environment. Returns a stop. */
      readonly observe: (listener: () => void) => () => void;
      /** False when a link the user made, or a removal, came first and stands. */
      readonly link: (input: AutomaticPeerLinkInput) => Effect.Effect<boolean, PeerLinkError>;
      /** Drops the link only if it was made this way through that computer. */
      readonly drop: (
        environmentId: EnvironmentId,
        deviceAddress: string,
      ) => Effect.Effect<void, PeerLinkError>;
    };
  }
>()("quotient-t3/peer/PeerLinks") {}

interface PeerLinkRow {
  readonly environment_id: string;
  readonly secret_name: string;
  readonly label: string;
  readonly urls_json: string;
  readonly access: string;
  readonly linked_at: string;
  readonly expires_at: string;
  readonly last_reached_at: string | null;
  readonly last_error: string | null;
  readonly fenced: number;
  readonly device_address: string | null;
  readonly automatic: number;
}

const decodeUrls = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeUrls = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAccess = Schema.decodeUnknownEffect(AuthMcpClientAccess);

/** Fails with a fixed storage error that keeps its cause; the log gets the details. */
const failStorage = (cause: unknown) =>
  Effect.logWarning("Peer link storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message:
            "Linked environments could not be read or saved here. The server log has details.",
          cause,
        }),
      ),
    ),
  );

/**
 * The base URL a peer is reached at, normalised to its origin. The pairing
 * code and then the link's token travel to it, so plain http is accepted only
 * where the network already encrypts: this machine, or a Tailscale address.
 */
const peerOrigin = (url: string) => {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        // Never the address as given: it may hold a username, password or query.
        message: "That address is not an http or https address.",
      }),
    );
  }
  if (
    parsed.protocol === "http:" &&
    !isLocalLoopbackHost(parsed.hostname) &&
    !isTailnetHost(parsed.hostname)
  ) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        message: `${parsed.origin} is plain http, which would send the link's credentials unencrypted. Use its https address or its Tailscale address, or pair the two computers under Settings → Sharing & access → Devices to link over the encrypted relay.`,
      }),
    );
  }
  return Effect.succeed(parsed.origin);
};

/** The system error under a failed connection, such as ECONNREFUSED or ENOTFOUND. */
const connectionCode = (cause: unknown) =>
  [cause, Predicate.hasProperty(cause, "cause") ? cause.cause : undefined]
    .map((error) => (Predicate.hasProperty(error, "code") ? error.code : undefined))
    .find(Predicate.isString);

/** Why `origin` did not answer as Quotient, short enough for a toast. Never echoes a body. */
const probeFailure = (
  origin: string,
  error: HttpClientError.HttpClientError | Schema.SchemaError | Cause.TimeoutError,
  timeout: Duration.Duration,
) => {
  const unreachable = (message: string) => new PeerLinkError({ reason: "unreachable", message });
  const certificate = certificateErrorCode(error);
  if (certificate !== undefined) {
    return unreachable(`${origin} presented a certificate this machine rejected (${certificate}).`);
  }
  if (Cause.isTimeoutError(error)) {
    return unreachable(`${origin} did not answer within ${Duration.toSeconds(timeout)} seconds.`);
  }
  if (HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError") {
    const code = connectionCode(error.reason.cause);
    return unreachable(
      code === undefined ? `${origin} did not answer.` : `${origin} did not answer (${code}).`,
    );
  }
  return new PeerLinkError({
    reason: "not_a_t3_environment",
    message: `${origin} answered, but not as a Quotient environment this version understands.`,
  });
};

/** Whether a host is this machine's own loopback. Tests serve their peers there, so they narrow it. */
export const LoopbackHost = Context.Reference<(host: string) => boolean>(
  "t3/peer/PeerLinks/LoopbackHost",
  { defaultValue: () => isLocalLoopbackHost },
);

/**
 * Whether environments may still be linked by address. Off: only the tunnel of a paired computer
 * reaches the routes a link uses. Kept for the tests of what links do, which need no relay.
 */
export const AddressLinks = Context.Reference<boolean>("t3/peer/PeerLinks/AddressLinks", {
  defaultValue: () => false,
});

/** What a request to link by address is answered. */
export const RELAY_ONLY =
  "Environments link over the encrypted relay, not by address. Pair the two computers under Settings → Sharing & access → Devices, and they link by themselves.";

/** Whether a peer holds a linked agent to its limits and keeps its work within its link. */
const linkLimitsHold = (peer: { readonly capabilities: ExecutionEnvironmentCapabilities }) =>
  peer.capabilities.mcpModeLimitHeader === true && peer.capabilities.linkFence === true;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const isOwnLoopback = yield* LoopbackHost;
  const byAddress = yield* AddressLinks;
  const computers = yield* PairedComputers;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");

  /** A fresh name for one link's token; the row records it. */
  const newSecretName = random.randomBytes(16).pipe(
    Effect.map((bytes) => `peer-link-${Hex.encode(bytes)}`),
    Effect.orDie,
  );

  // Only the origin `peerOrigin` checked may receive a pairing code or token:
  // a redirect could forward them anywhere, including plain http.
  // Their connections look names up through the peer gate, so names the resolver does not
  // answer cannot hold up other outbound requests.
  const clock = yield* Clock.clockWith(Effect.succeed);
  const peerNameResolver =
    (yield* PeerNameLookup.Resolver) ??
    (yield* Effect.acquireRelease(
      Effect.all({
        executable: HostProcess.ExecutablePath,
        isExecutable: HostProcess.IsExecutable,
        environment: HostProcess.Environment,
        platform: HostProcess.Platform,
      }).pipe(Effect.map(PeerNameLookup.makeWorkerResolver)),
      (resolver) => Effect.sync(resolver.close),
    ));
  const peerNames = PeerNameLookup.make(peerNameResolver, () => clock.currentTimeMillisUnsafe());
  const peerFetch = yield* Effect.acquireRelease(
    Effect.sync(() => PeerNameLookup.makeFetch(peerNames.lookup)),
    (made) => Effect.promise(() => made.close()),
  );
  const peerHttpClient = HttpClient.transform(httpClient, (response) =>
    response.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(FetchHttpClient.Fetch, peerFetch.fetch),
    ),
  );

  const addressRoute = (origin: string): PeerRoute => ({
    url: origin,
    name: origin,
    device: null,
    httpClient: peerHttpClient,
  });

  const pairedComputers = Effect.sync(() => {
    try {
      return computers?.list() ?? [];
    } catch {
      return [];
    }
  });

  /** The way to a paired computer, while it is paired and lets this one use it. */
  const deviceRoute = Effect.fnUntraced(function* (device: string | null) {
    if (computers === undefined || device === null) return Option.none<PeerRoute>();
    const computer = (yield* pairedComputers).find((entry) => entry.address === device);
    if (computer === undefined || computer.allowsThis === false) return Option.none<PeerRoute>();
    return Option.some<PeerRoute>({
      url: PairedComputerHttp.PAIRED_COMPUTER_ORIGIN,
      name: "The encrypted relay",
      device,
      httpClient: yield* PairedComputerHttp.make(() => computers.connect(device)),
    });
  });

  /**
   * The way to the paired computer that says it is `environmentId`. None when two do: at most
   * one is right.
   */
  const deviceRouteTo = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const claiming = (yield* pairedComputers).filter(
      (computer) => computer.environmentId === environmentId,
    );
    return claiming.length === 1
      ? yield* deviceRoute(claiming[0]!.address)
      : Option.none<PeerRoute>();
  });

  const routesOf = Effect.fnUntraced(function* (
    urls: ReadonlyArray<string>,
    device: string | null,
  ) {
    return [
      ...(byAddress ? urls.map(addressRoute) : []),
      ...Option.toArray(yield* deviceRoute(device)),
    ];
  });

  /** For discovery and sign-in, so with a limit over the relay. A link's own traffic has none. */
  const clientFor = (route: PeerRoute) =>
    HttpApiClient.make(PeerHttpApi, {
      baseUrl: route.url,
      ...(route.device === null
        ? {}
        : {
            transformResponse: Effect.provideService(
              HttpIncomingMessage.MaxBodySize,
              MAX_SIGN_IN_ANSWER,
            ),
          }),
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, route.httpClient),
    );

  /** The environment answering at `route`, or why nothing there answers as Quotient. */
  const probe = (route: PeerRoute) => {
    const timeout = probeTimeout(route.url);
    return clientFor(route).pipe(
      Effect.flatMap((client) => client.metadata.descriptor()),
      Effect.map((peer) =>
        route.device === null
          ? peer
          : { ...peer, label: cleanText(peer.label, MAX_LABEL) || "Computer" },
      ),
      // A brief network drop must not list a live peer as down; the timeout still bounds both tries.
      Effect.retry({
        times: 1,
        schedule: Schedule.spaced("1 second"),
        while: (error) => certificateErrorCode(error) === undefined,
      }),
      Effect.timeout(timeout),
      // No cause: a decode error can carry the response body to the client.
      Effect.mapError((error) => probeFailure(route.name, error, timeout)),
    );
  };

  /** Whether `route` answers as `environmentId`, counting any failure as no. */
  const answersAs = Effect.fn("PeerLinks.answersAs")(function* (
    route: PeerRoute,
    environmentId: EnvironmentId,
  ) {
    const found = yield* probe(route).pipe(Effect.option);
    return Option.filter(found, (peer) => peer.environmentId === environmentId);
  });

  const toLink = Effect.fn("PeerLinks.toLink")(function* (row: PeerLinkRow) {
    return {
      environmentId: EnvironmentId.make(row.environment_id),
      label: row.label,
      urls: yield* decodeUrls(row.urls_json),
      ...(row.device_address === null ? {} : { overRelay: true }),
      access: yield* decodeAccess(row.access),
      linkedAt: DateTime.makeUnsafe(row.linked_at),
      // Its token predates link fencing, so the peer would not fence its work:
      // like an expired link, only a new pairing code brings it back.
      expiresAt: DateTime.makeUnsafe(row.fenced === 1 ? row.expires_at : row.linked_at),
      lastReachedAt: row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
      lastError: row.last_error,
    } satisfies PeerLink;
  }, Effect.catch(failStorage));

  const readRows = sql<PeerLinkRow>`
    SELECT * FROM peer_environment_links ORDER BY label, environment_id
  `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));

  const readRow = (environmentId: EnvironmentId) =>
    sql<PeerLinkRow>`
      SELECT * FROM peer_environment_links WHERE environment_id = ${environmentId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch(failStorage),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  /**
   * A refused sign-in. What a paired computer wrote is never repeated: it was just sent a pairing
   * code, and could have it end up in a log or on screen.
   */
  const signInRefused = (route: PeerRoute, theirs: string, ours: string) =>
    new PeerLinkError({
      reason: "pairing_rejected",
      message: route.device === null ? theirs : ours,
    });

  /** Signs in to the peer's `/mcp` with a pairing code: register, decide, exchange. */
  const signIn = Effect.fn("PeerLinks.signIn")(
    function* (
      route: PeerRoute,
      input: Pick<PeerLinkCreateInput, "access" | "pairingCode">,
      clientName: string,
    ) {
      const client = yield* clientFor(route);
      // Only the peer's own refusals are rejections. A dropped connection or
      // an answer this version cannot read is classified below.
      const registered = yield* client.mcpOAuth
        .register({
          payload: {
            client_name: clientName,
            redirect_uris: [LINK_REDIRECT_URI],
            software_id: MCP_PEER_LINK_SOFTWARE_ID,
          },
        })
        .pipe(
          // A plain Schema.Error has no tag to catch by.
          Effect.catchIf(Schema.is(AuthMcpRegistrationError), (error) =>
            Effect.fail(
              signInRefused(
                route,
                `The peer refused to register this environment: ${error.message}`,
                "The paired computer refused to register this environment.",
              ),
            ),
          ),
        );
      const verifier = Base64Url.encode(yield* random.randomBytes(32));
      const challenge = Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(Effect.orDie),
      );
      const state = Base64Url.encode(yield* random.randomBytes(16));
      const resource = `${route.url}/mcp`;
      const decided = yield* client.mcpOAuth
        .decision({
          headers: {},
          payload: {
            authorization: {
              response_type: "code",
              client_id: registered.client_id,
              redirect_uri: LINK_REDIRECT_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: Redacted.make(state),
              resource,
            },
            decision: { _tag: "pairing-code", access: input.access, code: input.pairingCode },
          },
        })
        .pipe(
          Effect.catchTags({
            AuthMcpApprovalError: (error) =>
              Effect.fail(
                signInRefused(
                  route,
                  error.message,
                  "The paired computer did not accept the pairing code. It may be used or expired, or made for another access level. Create a new one there.",
                ),
              ),
          }),
        );
      const redirect = URL.parse(decided.redirectTo);
      if (redirect === null) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${route.name} answered the sign-in with an address this version cannot read. Update both environments.`,
        });
      }
      const code = redirect.searchParams.get("code");
      if (code === null || redirect.searchParams.get("state") !== state) {
        const notApproved =
          "The peer did not approve the link. Check the pairing code and try again.";
        return yield* signInRefused(
          route,
          redirect.searchParams.get("error_description") ?? notApproved,
          notApproved,
        );
      }
      return yield* client.mcpOAuth
        .token({
          payload: {
            grant_type: "authorization_code",
            code: Redacted.make(code),
            redirect_uri: LINK_REDIRECT_URI,
            client_id: registered.client_id,
            code_verifier: Redacted.make(verifier),
            resource,
          },
        })
        .pipe(
          Effect.catchIf(Schema.is(AuthMcpTokenError), (error) =>
            Effect.fail(
              signInRefused(
                route,
                `The peer refused the sign-in: ${error.message}`,
                "The paired computer refused the sign-in. It may no longer let this one use it.",
              ),
            ),
          ),
        );
    },
    (effect, route) =>
      effect.pipe(
        // Endpoint errors are mapped above; what is left is the transport or an
        // answer this version cannot decode.
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "incompatible",
                message: `${route.name} answered in a shape this version does not understand. Update both environments.`,
                // Over the relay without the cause: it can hold what was sent or answered.
                ...(route.device === null ? { cause } : {}),
              }),
            ),
          HttpClientError: (cause) =>
            Effect.fail(
              cause.response?.status === 404
                ? new PeerLinkError({
                    reason: "incompatible",
                    message: `${route.name} answered, but that Quotient version cannot be linked to. Update it there.`,
                  })
                : new PeerLinkError({
                    reason: "unreachable",
                    message: `${route.name} stopped answering while linking.`,
                    ...(route.device === null ? { cause } : {}),
                  }),
            ),
        }),
      ),
  );

  /**
   * The addresses that answer as `environmentId`, in the order given, with
   * what the first one answered. Addresses this environment would not send
   * credentials to are skipped. Any paired computer can say it is this
   * environment, so a link that exists stays where it was made: one over the
   * encrypted link uses that same computer only, and one by address uses
   * addresses only, its own when none are given. Without a link, the one paired computer that says it is
   * this environment is used when no address answers. A failure says why for
   * each.
   */
  const answeringAs = Effect.fn("PeerLinks.answeringAs")(function* (
    urls: ReadonlyArray<string>,
    environmentId: EnvironmentId,
    name: string,
    bound: PeerLinkRow | undefined,
  ) {
    const device = bound?.device_address ?? null;
    const candidates =
      device !== null || !byAddress
        ? []
        : bound !== undefined && urls.length === 0
          ? yield* decodeUrls(bound.urls_json).pipe(Effect.catch(failStorage))
          : urls;
    const check = Effect.fnUntraced(function* (route: PeerRoute) {
      const descriptor = yield* probe(route);
      if (descriptor.environmentId !== environmentId) {
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: `${route.name} answered as another environment, ${descriptor.label}.`,
          answeredAs: descriptor.label,
        });
      }
      return { route, descriptor };
    });
    const ordinary = yield* Effect.forEach(
      candidates,
      (url) =>
        Effect.gen(function* () {
          const origin = yield* peerOrigin(url);
          // Loopback is this machine, where anything may answer as the one picked.
          if (isOwnLoopback(new URL(origin).hostname)) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} is this machine, not ${name}.`,
            });
          }
          return yield* check(addressRoute(origin));
        }).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    const relayed =
      bound === undefined
        ? ordinary.some(Result.isSuccess)
          ? Option.none()
          : yield* deviceRouteTo(environmentId)
        : yield* deviceRoute(device);
    const overLink = yield* Effect.forEach(Option.toArray(relayed), (route) =>
      check(route).pipe(Effect.result),
    );
    const checked = [...ordinary, ...overLink];
    const matching = checked.flatMap((result) =>
      Result.isSuccess(result) ? [result.success] : [],
    );
    const first = matching[0];
    if (first === undefined) {
      const failures = checked.flatMap((result) =>
        Result.isFailure(result) ? [result.failure] : [],
      );
      const answeredAs = failures.find((failure) => failure.answeredAs !== undefined)?.answeredAs;
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: [
          `This environment could not reach ${name}:`,
          ...(failures.length > 0
            ? failures.map((failure) => failure.message)
            : device !== null
              ? [
                  "the paired computer it is linked through is gone or does not let this one use it.",
                ]
              : byAddress
                ? ["it has no address, and is not a paired computer that lets this one use it."]
                : ["it is not a paired computer that lets this one use it.", RELAY_ONLY]),
          ...(bound === undefined
            ? []
            : [`It is already linked. To link it another way, forget that link first.`]),
        ].join(" "),
        ...(answeredAs === undefined ? {} : { answeredAs }),
      });
    }
    // Each address is kept once, even when two spellings share an origin.
    const origins = [
      ...new Set(matching.flatMap(({ route }) => (route.device === null ? [route.url] : []))),
    ];
    return { route: first.route, peer: first.descriptor, origins };
  });

  /** The peer at `url`, with every address checked for credentials first. */
  const answeringAt = Effect.fn("PeerLinks.answeringAt")(function* (urls: ReadonlyArray<string>) {
    const origins = yield* Effect.forEach(urls, peerOrigin);
    if (origins[0] === undefined) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: "Give the address of the environment to link to.",
      });
    }
    const route = addressRoute(origins[0]);
    return { route, peer: yield* probe(route), origins };
  });

  /**
   * Signs in to the peer that answered at `route` and stores the link. An automatic one gives way,
   * as `undefined`, to a link the user made and to their removal of one since the pairing. So does
   * any over the encrypted link to one that goes another way.
   */
  const linkThrough = Effect.fn("PeerLinks.linkThrough")(function* (
    route: PeerRoute,
    peer: ExecutionEnvironmentDescriptor,
    origins: ReadonlyArray<string>,
    input: Pick<PeerLinkCreateInput, "access" | "pairingCode">,
    automatic?: Pick<AutomaticPeerLinkInput, "pairedAt" | "replaces">,
  ) {
    const self = yield* environment.getDescriptor;
    if (peer.environmentId === self.environmentId) {
      return yield* new PeerLinkError({
        reason: "self",
        message: "That address is this environment.",
      });
    }
    if (!linkLimitsHold(peer)) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `${peer.label} runs a Quotient version that cannot keep a linked agent's limits. Update it, then link again.`,
      });
    }
    const issued = yield* signIn(route, input, `${LINK_CLIENT_NAME_PREFIX}${self.label}`);
    const now = yield* DateTime.now;
    const linked: PeerLink = {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: origins,
      ...(route.device === null ? {} : { overRelay: true }),
      access: input.access,
      linkedAt: now,
      expiresAt: DateTime.add(now, { seconds: issued.expires_in }),
      lastReachedAt: now,
      lastError: null,
    };
    // The token goes under a name of its own before the row points at it,
    // so the row and its token are replaced together.
    const secretName = yield* newSecretName;
    yield* secrets
      .set(secretName, new TextEncoder().encode(issued.access_token))
      .pipe(Effect.catch(failStorage));
    // A token no row names could never be removed.
    const stored = yield* Effect.gen(function* () {
      const urlsJson = yield* encodeUrls(origins).pipe(Effect.catch(failStorage));
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const previous = Option.fromNullishOr(
              (yield* sql<PeerLinkRow>`
                SELECT * FROM peer_environment_links WHERE environment_id = ${peer.environmentId}
              `)[0],
            );
            if (
              route.device !== null &&
              Option.exists(
                previous,
                (row) =>
                  row.device_address !== route.device && row.secret_name !== automatic?.replaces,
              )
            ) {
              return undefined;
            }
            if (automatic === undefined) {
              yield* sql`
                DELETE FROM peer_environment_link_removals
                WHERE environment_id = ${peer.environmentId}
              `;
            } else if (
              Option.exists(
                previous,
                (row) => row.automatic === 0 && row.secret_name !== automatic.replaces,
              ) ||
              (yield* wasRemovedSince(peer.environmentId, automatic.pairedAt))
            ) {
              return undefined;
            }
            yield* sql`
              INSERT INTO peer_environment_links (
                environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
                last_reached_at, last_error, fenced, device_address, automatic
              ) VALUES (
                ${linked.environmentId}, ${secretName}, ${linked.label}, ${urlsJson},
                ${linked.access}, ${DateTime.formatIso(linked.linkedAt)},
                ${DateTime.formatIso(linked.expiresAt)}, ${DateTime.formatIso(now)}, NULL, 1,
                ${route.device}, ${automatic === undefined ? 0 : 1}
              )
              ON CONFLICT (environment_id) DO UPDATE SET
                secret_name = excluded.secret_name,
                fenced = excluded.fenced,
                label = excluded.label,
                urls_json = excluded.urls_json,
                access = excluded.access,
                linked_at = excluded.linked_at,
                expires_at = excluded.expires_at,
                last_reached_at = excluded.last_reached_at,
                last_error = NULL,
                device_address = excluded.device_address,
                automatic = excluded.automatic
            `;
            return { previous };
          }),
        )
        .pipe(Effect.catch(failStorage));
    }).pipe(Effect.onError(() => secrets.remove(secretName).pipe(Effect.ignore)));
    if (stored === undefined) {
      yield* secrets.remove(secretName).pipe(Effect.ignore);
      yield* revokeAtPeer(peer.environmentId, [route], issued.access_token);
      return undefined;
    }
    // Linking again replaces the old token and ends its session there, as unlinking does.
    // A racing link may leave its own behind; it is unused either way.
    const { previous } = stored;
    if (Option.isSome(previous) && previous.value.secret_name !== secretName) {
      yield* endStored(previous.value).pipe(Effect.ignore);
    }
    return linked;
  });

  const listeners = new Set<() => void>();
  const changedByUser = () => {
    for (const listener of [...listeners]) listener();
  };

  const linkWith = Effect.fn("PeerLinks.link")(function* (
    input: PeerLinkCreateInput,
    keepLinked: boolean,
  ) {
    if (disabled !== undefined) {
      return yield* new PeerLinkError({ reason: "disabled", message: disabled });
    }
    if (!byAddress && input.expectedEnvironmentId === undefined) {
      return yield* new PeerLinkError({ reason: "incompatible", message: RELAY_ONLY });
    }
    const urls = [...(input.url === undefined ? [] : [input.url]), ...(input.alternateUrls ?? [])];
    // The user picked a machine: link through the addresses that answer as
    // it, so one that now answers as another never receives the pairing code.
    const { route, peer, origins } =
      input.expectedEnvironmentId === undefined
        ? yield* answeringAt(urls)
        : yield* answeringAs(
            urls,
            input.expectedEnvironmentId,
            input.expectedLabel ?? input.expectedEnvironmentId,
            Option.getOrUndefined(yield* readRow(input.expectedEnvironmentId)),
          );
    const row = yield* readRow(peer.environmentId);
    const stored = Option.isSome(row) ? yield* toLink(row.value) : undefined;
    const current =
      stored !== undefined && DateTime.isGreaterThan(stored.expiresAt, yield* DateTime.now)
        ? stored
        : undefined;
    if (keepLinked && current !== undefined) return { link: current, alreadyLinked: true };
    // Anything can answer as a linked machine, so an address alone renews its
    // link only where the link already reaches it, and never moves it.
    if (
      input.expectedEnvironmentId === undefined &&
      current !== undefined &&
      !current.urls.includes(route.url)
    ) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${route.url} answers as ${current.label}, which is already linked at another address. If ${current.label} moved, forget that link first.`,
      });
    }
    const linked = yield* linkThrough(route, peer, origins, input);
    if (linked === undefined) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${peer.label} was linked another way at the same time. Try again.`,
      });
    }
    return { link: linked, alreadyLinked: false };
  });

  const link: PeerLinks["Service"]["link"] = (input) =>
    linkWith(input, false).pipe(
      Effect.map((result) => result.link),
      Effect.tap(() => Effect.sync(changedByUser)),
    );
  const linkUnlessLinked: PeerLinks["Service"]["linkUnlessLinked"] = (input) =>
    linkWith(input, true).pipe(Effect.tap(() => Effect.sync(changedByUser)));

  /** A peer's label follows its machine name, so the link takes the one its own address answers with. */
  const withLabel = (link: PeerLink, label: string) =>
    label === link.label
      ? Effect.succeed(link)
      : sql`
          UPDATE peer_environment_links SET label = ${label}
          WHERE environment_id = ${link.environmentId}
        `.pipe(Effect.ignoreCause({ log: true }), Effect.as({ ...link, label }));

  const statusOf = Effect.fn("PeerLinks.statusOf")(function* (
    link: PeerLink,
    deviceAddress: string | null,
    now: DateTime.Utc,
  ): Effect.fn.Return<PeerLinkSummary> {
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, now)) return { ...link, status: "expired" };
    const routes = yield* routesOf(link.urls, deviceAddress);
    // A race over no addresses never settles.
    if (routes.length === 0) return { ...link, status: "unreachable" };
    const answered = yield* Effect.raceAll(
      routes.map((route) =>
        answersAs(route, link.environmentId).pipe(Effect.flatMap(Effect.fromOption)),
      ),
    ).pipe(Effect.timeoutOption(LIST_PROBE_TIMEOUT), Effect.orElseSucceed(Option.none));
    if (Option.isNone(answered)) return { ...link, status: "unreachable" };
    return { ...(yield* withLabel(link, answered.value.label)), status: "reachable" };
  });

  const list: PeerLinks["Service"]["list"] = Effect.gen(function* () {
    const rows = yield* readRows;
    const now = yield* DateTime.now;
    if (disabled !== undefined) {
      return (yield* Effect.forEach(rows, toLink)).map((link) => ({
        ...link,
        status: DateTime.isLessThanOrEqualTo(link.expiresAt, now) ? "expired" : "unreachable",
        lastError: disabled,
      }));
    }
    return yield* Effect.forEach(
      rows,
      (row) => toLink(row).pipe(Effect.flatMap((link) => statusOf(link, row.device_address, now))),
      { concurrency: "unbounded" },
    );
  });

  const names: PeerLinks["Service"]["names"] = Effect.gen(function* () {
    const links = yield* Effect.forEach(yield* readRows, toLink);
    const now = yield* DateTime.now;
    return links.flatMap((link) =>
      DateTime.isGreaterThan(link.expiresAt, now)
        ? [{ environmentId: link.environmentId, label: link.label }]
        : [],
    );
  });

  const get: PeerLinks["Service"]["get"] = (environmentId) =>
    readRow(environmentId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (row) => Effect.asSome(toLink(row)),
        }),
      ),
    );

  /** Best effort: a peer that is gone or too old to revoke lets its session expire instead. */
  const revokeAtPeer = Effect.fn("PeerLinks.revokeAtPeer")(
    function* (environmentId: EnvironmentId, routes: ReadonlyArray<PeerRoute>, token: string) {
      // A race over no addresses never settles.
      if (routes.length === 0) return false;
      yield* Effect.raceAll(
        routes.map((route) =>
          // An address can change hands after linking; only the linked peer may see the token.
          answersAs(route, environmentId).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.andThen(clientFor(route)),
            Effect.flatMap((client) =>
              client.mcpOAuth
                .revoke({ payload: { token: Redacted.make(token) } })
                .pipe(Effect.timeout(probeTimeout(route.url))),
            ),
          ),
        ),
      );
      return true;
    },
    // Without the cause, which can hold the token.
    Effect.catchCause(() =>
      Effect.logDebug("The unlinked peer did not revoke the link's session").pipe(
        Effect.as(false),
      ),
    ),
  );

  type EndedRow = Pick<
    PeerLinkRow,
    "environment_id" | "secret_name" | "urls_json" | "device_address"
  >;

  /** Removes the token of a row that is gone or replaced, then asks the peer to end its session. */
  const endStored = Effect.fn("PeerLinks.endStored")(function* (row: EndedRow) {
    // Unreadable only skips the revocation; the secret is still removed below.
    const token = yield* secrets
      .get(row.secret_name)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not read the unlinked peer's token", { cause }).pipe(
            Effect.as(Option.none()),
          ),
        ),
      );
    yield* secrets.remove(row.secret_name).pipe(Effect.catch(failStorage));
    if (Option.isNone(token)) return false;
    const urls = yield* decodeUrls(row.urls_json).pipe(Effect.orElseSucceed(() => []));
    return yield* revokeAtPeer(
      EnvironmentId.make(row.environment_id),
      yield* routesOf(urls, row.device_address),
      new TextDecoder().decode(token.value),
    );
  });

  const unlink: PeerLinks["Service"]["unlink"] = Effect.fn("PeerLinks.unlink")(
    function* (environmentId) {
      const now = yield* Clock.currentTimeMillis;
      const deleted = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<EndedRow>`
              DELETE FROM peer_environment_links WHERE environment_id = ${environmentId}
              RETURNING environment_id, secret_name, urls_json, device_address
            `;
            if (rows.length > 0) {
              yield* sql`
                INSERT INTO peer_environment_link_removals (environment_id, removed_at)
                VALUES (${environmentId}, ${now})
                ON CONFLICT (environment_id) DO UPDATE SET removed_at = excluded.removed_at
              `;
            }
            return rows;
          }),
        )
        .pipe(Effect.catch(failStorage));
      changedByUser();
      let endedThere = false;
      for (const row of deleted) endedThere = yield* endStored(row);
      return { removed: deleted.length > 0, endedThere };
    },
  );

  const wasRemovedSince = (environmentId: EnvironmentId, since: number) =>
    sql<{ readonly removed_at: number }>`
      SELECT removed_at FROM peer_environment_link_removals
      WHERE environment_id = ${environmentId} AND removed_at >= ${since}
    `.pipe(Effect.map((rows) => rows.length > 0));

  const automatic: PeerLinks["Service"]["automatic"] = {
    stored: Effect.gen(function* () {
      const rows = yield* readRows;
      const now = yield* DateTime.now;
      return yield* Effect.forEach(rows, (row) =>
        toLink(row).pipe(
          Effect.map((link) => ({
            environmentId: link.environmentId,
            deviceAddress: row.device_address,
            automatic: row.automatic === 1,
            expired: DateTime.isLessThanOrEqualTo(link.expiresAt, now),
            linkId: row.secret_name,
          })),
        ),
      );
    }),
    removedSince: (environmentId, since) =>
      wasRemovedSince(environmentId, since).pipe(Effect.catch(failStorage)),
    observe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refused: Effect.fn("PeerLinks.automatic.refused")(function* (environmentId) {
      const { httpClient: relayed, link, token, url } = yield* resolve(environmentId);
      // `/mcp` checks the session before it reads what is asked, so this asks for nothing.
      const { status } = yield* (relayed ?? peerHttpClient)
        .execute(
          HttpClientRequest.post(`${url}/mcp`).pipe(
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
            HttpClientRequest.setBody(HttpBody.jsonUnsafe({})),
          ),
        )
        .pipe(
          Effect.timeout(probeTimeout(url)),
          Effect.scoped,
          // Without the cause, which can hold the token.
          Effect.mapError(
            () =>
              new PeerLinkError({
                reason: "unreachable",
                message: `${link.label} did not answer over its link.`,
              }),
          ),
        );
      return status === 401;
    }),
    link: Effect.fn("PeerLinks.automatic.link")(function* (input) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const route = yield* deviceRoute(input.deviceAddress);
      const answered = Option.isNone(route)
        ? Option.none()
        : yield* answersAs(route.value, input.environmentId);
      if (Option.isNone(route) || Option.isNone(answered)) {
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: "The paired computer did not answer as the environment it said it is.",
        });
      }
      const linked = yield* linkThrough(route.value, answered.value, [], input, input);
      return linked !== undefined;
    }),
    drop: Effect.fn("PeerLinks.automatic.drop")(function* (environmentId, deviceAddress) {
      const deleted = yield* sql<EndedRow>`
        DELETE FROM peer_environment_links
        WHERE environment_id = ${environmentId} AND device_address = ${deviceAddress}
          AND automatic = 1
        RETURNING environment_id, secret_name, urls_json, device_address
      `.pipe(Effect.catch(failStorage));
      for (const row of deleted) yield* endStored(row);
    }),
  };

  const resolve: PeerLinks["Service"]["resolve"] = Effect.fn("PeerLinks.resolve")(
    function* (environmentId) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const notLinked = new PeerLinkError({
        reason: "unknown_link",
        message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
      });
      let row = yield* readRow(environmentId);
      if (Option.isNone(row)) return yield* notLinked;
      let link = yield* toLink(row.value);
      let stored: Option.Option<Uint8Array> = Option.none();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
          return yield* new PeerLinkError({
            reason: "expired",
            message: `The link to ${link.label} expired. Link it again with a new pairing code from ${link.label}.`,
          });
        }
        stored = yield* secrets.get(row.value.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(stored)) break;
        const latest = yield* readRow(environmentId);
        // An unlink between the two reads removes the row before its secret.
        if (Option.isNone(latest)) return yield* notLinked;
        // A concurrent link renewal rotates the secret_name and removes the previous secret.
        if (latest.value.secret_name !== row.value.secret_name) {
          row = latest;
          link = yield* toLink(row.value);
          continue;
        }
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      if (Option.isNone(stored)) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      // The token goes only to an address that still answers as this peer,
      // so one that now answers as another machine never receives it. The
      // addresses race, so a silent one never delays one that answers.
      const routes = yield* routesOf(link.urls, row.value.device_address);
      const answered =
        routes.length === 0
          ? Option.none()
          : yield* Effect.raceAll(
              routes.map((route) =>
                answersAs(route, environmentId).pipe(
                  Effect.flatMap(Effect.fromOption),
                  Effect.map((peer) => ({ route, peer })),
                ),
              ),
            ).pipe(Effect.option);
      if (Option.isNone(answered)) {
        const where = [
          ...(link.urls.length === 0 ? [] : [`at ${link.urls.join(", ")}`]),
          ...(link.overRelay === true ? ["over the encrypted relay"] : []),
        ];
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: `${[link.label, "did not answer", ...where].join(" ")}.`,
        });
      }
      const { route, peer } = answered.value;
      // A link made before the peer had to fence linked work, or a peer moved
      // back to such a version, would carry work past those limits.
      if (!linkLimitsHold(peer)) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${link.label} runs a Quotient version that cannot keep a linked agent's limits. Update it, then link again.`,
        });
      }
      return {
        link: yield* withLabel(link, peer.label),
        url: route.url,
        token: new TextDecoder().decode(stored.value),
        capabilities: peer.capabilities,
        ...(route.device === null ? {} : { httpClient: route.httpClient }),
      };
    },
  );

  const recordOutcome: PeerLinks["Service"]["recordOutcome"] = (environmentId, outcome) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        outcome.error === null
          ? sql`
              UPDATE peer_environment_links
              SET last_reached_at = ${DateTime.formatIso(now)}, last_error = NULL
              WHERE environment_id = ${environmentId}
            `
          : sql`
              UPDATE peer_environment_links SET last_error = ${outcome.error}
              WHERE environment_id = ${environmentId}
            `,
      ),
      Effect.asVoid,
      Effect.ignoreCause({ log: true }),
    );

  const recordExpiry: PeerLinks["Service"]["recordExpiry"] = (environmentId, expiresAt) =>
    sql`
      UPDATE peer_environment_links SET expires_at = ${DateTime.formatIso(expiresAt)}
      WHERE environment_id = ${environmentId} AND expires_at < ${DateTime.formatIso(expiresAt)}
    `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));

  return PeerLinks.of({
    disabled,
    link,
    linkUnlessLinked,
    list,
    names,
    get,
    unlink,
    resolve,
    recordOutcome,
    recordExpiry,
    automatic,
  });
});

export const layer = Layer.effect(PeerLinks, make);
