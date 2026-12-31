# 18 — Releases and automatic updates

The desktop and Android apps update themselves from this repository's GitHub releases. The server does not: whoever deploys it updates it.

| Channel | What it installs | How it is published |
| --- | --- | --- |
| **Release** | Published releases only | Push a tag such as `v0.2.0`, or publish a GitHub release with that tag |
| **Preview** | The latest successful build of `main` | Every push to `main` that changes the apps, once the builds pass. Mac builds may be missing |

The Android app needs **Android 9** (API 28) or later, the first that understands a [change of signing key](#android-signing-key).

Pull requests and other branches are built but never published. [publish.yml](../.github/workflows/publish.yml) does all of it, [images](#images-of-the-local-environment) included; [release.mjs](../scripts/release.mjs) picks the version.

The [app test workflow](../.github/workflows/app-tests.yml) runs on pushes to `main` and pull requests that touch `t3/` or the workflow itself. It checks types and translations and runs the web (including Chromium), Android app, desktop, and shared package test suites.

**What turns a publish run red.** Anything that fails in a Release, any build but a Mac one in a Preview, and a failed publication. A missing Mac build in a Preview does not: GitHub marks a run as failed when one of its jobs never gets a machine, and no job setting prevents that, so a Preview starts its Macs as a separate run of [client-desktop.yml](../.github/workflows/client-desktop.yml) and waits for it. A Mac build still waiting for a machine after 14 minutes is cancelled (that run shows as cancelled), and one that breaks shows as failed there. If the publish run cannot start it at all, the Preview still goes out and the publish run is red.

**Choosing a channel.** Desktop: **Settings → About → Update channel**. Android: **Settings → About**. An app starts on the channel it was downloaded from. Changing channel never installs an older version: going from Preview to Release waits for the next release.

**What happens on each platform**

- **Windows, Linux AppImage:** downloads by itself, installs when the app quits or when you click **Install**.
- **Linux .deb:** downloads by itself; installing asks for your password.
- **macOS:** only says that a version is out. macOS replaces signed apps only, and these builds are unsigned.
- **Android:** downloads by itself on Wi-Fi, then asks. The first time, Android wants Quotient to be allowed to install apps; after that, Android 12 and later can update it in the background.

**Limits**

- GitHub sometimes has no Mac free. A Preview then comes out without the Mac builds, with a warning naming them, and Macs wait for the next one. A Release needs every build: run the failed jobs again.
- A phone on Android 7 or 8 that still has an older Quotient is offered new versions but cannot install them. Updating Android, or a newer phone, is the only way on.
- Until the [private Android key](#android-signing-key) is set up, APKs carry Expo's public development key, so the signature does not prove where an APK comes from. The app only takes APKs from this repository over HTTPS and checks their SHA-256.
- Preview versions look like `0.1.17-nightly.20261225.42`: the desktop updater knows the channel by that word. The 10 newest are kept, with their images: an older one can no longer download the local environment and has to be updated first.
- The release named `update-feed` tells the apps which Preview is newest. Do not delete it.
- Tag releases on the newest commit of `main`: a release older than a Preview could lack the Preview's database changes.

## Images of the local environment

The desktop app's [local environment](02-architecture.md#local-environment) runs images that each publish run builds first, natively for amd64 and arm64. They are one package, `ghcr.io/<owner>/<repository>` in lowercase, with the tags `<version>-<service>` for `orchestrator`, `client`, `spawner`, `gateway` and `sandbox`, plus `-amd64` and `-arm64` parts. The desktop builds get them by digest.

**Make the package public once.** GitHub may create it as private, and only the website can change that: open the package from the repository's page, then **Package settings → Change visibility → Public**. Until then the run stops at the **local environment** job, which says so. Change it, then run the failed jobs again.

**Check before publishing.** That job downloads the images without signing in, on both architectures, and runs the app's own commands: install the AI CLIs, start, sign in, use a sandbox with a download, stop, start again. Nothing is published if it fails. Pull requests run it on amd64 with images built in the job.

**Cleanup.** After a Preview is published, the images of removed Previews and of failed runs are deleted, never those of a Release. A failure there is only a warning. Entries without a tag stay, as an installed app may still name one by digest.

Layers are reused from earlier builds, so an update downloads only what changed. The reuse starts over each month, to bring in Debian's security fixes.

## Android signing key

Android accepts an update only from the key that signed the installed app. Expo's development key is public, so anyone can make an APK that updates Quotient. A private key fixes this **without reinstalling**: CI re-signs each published APK with both keys and a *lineage*, the old key's statement that the new one replaces it ([APK Signature Scheme v3](https://source.android.com/docs/security/features/apksigning/v3), [apksigner](https://developer.android.com/tools/apksigner)). The old key only keeps the right to hand the app's data over: it cannot roll the app back, share its identity or use its permissions.

**Set it up once, on your own computer** (needs a JDK for `keytool`, and `gh` signed in to the repository):

```sh
node scripts/android-key.mjs create --set-secrets
```

It creates the key in `~/.quotient-android-key` (change with `--dir`) and sets two repository secrets: `QUOTIENT_ANDROID_KEYSTORE` and `QUOTIENT_ANDROID_KEYSTORE_PASSWORD`. Without `--set-secrets` it prints the commands instead; `android-key.mjs secrets` sets them again later. The next publish uses the key.

**Back up that folder.** If the key is lost, installed apps cannot be updated any more: every user has to uninstall and install again. Anyone who gets it can sign updates.

**What it does not cover**

- A phone is protected once it has installed one build signed with the private key. Until then, and for someone installing for the first time from an untrusted place, the old key is as good as before.
- After a phone has the new key, Android refuses builds signed only with the development key, such as a pull request's or your own local one. Uninstall first.
- Pull requests and manual workflow runs keep development signing; only publishing uses the key.

**Safety checks.** CI fails if only one secret is set, if the signed APK does not show the new certificate on Android 9 and later, or if an earlier published APK used another key. That last check reads `signer` from the published `quotient-android.json` files, so removing the secrets stops publishing instead of shipping an APK that phones refuse. Without secrets and no such release, publishing works as before, with a warning.
