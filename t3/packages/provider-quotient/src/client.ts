import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { QuotientNativeProviders, QuotientNativeSettings, QuotientSettings } from "./settings.ts";
import { kimiIcon, qoderIcon } from "./nativeProviderIcons.ts";

export const quotientClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("quotient"),
  label: "Quotient",
  settingsSchema: QuotientSettings,
  hasDefaultInstance: false,
});

const appearance = {
  claude: { colors: { light: "#d97757", dark: "#d97757" } },
  codex: { colors: { light: "#3c3c43", dark: "#e6e6e6" } },
  qoder: { colors: qoderIcon.fill, icon: qoderIcon },
  kimi: { colors: kimiIcon.fill, icon: kimiIcon },
};

const presentations = QuotientNativeProviders.map((entry) => ({
  ...entry,
  ...appearance[entry.provider],
}));

export function quotientProviderAppearance(provider: string) {
  return presentations.find(
    (entry) => entry.provider === provider || entry.driverKind === provider,
  );
}

export const quotientNativeClients = presentations.map((entry) =>
  defineProviderClient({
    driverKind: entry.driverKind,
    label: entry.label,
    ...("icon" in entry ? { icon: entry.icon } : {}),
    settingsSchema: QuotientNativeSettings,
    hasDefaultInstance: false,
  }),
);
