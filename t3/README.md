# Quotient client fork

An unofficial fork based on the T3 Code source code at commit `fd984a52213a027cbe6713fbd8408e4e2e38d5ea`. Quotient is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

This nested pnpm workspace contains the real upstream server, web, Electron desktop and React Native Android client source. Model turns use the root project's authenticated ACP bridge rather than native provider tools. See [the project README](../README.md) for setup and [STRIPPED.md](STRIPPED.md) for removals and boundaries.

## Build

Requires Node **26.14.0** and pnpm **12.26.0** on `PATH`.

```sh
pnpm install --ignore-scripts --frozen-lockfile
pnpm rebuild node-pty
pnpm run build:quotient
pnpm run build:desktop:bundle
```

Run the client server with `npm run fork:start` from the parent project after configuring and launching the Quotient core. This uses a dedicated `.quotient/t3` home and never seeds from the live T3 database. Keep its pairing links and credential files private. Do not run the upstream release/update commands for this fork.

GitHub Actions builds the desktop installers and the Android APK; [releases](../docs/18-releases.md) describes how they are signed and published. Android uses `dev.quotient.app`, the `quotient` scheme, and no upstream EAS project or OTA updates.

## Attribution

The import was obtained from the upstream repository recorded in the preserved package metadata, via a source archive pinned to the commit above. It is a source import into this repository, not a GitHub fork with inherited history. Internal `@t3tools/*` package and protocol names remain to avoid gratuitous wire changes.

The upstream [MIT license](LICENSE), copyright `2026 T3 Tools Inc.`, [third-party notices](third-party-licenses/), and [trademark policy](TRADEMARK.md) are preserved. Quotient uses its own visible name and original Q artwork. Upstream documentation, comments and legal notices are historical material and may describe features disabled or absent here; they are not Quotient release instructions. Before distributing native artifacts, regenerate the notices for the actual packaged dependencies and review remaining platform-specific artwork and metadata.
