# Architecture

[← Goals & principles](01-goals-and-principles.md) · [Index](../README.md) · [Providers & orchestrator model →](03-providers.md)

---

Base: a **stripped fork of [T3 Code](https://github.com/pingdotgg/t3code)** (MIT) running in server mode (`t3 serve`) on the VM. The **desktop app and phone app are kept as clients** of that remote server; only the parts of the desktop app and web UI I don't use are stripped. T3's provider support is limited, so the fork adds **its own provider adapter layer** (see [Provider adapter layer](03-providers.md#provider-adapter-layer)) that makes adding a CLI a matter of writing one adapter.

```
VM (Docker)
├── orchestrator container          (long-lived)
│     ├── T3 Code fork: server   ← desktop app + phone app connect here
│     ├── CLIs: claude, codex, qoder, kimi     ← all logins live here, and only here
│     ├── MCP: spawner   → start / exec / stop sandbox containers (one per chat at a time)
│     ├── MCP: usage     → read/write usage.db
│     └── orchestrator instructions: routing, prompt rewriting, delegation brief (provider-neutral)
│
├── spawner                          only component with Docker access (whitelisted actions, per-chat lock: max_workers running workers, 1 by default)
│
├── gateway                          download-only internet for sandboxes, per-project allow list; no Docker, logins or data
│
├── conv-<id> containers             one per conversation: general-purpose toolchain, NO CLIs, NO logins, NO network (own gateway socket only)
│
├── volumes
│     ├── projects/ + scratch/       workspaces, same model as T3 Code (mounted in orchestrator AND sandbox)
│     ├── knowledge/                 models.md, prompting guides, orchestrator instructions
│     └── usage.db
│
└── weekly research (opt-in)         proposes model notes and guide changes → I approve
```

## Local environment

The desktop app can run the same stack on its own computer, on Windows, macOS (Docker Desktop) and Linux (Docker Engine; Docker Desktop and rootless Docker are refused there, see [file ownership](04-execution-model.md)). Docker is required; without it the switch is refused with the reason. The stack keeps running when the app is closed, until the switch is turned off.

- `compose.local.yaml`, project `quotient-local`: the services above, with `projects` being a **folder of that computer** (`QUOTIENT_LOCAL_PROJECTS`, mounted at `/projects`). Everything else stays in volumes. Only the app's port is published, on `127.0.0.1`.
- The images are ready-made, for amd64 and arm64: each version of the app, Releases and Previews alike, names its own by digest (`images.json`) and downloads them once from GitHub's registry, without an account ([releases](18-releases.md#images-of-the-local-environment)). `compose.local.build.yaml` builds them from a checkout instead.
- The published orchestrator image holds **no AI CLIs**; the server's image has them built in. `quotient install-providers` downloads them from npm into the volume `providers`, in the versions and with the hashes of [providers/package-lock.json](../providers/package-lock.json), which the server's image uses too. npm runs there as a user of its own, without Quotient's tokens or data. An interrupted installation is never used, and the result belongs to root. Without the CLIs the stack starts, and a chat says what is missing.
- The spawner prepares the shared folders when it starts, and starts the `gateway` container only when a sandbox may download something ([network access](04-execution-model.md#network-access)).
- `quotient <folder>` in a terminal of that computer opens a folder inside the projects folder as its `/projects/…` project. The app installs this command itself (**Settings → About**); it is not the core's `quotient` in the containers, and it never replaces another `quotient` on the computer.
- The app pairs with the server through `quotient local-credential`: a one-time owner credential, valid for two minutes, made by T3's own `pair` command inside the client container.

## Fork scope

Based on a feature inventory of T3 Code at commit `fd984a5` (2026-12-18).

**Keep**

- Core: server, threads, projects, worktrees, diff pane, terminal, git and PRs, permission modes, attachments, voice input, search, themes, keybindings, i18n.
- **Usage and limits dashboard** and **multiple accounts per CLI**: the starting point for usage.db and quota awareness.
- **Portable context handoff** between models: used when the orchestrator escalates a task.
- **Compaction** (manual and idle): saves quota.
- **Preview browser and HTML render**: used to show generated files inline in chat.
- Providers: Claude Code and Codex (existing code, wrapped by the adapter layer). Others come back as adapters.
- Remote routes: LAN pairing and Tailscale (optional, for other users).
- Clients: desktop app (**Linux, Windows, macOS**) and the Android app, as remote clients. The desktop app can also run the stack on its own computer (see [Local environment](#local-environment)).

**Remove**

| Removed | Why |
|---|---|
| T3 Connect: Clerk accounts, Cloudflare relay, host tiers | Own domain + proxy instead; see below |
| Push notifications through Connect | Replaced; see [Push notifications](#push-notifications) |
| Telemetry to T3's servers | Not wanted |
| Desktop's in-process local server, SSH environments, WSL | The desktop never runs the server or CLIs on the host; a [local environment](#local-environment) runs them in Docker |
| Load balancing between paired computers | Single VM |
| T3's `delegate_task`, native subagents, `@model` delegation | Replaced by Quotient's orchestrator and worker tools |
| Multi-model runs (same prompt on several models) | Spends quota several times over |
| Text generation through API keys (titles, commits, PR text) | Subscription-only: the CLIs do it |
| Scheduled tasks, Workflows | General scheduling is out of scope because it spends quota unattended. The one exception is a message the user writes and sends later: it runs once, in an existing chat, and agents cannot create one. Weekly model research is an explicit opt-in and its proposals require approval. |
| iOS app, Live Activities, iOS Simulator streaming | No iOS |
| `apps/mobile-nitro`, marketing site, relay/iOS CI | Not needed |
| Guest links, managed policy, SnapShot, device streaming, outside-agent MCP control (`/mcp`), extra providers (OpenCode, Kiro, Pi, Muse, fx, Grok, Antigravity, ACP), Jira/Linear, 1Password secrets | Not needed for a personal setup |

**Change**

- CLIs keep running in the orchestrator container, but their shell goes through the sandbox (see [Execution model](04-execution-model.md)).
- Sandboxes download packages only through the [gateway](04-execution-model.md#network-access).

**Add**

- Provider adapter layer, sandbox runtime (exec via spawner), usage logging, quota notes, the orchestrator and its worker tools, self-hosted push.

## Remote access without T3's relay

T3 Code's hosted relay (**T3 Connect**) is not used: it is a third-party service tied to T3 accounts, with host limits, and nothing documents its use with forks. The fork relies only on **direct routes**, which T3 Code already supports:

| Route | Use |
|---|---|
| Tailscale (supported, optional) | VM, desktop and phone on the same tailnet; `t3 serve --tailscale-serve` gives HTTPS via MagicDNS. Kept for users who want it. |
| LAN | `t3 serve --lan` + `t3 pair` when on the same network. |
| Public URL | Own domain behind a reverse proxy (HTTPS). Exposed to the internet, so the proxy must add authentication on top of T3 pairing tokens (e.g. auth gateway, client certificates), plus rate limiting. |

In the fork, T3 Connect is **removed from the code** (not just unused), so the apps never fall back to it. Pairing stays: one-time pairing links/QR codes, treated as passwords.

**Devices** (Settings → Sharing & access) pairs this server with a phone or another computer through the encrypted relay (`t3/apps/server/src/phoneLink/`, with the link itself in `t3/packages/shared/src/deviceLink/`), with no address, open port or VPN. Pairing happens once, by a QR code or its text, made in Settings or in a terminal (`docker compose exec client node dist/src/cli.js link-phone`; [remote access](../t3/docs/user/remote-access.md#link-a-phone)); the server is a peer on the relay with its own identity, apart from the core's [environment link](10-security.md#links-between-environments). Each connection becomes a stream of the link that the receiving server connects to its own port, so clients speak the normal T3 HTTP and WebSocket API. A phone has no environment of its own: it only opens computers. Two paired computers can each open the other. Any client of a computer, a phone included, can open the computers it is paired with, through its own server at `/device-link/<secret>/` (a secret per client session and computer, held in memory), one hop only. The apps do this by themselves (`t3/packages/client-runtime/src/connection/attachedComputers.ts`): connecting to an environment also adds the computers it can use, and they leave with that pairing or environment. One removed by hand is not added again. Their Quotient cores are paired automatically over a small device-to-device API, so either orchestrator can send the other [remote workers](06-delegation.md#remote-workers). They also become [linked environments](../t3/docs/user/remote-access.md#link-another-environment) by themselves, each towards the computer that allows it (`t3/apps/server/src/peer/PeerAutoLinks.ts`): the link names the paired computer, not an address, and its requests travel as streams of the encrypted link. One switch per device, **allowed**, governs opening this computer, sending it work and linking to it. The relay comes from the settings, else `QUOTIENT_LINK_RELAY_URL`, `QUOTIENT_PUSH_RELAY_URL` or the URL built into the desktop app. The desktop app can also add a computer **while its local environment is off**: its main process then holds a link of its own (`t3/apps/desktop/src/app/DesktopDeviceLink.ts`) and serves each paired computer on a loopback port. To the other computer it is like a phone, a device under this computer's name that only opens others, so it is not offered to be opened or sent work. That pairing is separate from the local environment's and keeps working when the environment is turned on; a computer added through the local environment needs it on. Pairing with an address and code stays as the other way. A phone that already saved the computer by address can scan the code too: the relay becomes one more route, used when the saved address does not answer.

The fork includes its **own builds of the desktop and mobile apps** (`apps/desktop`, `apps/mobile` are in the repo), so the clients always match the fork's server protocol instead of depending on the official apps.

## Push notifications

The paired T3 server queues Android alerts for approvals, completed or blocked runs, and quota resets that require a manual resume. The queue is stored against the pairing session so it survives restarts and stops sending to revoked sessions.

When the APK and server have the same configured push relay URL, the server sends AES-256-GCM ciphertext through the relay to Firebase Cloud Messaging. Each paired environment has a separate sender and alert key. With an FCM service-account key on the server, direct delivery is also available. The direct message includes routing identifiers and the event kind. The app supplies the notification text and opens the thread over its authenticated connection.

No hosted relay exists yet. Setup and build instructions are in [Android notifications](16-android-notifications.md). Android push has yet to be tested on a device.

## Rules for the fork

- Pin CLI versions in the image; upgrade deliberately.
- Put additions in separate files/modules, avoid editing core.
- Keep a `STRIPPED.md` log of what was removed and why.
- **Own name and branding.** T3 Code's MIT license covers the code only, not its trademarks: forks must use their own branding and state clearly that they are unofficial.

---

[← Goals & principles](01-goals-and-principles.md) · [Index](../README.md) · [Providers & orchestrator model →](03-providers.md)
