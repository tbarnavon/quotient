import { describe, expect, it } from "vite-plus/test";

import { androidStringNames, missingTranslations } from "./i18n-check.ts";

describe("missingTranslations", () => {
  const english = { a: "Save", b: "Page", c: ["Notes for ", ["name"]], d: "Cancel" };

  it("names texts a catalog lacks or leaves in English", () => {
    const french = { a: "Enregistrer", b: "Page", c: ["Notes for ", ["name"]] };
    expect(missingTranslations(english, french, "fr", {})).toEqual([
      "Page",
      '["Notes for ",["name"]]',
      "Cancel",
    ]);
  });

  it("accepts the listed words, only for the listed languages", () => {
    const same = { Page: ["fr"], Cancel: "*" } as const;
    const catalog = { a: "Guardar", b: "Page", c: ["Notas de ", ["name"]], d: "Cancel" };
    expect(missingTranslations(english, catalog, "fr", same)).toEqual([]);
    expect(missingTranslations(english, catalog, "es", same)).toEqual(["Page"]);
  });

  it("does not accept an absent or empty translation of a listed word", () => {
    expect(missingTranslations({ a: "Save" }, {}, "fr", { Save: "*" })).toEqual(["Save"]);
    expect(missingTranslations({ a: "Save" }, { a: "" }, "fr", { Save: "*" })).toEqual(["Save"]);
  });
});

describe("androidStringNames", () => {
  it("leaves out strings that are never translated", () => {
    const xml = `<resources>
      <string name="title" translatable="false">Quotient</string>
      <string name="allow">Allow</string>
      <plurals name="runs"><item quantity="one">%d run</item></plurals>
    </resources>`;
    expect(androidStringNames(xml)).toEqual(["allow", "runs"]);
  });
});
