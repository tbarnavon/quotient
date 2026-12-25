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
import type { BearerConnectionRegistration } from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { ConnectionBlockedError } from "./model.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";

const ENVIRONMENT_ID = EnvironmentId.make("desk");
const encodeDescriptor = Schema.encodeSync(Schema.fromJsonString(ExecutionEnvironmentDescriptor));

/** A computer that is saved already, so any address it does not know is refused. */
function harness() {
  const redeemed: Array<string> = [];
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
      if (url.pathname === "/oauth/token") {
        redeemed.push(url.origin);
        return json(
          JSON.stringify({
            access_token: "token",
            issued_token_type: AuthAccessTokenType,
            token_type: "Bearer",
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
          capabilities: { repositoryIdentity: true },
        }),
      );
    }),
  );
  const registry = {
    assertKnownAddress: () =>
      Effect.fail(
        new ConnectionBlockedError({ reason: "configuration", detail: "which is already saved" }),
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
        pairingUrl: "http://127.0.0.1:41234/#token=code",
        ...input,
      });
    }).pipe(Effect.provide(layer));
  return { pair, redeemed, registered };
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
