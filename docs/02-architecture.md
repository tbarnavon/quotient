# Architecture

[← Goals & principles](01-goals-and-principles.md) · [Index](../README.md) · [Providers & orchestrator model →](03-providers.md)

---

Base: a **stripped fork of [T3 Code](https://github.com/pingdotgg/t3code)** (MIT) running in server mode (`t3 serve`) on the VM. The **desktop app and phone app are kept as clients** of that remote server; only the parts of the desktop app and web UI I don't use are stripped. T3's provider support is limited, so the fork adds **its own provider adapter layer** (see [Provider adapter layer](03-providers.md#provider-adapter-layer)) that makes adding a CLI a matter of writing one adapter.

```
VM (Docker)
├── orchestrator container          (long-lived)
│     ├── T3 Code fork: server   ← desktop app + phone app connect here
│     ├── CLIs: claude, codex, gemini, qoder   ← all logins live here, and only here
│     ├── MCP: spawner   → start / exec / stop sandbox containers (one per chat at a time)
│     ├── MCP: usage     → read/write usage.db
│     └── orchestrator instructions: routing, prompt rewriting, delegation brief (provider-neutral)
│
├── spawner                          only component with Docker access (whitelisted actions, per-chat lock: 1 running worker per chat)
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
└── updater (cron, weekly)           proposes diffs to knowledge/ → I approve
```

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
- Clients: desktop app (**Linux, Windows, macOS**) and the Android app, all as remote clients.

**Remove**

| Removed | Why |
|---|---|
| T3 Connect: Clerk accounts, Cloudflare relay, host tiers | Own domain + proxy instead; see below |
| Push notifications through Connect | Replaced; see [Push notifications](#push-notifications) |
| Telemetry to T3's servers | Not wanted |
| Desktop local server, SSH environments, WSL | The desktop is a remote client only |
| Linked environments (peer machines, load balancing) | Single VM |
| T3's `delegate_task`, native subagents, `@model` delegation | Replaced by Quotient's orchestrator and worker tools |
| Multi-model runs (same prompt on several models) | Spends quota several times over |
| Text generation through API keys (titles, commits, PR text) | Subscription-only: the CLIs do it |
| Scheduled tasks, Workflows | General scheduling is out of scope because it spends quota unattended. Weekly model research is an explicit opt-in and its proposals require approval. |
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
| Tailscale (supported, optional) | VM, desktop and phone on the same tailnet; `t3 serve --tailscale-serve` gives HTTPS via MagicDNS. Kept for users who want it; not my setup. |
| LAN | `t3 serve --lan` + `t3 pair` when on the same network. |
| **Public URL (my setup)** | Own domain behind a reverse proxy (HTTPS). Exposed to the internet, so the proxy must add authentication on top of T3 pairing tokens (e.g. auth gateway, client certificates), plus rate limiting. |

In the fork, T3 Connect is **removed from the code** (not just unused), so the apps never fall back to it. Pairing stays: one-time pairing links/QR codes, treated as passwords.

The fork includes its **own builds of the desktop and mobile apps** (`apps/desktop`, `apps/mobile` are in the repo), so the clients always match the fork's server protocol instead of depending on the official apps.

## Push notifications

Quotient sends Android push directly from the paired T3 server. Alerts cover pending approvals, completed or blocked runs, and quota resets that require a manual resume. Worker results appear in the run activity.

| Option | How | Trade-off |
|---|---|---|
| **FCM, own Firebase project (chosen)** | The server sends directly to Firebase Cloud Messaging using a service-account key stored on the VM. The app registers its FCM token with the server. | Free and reliable. The Expo app already supports it. Needs Google Play services, which Android delivers through Google anyway. |
| UnifiedPush + self-hosted ntfy (possible later, for other users) | ntfy runs on the VM behind the same proxy; the app registers as a UnifiedPush client. | No Google at all, good for de-Googled phones. React Native support needs checking, and the ntfy app (or an embedded distributor) must stay running. |
| Desktop | OS notifications from the desktop app while it's connected. | Already in T3; no change. |

[Android notifications](16-android-notifications.md) has the setup steps.

FCM data contains routing identifiers and the event kind. The Android app supplies the notification text and opens the paired thread over its authenticated connection. The server stores its delivery queue and registration against the pairing session so it can recover pending sends after restart and stop sending to revoked sessions.

## Rules for the fork

- Pin CLI versions in the image; upgrade deliberately.
- Put additions in separate files/modules, avoid editing core.
- Keep a `STRIPPED.md` log of what was removed and why.
- **Own name and branding.** T3 Code's MIT license covers the code only, not its trademarks: forks must use their own branding and state clearly that they are unofficial.

---

[← Goals & principles](01-goals-and-principles.md) · [Index](../README.md) · [Providers & orchestrator model →](03-providers.md)
