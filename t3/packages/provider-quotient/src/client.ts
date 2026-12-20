import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { QuotientSettings } from "./settings.ts";

export const quotientClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("quotient"),
  label: "Quotient",
  settingsSchema: QuotientSettings,
  hasDefaultInstance: false,
});
