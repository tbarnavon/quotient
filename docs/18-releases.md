# 18 — Releases and automatic updates

The desktop and Android apps update themselves from this repository's GitHub releases. The server does not: whoever deploys it updates it (Docker, Coolify).

| Channel | What it installs | How it is published |
| --- | --- | --- |
| **Release** | Published releases only | Push a tag such as `v0.2.0`, or publish a GitHub release with that tag |
| **Preview** | The latest successful build of `main` | Every push to `main` that changes the apps, once the builds pass. Mac builds may be missing |

Pull requests and other branches are built but never published. [publish.yml](../.github/workflows/publish.yml) does all of it; [release.mjs](../scripts/release.mjs) picks the version.

**Choosing a channel.** Desktop: **Settings → About → Update channel**. Android: **Settings → About**. An app starts on the channel it was downloaded from. Changing channel never installs an older version: going from Preview to Release waits for the next release.

**What happens on each platform**

- **Windows, Linux AppImage:** downloads by itself, installs when the app quits or when you click **Install**.
- **Linux .deb:** downloads by itself; installing asks for your password.
- **macOS:** only says that a version is out. macOS replaces signed apps only, and these builds are unsigned.
- **Android:** downloads by itself on Wi-Fi, then asks. The first time, Android wants Quotient to be allowed to install apps; after that, Android 12 and later can update it in the background.

**Limits**

- GitHub sometimes has no Mac free and cancels those builds after 15 minutes. A Preview then comes out without them, and Macs wait for the next one. A Release needs every build: run the failed jobs again.
- Android builds use Expo's public development key, so the signature does not prove where an APK comes from. The app only takes APKs from this repository over HTTPS and checks their SHA-256.
- Preview versions look like `0.1.17-nightly.20261225.42`: the desktop updater knows the channel by that word. The 10 newest are kept.
- The release named `update-feed` tells the apps which Preview is newest. Do not delete it.
- Tag releases on the newest commit of `main`: a release older than a Preview could lack the Preview's database changes.
