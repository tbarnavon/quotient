# Fork scope and boundaries

Quotient is an unofficial source fork of T3 Code, pinned to `fd984a52213a027cbe6713fbd8408e4e2e38d5ea`. It is not endorsed by T3 Tools, Inc. The root npm project is the execution core; this directory is an independent pnpm workspace.

## Removed from the source import

- Marketing and documentation-site applications.
- The experimental `apps/mobile-nitro` client.
- Hosted relay/infrastructure deployment source and upstream CI/release workflows.
- Workspace entries and dependency patches belonging only to excluded applications.

The upstream internal documentation remains for reference; it is not a separate deployed site.

## Disabled or replaced, not fully removed

- Public Clerk, hosted relay/Connect and hosted tracing configuration resolve to disabled values, including when inherited environment variables request them. Connect is refused by managed policy. Direct server pairing and optional Tailscale remain.
- Hosted analytics are disabled. Local diagnostic logs and actual Quotient usage recording remain.
- Automatic title/branch/commit/PR/review/transcription text generation fails explicitly rather than spending tokens outside Quotient orchestration.
- Initial native Codex and Claude provider instances are disabled. The configured `Quotient` local ACP instance sends model operations to the authenticated core. The generic upstream adapter and RPC contracts remain.
- Desktop local/WSL backends and auto-updates are disabled. Desktop is a remote client; build its native installer yourself when ready.
- Android has its own name, package and deep-link scheme. Upstream EAS project IDs, account ownership and OTA updates are removed. iOS is not a configured build target, though shared platform helpers remain.
- Visible client branding and generated application artwork use Quotient's original Q mark. Internal package names and historical attribution remain upstream names.

Peer links, workflows, scheduled tasks, devices, provider packages, issue trackers, source-control integrations, speech, browser tooling and some iOS/platform helpers remain tightly coupled upstream source. Their presence is not a promise of support. This milestone does not claim complete source-level stripping of every upstream subsystem. Firebase/FCM push is not implemented.

## Trust boundaries

The launcher uses `.quotient/t3`, writes a server-side bridge connection file with mode `0600`, does not read or seed `~/.t3/userdata`, and removes inherited live T3/cloud configuration. Existing fork settings are preserved rather than overwritten on each launch. The API token and pairing credentials grant access to projects and transcripts; do not distribute them.

ACP accepts text prompts only. Client-supplied MCP servers are not enabled. Provider-native shell/file tools and native subagents are disabled by the core. Model file/command operations use the restricted MCP/Docker path and never fall back to a host shell. Only supported Claude model IDs from the root configuration are exposed.

**User-operated T3 terminal, git/worktree, file editing, browser and integration actions are host operations, not Quotient sandbox operations.** A trusted client/server user can modify the host projects or configure providers. The fork is not a sandbox for its human operators, and initial provider settings are not a security boundary against them. Keep the server private, use authenticated pairing and TLS for remote access, and restrict workspace roots in the core configuration.

## Verification

- Root core/ACP suite: 26 tests passed, including a real stdio bridge subprocess, authentication, model/history operations, worker/parent completion separation and cancellation.
- Targeted fork regressions: 40 tests passed across ten files, covering disabled generation, remote-only desktop settings, cloud/policy/home configuration and own deep-link schemes.
- Pinned dependency installation and server/web/desktop bundle builds passed.
- Expo public configuration was evaluated: Android-only, own identifiers, OTA disabled, no upstream EAS owner/project.
- The actual web client passed isolated Chromium checks: authenticated connection, permitted project creation, a real Haiku response through the ACP/core bridge, restored history, model listing and cancellation.
- The fork format/lint/type-check command could not start its native formatter (exit 132); it did not produce an analysis result. Root type checking and the builds/tests above passed.
- Docker is unavailable here: native sandbox execution remains unverified. No signed Android APK, native desktop installer, device test or FCM delivery was produced.
