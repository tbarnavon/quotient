import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { QuotientNativeProviders, QuotientNativeSettings, QuotientSettings } from "./settings.ts";

export const quotientClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("quotient"),
  label: "Quotient",
  settingsSchema: QuotientSettings,
  hasDefaultInstance: false,
});

export const quotientNativeClients = QuotientNativeProviders.map(({ driverKind, label }) =>
  defineProviderClient({
    driverKind,
    label,
    settingsSchema: QuotientNativeSettings,
    hasDefaultInstance: false,
  }),
);
