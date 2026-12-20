import { makeProviderSettingsSchema, ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const path = Schema.String.pipe(
  Schema.withDecodingDefault(Effect.succeed("")),
  Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
);

export const QuotientSettings = makeProviderSettingsSchema({
  connectionFile: path,
  cliPath: path,
  nodePath: path,
});
export type QuotientSettings = typeof QuotientSettings.Type;

export const QuotientNativeSettings = makeProviderSettingsSchema({
  model: Schema.String.check(Schema.isPattern(/^(?:[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99})?$/)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "Native model ID",
      description:
        "Optional. Leave empty to use the provider’s configured models or its default model.",
    }),
  ),
});
export type QuotientNativeSettings = typeof QuotientNativeSettings.Type;

export const QuotientNativeProviders = [
  { provider: "claude", driverKind: ProviderDriverKind.make("quotientClaude"), label: "Claude" },
  { provider: "codex", driverKind: ProviderDriverKind.make("quotientCodex"), label: "Codex" },
  { provider: "qoder", driverKind: ProviderDriverKind.make("quotientQoder"), label: "Qoder" },
  { provider: "kimi", driverKind: ProviderDriverKind.make("quotientKimi"), label: "Kimi" },
] as const;
export type QuotientNativeProvider = (typeof QuotientNativeProviders)[number];
