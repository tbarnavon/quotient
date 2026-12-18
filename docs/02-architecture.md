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
├── conv-<id> containers             one per conversation: general-purpose toolchain, NO CLIs, NO logins
│
├── volumes
│     ├── projects/ + scratch/       workspaces, same model as T3 Code (mounted in orchestrator AND sandbox)
│     ├── knowledge/                 models.md, prompting guides, orchestrator instructions
│     └── usage.db
│
└── updater (cron, weekly)           proposes diffs to knowledge/ → I approve
```

**Fork scope**

| Keep | Remove | Add |
|---|---|---|
| Server, thread system, desktop app and phone app (as remote clients), web UI parts the clients rely on | Unused features in the desktop app and web UI; desktop's local server / local agent mode (all execution is remote) | Provider adapter layer (wrapping T3's existing Claude/Codex code), sandbox runtime (exec via spawner), usage logging, optional usage dashboard |

## Remote access without T3's relay

T3 Code's hosted relay (**T3 Connect**) is not used: it is a third-party service tied to T3 accounts, with host limits, and nothing documents its use with forks. The fork relies only on **direct routes**, which T3 Code already supports:

| Route | Use |
|---|---|
| Tailscale (supported, optional) | VM, desktop and phone on the same tailnet; `t3 serve --tailscale-serve` gives HTTPS via MagicDNS. Kept for users who want it; not my setup. |
| LAN | `t3 serve --lan` + `t3 pair` when on the same network. |
| SSH | Desktop-managed SSH host (Settings → Environments). |
| **Public URL (my setup)** | Own domain behind a reverse proxy (HTTPS). Exposed to the internet, so the proxy must add authentication on top of T3 pairing tokens (e.g. auth gateway, client certificates), plus rate limiting. |

In the fork, T3 Connect is **removed from the code** (not just unused), so the apps never fall back to it. Pairing stays: one-time pairing links/QR codes, treated as passwords.

The fork includes its **own builds of the desktop and mobile apps** (`apps/desktop`, `apps/mobile` are in the repo), so the clients always match the fork's server protocol instead of depending on the official apps.

**Rules for the fork**

- Pin CLI versions in the image; upgrade deliberately.
- Put additions in separate files/modules, avoid editing core.
- Keep a `STRIPPED.md` log of what was removed and why.
- **Own name and branding.** T3 Code's MIT license covers the code only, not its trademarks: forks must use their own branding and state clearly that they are unofficial.

---

[← Goals & principles](01-goals-and-principles.md) · [Index](../README.md) · [Providers & orchestrator model →](03-providers.md)
