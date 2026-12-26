import { QUOTIENT_RELEASES_PAGE_URL } from "@t3tools/shared/cliRelease";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { appUpdate } from "../../../modules/t3-app-update";

export interface AppUpdateClient {
  readonly isEnabled: boolean;
  readonly checkForUpdateAsync: () => Promise<{
    readonly isAvailable: boolean;
    readonly isRollBackToEmbedded: boolean;
  }>;
  readonly fetchUpdateAsync: () => Promise<{
    readonly isNew: boolean;
    readonly isRollBackToEmbedded: boolean;
  }>;
  readonly reloadAsync: () => Promise<void>;
  /** False keeps a check nobody asked for from downloading. Absent means it may. */
  readonly canDownloadAutomatically?: () => boolean;
  /** Whether installing needs no answer from the user, so it can happen in the background. */
  readonly installsSilently: () => boolean;
}

/** Release: published GitHub releases. Preview: the newest successful build of the main branch. */
export type AppUpdateChannel = "release" | "preview";

export const isAppUpdateChannel = (value: unknown): value is AppUpdateChannel =>
  value === "release" || value === "preview";

/** The channel this APK was published on; undefined in builds that were not published, such as a pull request's. */
export const builtUpdateChannel = ((): AppUpdateChannel | undefined => {
  const channel: unknown = Constants.expoConfig?.extra?.updateChannel;
  return isAppUpdateChannel(channel) ? channel : undefined;
})();

const MANIFEST = "quotient-android.json";
const manifestUrl = (channel: AppUpdateChannel) =>
  channel === "release"
    ? `${QUOTIENT_RELEASES_PAGE_URL}/latest/download/${MANIFEST}`
    : `${QUOTIENT_RELEASES_PAGE_URL}/download/update-feed/${MANIFEST}`;

/** Written by scripts/release.mjs. */
const Manifest = Schema.Struct({
  tag: Schema.String.check(Schema.isPattern(/^v[0-9A-Za-z.-]+$/)),
  versionCode: Schema.Int,
  file: Schema.String.check(Schema.isPattern(/^[0-9A-Za-z][0-9A-Za-z._-]*\.apk$/)),
  size: Schema.Int.check(Schema.isGreaterThan(0)),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
const decodeManifest = Schema.decodeUnknownOption(Manifest);

export interface ApkUpdateDependencies {
  readonly native: Pick<
    NonNullable<typeof appUpdate>,
    "canInstallSilently" | "isNetworkMetered" | "download" | "install"
  > | null;
  readonly published: boolean;
  readonly installedVersionCode: number;
  readonly channel: () => Promise<AppUpdateChannel>;
  readonly fetch: typeof fetch;
}

/** Finds, downloads and installs Quotient's APKs behind the interface of Expo's own updates. */
export function createApkUpdateClient(dependencies: ApkUpdateDependencies): AppUpdateClient {
  const { native } = dependencies;
  let offered: typeof Manifest.Type | undefined;
  let offeredBy: AppUpdateChannel | undefined;
  return {
    isEnabled: native !== null && dependencies.published,
    checkForUpdateAsync: async () => {
      offered = undefined;
      offeredBy = await dependencies.channel();
      const response = await dependencies.fetch(manifestUrl(offeredBy), { cache: "no-store" });
      // Nothing was published on this channel yet, or a new release is still waiting for its files.
      if (response.status !== 404) {
        if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
        const manifest = Option.getOrUndefined(decodeManifest(await response.json()));
        if (!manifest) throw new Error("The update information is not valid");
        // Android refuses older builds, so a changed channel waits for its first newer one.
        if (manifest.versionCode > dependencies.installedVersionCode) offered = manifest;
      }
      return { isAvailable: offered !== undefined, isRollBackToEmbedded: false };
    },
    // About 50 MB: on mobile data it waits for Wi-Fi or a tap on "Check for updates".
    canDownloadAutomatically: () => native?.isNetworkMetered() === false,
    fetchUpdateAsync: async () => {
      if (!native || !offered) return { isNew: false, isRollBackToEmbedded: false };
      const { tag, file, size, sha256 } = offered;
      await native.download(`${QUOTIENT_RELEASES_PAGE_URL}/download/${tag}/${file}`, size, sha256);
      return { isNew: true, isRollBackToEmbedded: false };
    },
    installsSilently: () => native?.canInstallSilently() === true,
    reloadAsync: async () => {
      // The channel can change while its update downloads.
      if ((await dependencies.channel()) !== offeredBy) throw new Error("The update channel changed");
      await native?.install();
    },
  };
}

export async function loadAppUpdateChannel(): Promise<AppUpdateChannel> {
  const { loadMobilePreferences } = await import("../../state/preferences");
  return (await loadMobilePreferences())?.updateChannel ?? builtUpdateChannel ?? "release";
}

export const apkUpdateClient = createApkUpdateClient({
  native: appUpdate,
  published: builtUpdateChannel !== undefined,
  installedVersionCode: Number(Application.nativeBuildVersion) || 0,
  channel: loadAppUpdateChannel,
  fetch: (...args) => fetch(...args),
});
