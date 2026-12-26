#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when an app text has no translation in one of the languages, or when a committed GT catalog drifts
// from the source, and names the texts. Needs no GT credentials or network.
//
// A text counts as untranslated when a catalog lacks it, or holds the English one (`gt generate` fills new
// texts in with English). Words that really are the same in a language (names, formats, "Page" in French)
// are listed in i18n-same-as-english.json.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
export const LOCALES = ["de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"];
const ANDROID_RES = "apps/mobile/modules/t3-agent-notifications/android/src/main/res";

type Catalog = Readonly<Record<string, unknown>>;
/** English text to the languages it is also right in, or "*" for all of them. */
export type SameAsEnglish = Readonly<Record<string, "*" | ReadonlyArray<string>>>;

const text = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

export function missingTranslations(
  english: Catalog,
  translated: Catalog,
  locale: string,
  same: SameAsEnglish,
): ReadonlyArray<string> {
  return Object.entries(english).flatMap(([key, value]) => {
    const source = text(value);
    const found = translated[key];
    if (found === undefined || found === "") return [source];
    if (text(found) !== source) return [];
    const accepted = Object.hasOwn(same, source) ? same[source] : undefined;
    return accepted === "*" || accepted?.includes(locale) ? [] : [source];
  });
}

/** Names of the strings in an Android resource file, leaving out those never translated. */
export const androidStringNames = (xml: string) =>
  [...xml.matchAll(/<(?:string|plurals|string-array)\s([^>]*)>/g)]
    .filter(([, attributes]) => !attributes?.includes('translatable="false"'))
    .map(([, attributes]) => /name="([^"]+)"/.exec(attributes ?? "")?.[1] ?? "");

const readJson = <T>(path: string): T => JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;

function gt(cwd: string, ...args: ReadonlyArray<string>) {
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  return NodeChildProcess.spawnSync(process.execPath, ["node_modules/gt/bin/main.js", ...args], {
    cwd,
    encoding: "utf8",
  });
}

/** What `gt generate` would write as en.json, without touching the committed catalogs. */
function sourceCatalog(cwd: string): Catalog | undefined {
  const output = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "i18n-check-"));
  const config = NodePath.join(cwd, ".i18n-check.gt.config.json");
  try {
    const committed = readJson<Record<string, unknown>>(NodePath.join(cwd, "gt.config.json"));
    NodeFS.writeFileSync(
      config,
      JSON.stringify({
        ...committed,
        files: { gt: { output: NodePath.relative(cwd, NodePath.join(output, "[locale].json")) } },
      }),
    );
    if (gt(cwd, "generate", "--config", NodePath.basename(config)).status !== 0) return undefined;
    return readJson<Catalog>(NodePath.join(output, "en.json"));
  } finally {
    NodeFS.rmSync(config, { force: true });
    NodeFS.rmSync(output, { recursive: true, force: true });
  }
}

/** Every problem found under `root`, ready to print. */
export function checkTranslations(root: string): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const list = (title: string, texts: ReadonlyArray<string>) => {
    if (texts.length > 0)
      problems.push(`${title} (${texts.length}):\n${texts.map((t) => `  ${JSON.stringify(t)}`).join("\n")}`);
  };
  const same = readJson<SameAsEnglish>(NodePath.join(root, "scripts/i18n-same-as-english.json"));

  for (const app of APPS) {
    const cwd = NodePath.join(root, app);
    const catalog = (locale: string) =>
      NodePath.join(cwd, "src/i18n/translations", `${locale}.json`);
    const english = readJson<Catalog>(catalog("en"));
    for (const locale of LOCALES) {
      if (!NodeFS.existsSync(catalog(locale))) {
        problems.push(`${app}: there is no ${locale} catalog`);
        continue;
      }
      list(
        `${app}: no ${locale} translation`,
        missingTranslations(english, readJson(catalog(locale)), locale, same),
      );
    }

    if (!NodeFS.existsSync(NodePath.join(cwd, "node_modules/gt/bin/main.js"))) {
      problems.push(`${app}: GT CLI is missing. Install this app's dependencies first.`);
      continue;
    }
    const drift = gt(cwd, "generate", "--check");
    if (drift.status === 0) continue;
    problems.push(
      `${app}: catalogs are out of date with the source. Run \`pnpm --dir t3/${app} run i18n:generate\`, then translate what it adds.\n${drift.error?.message ?? `${drift.stdout}${drift.stderr}`}`,
    );
    const source = sourceCatalog(cwd);
    if (source) {
      const only = (from: Catalog, other: Catalog) =>
        Object.keys(from)
          .filter((key) => !(key in other))
          .map((key) => text(from[key]));
      list(`${app}: new in the source, in no catalog yet`, only(source, english));
      list(`${app}: in the catalogs, no longer in the source`, only(english, source));
    }
  }

  const resources = (folder: string) => {
    const directory = NodePath.join(root, ANDROID_RES, folder);
    if (!NodeFS.existsSync(directory)) return [];
    return NodeFS.readdirSync(directory)
      .filter((file) => file.endsWith(".xml"))
      .flatMap((file) => androidStringNames(NodeFS.readFileSync(NodePath.join(directory, file), "utf8")));
  };
  const native = resources("values");
  for (const locale of LOCALES) {
    const translated = new Set(resources(`values-${locale === "pt-BR" ? "pt-rBR" : locale}`));
    list(
      `Android notifications: no ${locale} translation`,
      native.filter((name) => !translated.has(name)),
    );
  }
  return problems;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const problems = checkTranslations(NodePath.resolve(import.meta.dirname, ".."));
  if (problems.length > 0) {
    console.error(problems.join("\n\n"));
    console.error(
      '\nA text that is rightly the same as in English goes in t3/scripts/i18n-same-as-english.json, as "the text": ["de", ...] or "*".',
    );
    process.exitCode = 1;
  } else {
    console.log(`Every text in ${APPS.join(", ")} is translated and the catalogs match the source.`);
  }
}
