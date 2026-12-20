import { makeProviderSettingsSchema } from "@t3tools/contracts";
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
