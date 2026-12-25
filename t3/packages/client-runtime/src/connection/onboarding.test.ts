import {
  AuthAccessTokenType,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import type { BearerConnectionRegistration } from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { ConnectionBlockedError } from "./model.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";

const ENVIRONMENT_ID = EnvironmentId.make("desk");
const encodeDescriptor = Schema.encodeSync(Schema.fromJsonString(ExecutionEnvironmentDescriptor));

/** A computer that is saved already, so any address it does not know is refused. */
function harness(options: { readonly saved?: boolean; readonly renewal?: boolean } = {}) {
  const redeemed: Array<string> = [];
  /** Each redeemed code's URL, and whether it carried a DPoP proof. */
  const exchanges: Array<{ readonly url: string; readonly dpop: boolean }> = [];
  const registered: Array<{
    readonly registration: BearerConnectionRegistration;
    readonly options: unknown;
  }> = [];
  const http = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const json = (body: string) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(body, { headers: { "content-type": "application/json" } }),
        );
      if (url.pathname.endsWith("/oauth/token")) {
        redeemed.push(url.origin);
        const dpop = request.headers["dpop"] !== undefined;
        exchanges.push({ url: url.toString(), dpop });
        return json(
          JSON.stringify({
            access_token: "token",
            issued_token_type: AuthAccessTokenType,
            token_type: dpop ? "DPoP" : "Bearer",
            expires_in: 3600,
            scope: "orchestration:read",
          }),
        );
      }
      return json(
        encodeDescriptor({
          environmentId: ENVIRONMENT_ID,
          label: "Desk",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.1.16",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: {
            repositoryIdentity: true,
            ...(options.renewal === true ? { accessTokenRenewal: true } : {}),
          },
        }),
      );
    }),
  );
  const registry = {
    assertKnownAddress: () =>
      options.saved === false
        ? Effect.void
        : Effect.fail(
            new ConnectionBlockedError({
              reason: "configuration",
              detail: "which is already saved",
            }),
          ),
    register: (registration: BearerConnectionRegistration, options: unknown) =>
      Effect.sync(() => {
        registered.push({ registration, options });
        return true;
      }),
    setCompatibility: () => Effect.void,
    setEnabled: () => Effect.void,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
  const layer = ConnectionOnboarding.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
        Layer.succeed(ClientCapabilities.ClientPresentation, {
          metadata: { label: "Pixel", deviceType: "mobile" },
        }),
        Layer.succeed(
          ClientCapabilities.SshEnvironmentGateway,
          {} as ClientCapabilities.SshEnvironmentGateway["Service"],
        ),
        Layer.succeed(
          ConnectionCredentialStore.ConnectionCredentialStore,
          {} as ConnectionCredentialStore.ConnectionCredentialStore["Service"],
        ),
      ),
    ),
  );
  const pair = (input: Partial<ConnectionOnboarding.PairingConnectionInput>) =>
    Effect.gen(function* () {
      const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
      return yield* onboarding.registerPairing({
        ...(input.host === undefined ? { pairingUrl: "http://127.0.0.1:41234/#token=code" } : {}),
        ...input,
      });
    }).pipe(Effect.provide(layer));
  return { pair, redeemed, registered, exchanges };
}

describe("pairing a computer that is already saved", () => {
  it.effect("adds the encrypted link as a route once the user agrees", () =>
    Effect.gen(function* () {
      const { pair, redeemed, registered } = harness();
      const asked: Array<string> = [];
      yield* pair({
        link: "peer-1",
        confirmKnown: async ({ label }) => {
          // The one-time code is not spent before the answer.
          expect(redeemed).toEqual([]);
          asked.push(label);
          return true;
        },
      });
      expect(asked).toEqual(["Desk"]);
      expect(redeemed).toHaveLength(1);
      expect(registered).toHaveLength(1);
      expect(registered[0]!.options).toEqual({ knownAddressOnly: false });
      expect(registered[0]!.registration.profile.link).toBe("peer-1");
      expect(registered[0]!.registration.target.connectionId).toBe("bearer:desk:link:peer-1");
    }),
  );

  it.effect("keeps the code unspent when the user declines", () =>
    Effect.gen(function* () {
      const { pair, redeemed, registered } = harness();
      const error = yield* pair({ link: "peer-1", confirmKnown: async () => false }).pipe(
        Effect.flip,
      );
      expect(error.message).toContain("Pairing cancelled");
      expect(redeemed).toEqual([]);
      expect(registered).toEqual([]);
    }),
  );

  it.effect("still refuses a plain address without asking", () =>
    Effect.gen(function* () {
      const { pair, redeemed } = harness();
      let asked = false;
      const error = yield* pair({
        confirmKnown: async () => {
          asked = true;
          return true;
        },
      }).pipe(Effect.flip);
      expect(error.message).toContain("already saved");
      expect(asked).toBe(false);
      expect(redeemed).toEqual([]);
    }),
  );
});

const signer = Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
  thumbprint: Effect.succeed("thumb"),
  createProof: () => Effect.succeed("proof"),
});

describe("pairing a computer through another server's path", () => {
  it.effect("redeems the code under the path with a bearer token, and saves no secret", () =>
    Effect.gen(function* () {
      const { pair, registered, exchanges } = harness({ saved: false, renewal: true });
      yield* pair({
        host: "http://127.0.0.1:3773/device-link/s3cret/",
        pairingCode: "code",
        link: "peer-1",
        savedHttpBaseUrl: "http://127.0.0.1:3773/device-link/",
      }).pipe(Effect.provide(signer));
      expect(exchanges).toEqual([
        { url: "http://127.0.0.1:3773/device-link/s3cret/oauth/token", dpop: false },
      ]);
      const profile = registered[0]!.registration.profile;
      expect(profile.link).toBe("peer-1");
      expect(profile.httpBaseUrl).toBe("http://127.0.0.1:3773/device-link/");
      expect(profile.wsBaseUrl).toBe("ws://127.0.0.1:3773/device-link/");
      expect(JSON.stringify(registered)).not.toContain("s3cret");
      expect(registered[0]!.registration.credential._tag).toBe("BearerConnectionCredential");
    }),
  );

  it.effect("keeps DPoP for a phone's loopback link, which has no path", () =>
    Effect.gen(function* () {
      const { pair, registered, exchanges } = harness({ saved: false, renewal: true });
      yield* pair({ link: "peer-1" }).pipe(Effect.provide(signer));
      expect(exchanges).toEqual([{ url: "http://127.0.0.1:41234/oauth/token", dpop: true }]);
      expect(registered[0]!.registration.profile.httpBaseUrl).toBe("http://127.0.0.1:41234/");
      expect(registered[0]!.registration.credential._tag).toBe("DpopConnectionCredential");
    }),
  );
});
