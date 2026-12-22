# Execution model

[← Providers & orchestrator model](03-providers.md) · [Index](../README.md) · [Routing policy →](05-routing.md)

---

The CLIs run in the orchestrator, but their **effects** happen in a per-conversation sandbox container.

| CLI action | How it's redirected |
|---|---|
| **Shell commands** | Native shell tool disabled (`--disallowedTools Bash`, `excludeTools`, …). Replaced by an MCP `exec(cmd)` tool → spawner → `docker exec conv-<id> bash -c "…"`. |
| **File read/edit** | Native file tools kept (models are trained on them). The chat's workspace is mounted at the **same path** in the orchestrator and in the sandbox, so both see the same files. |
| **Missing software** | `install_packages` asks the user, every time and in every permission mode, then the spawner installs the Debian packages in a separate container and saves the result as that project's sandbox image. Later sandboxes in the project start from it; chats without a project share one image. A worktree counts as its own project folder. Only apt packages, no npm/pip/cargo. When the base sandbox image changes, the project image keeps its old base until the next install, which rebuilds it. |
| **GitHub** | `github` runs the GitHub CLI and `github_git` clones, fetches and pushes, both from the orchestrator with the operator's sign-in (Settings → Providers → Quotient → GitHub). Sandboxes have no network, so local git work happens there and only transfers go through these tools. Shallow clones and Git LFS are not supported. |
| **Web fetch/search** | Each CLI's own web tools are enabled for the orchestrator and workers (Claude `WebSearch`/`WebFetch`, Codex `web_search="live"`, Qoder `WebSearch`/`WebFetch`, Kimi `WebSearch`/`FetchURL`). They run on the CLI vendor's side or in the orchestrator, not in the sandbox: a known limitation, see [Security](10-security.md). |

```
orchestrator
├── chat A  cwd=/projects/foo ──────┐ same path, same files
│      exec() → spawner ───────────┼──→ conv-A sandbox (mounts /projects/foo)
└── chat B  cwd=/scratch/2026-…-b ─┼──→ conv-B sandbox (mounts /scratch/2026-…-b)
```

**Workspaces work exactly like T3 Code:** a chat belongs to a **project** (any folder, git or not, optional worktrees) or to a **scratch** folder for chats without a project. Nothing is tied to git. The sandbox mounts only that chat's folder. Chats in the same project share its folder, as in T3 Code.

Each chat runs at most `max_workers` worker sandboxes at a time (1 by default); separate chats can always run in parallel.

**Messages sent during a turn** reach the orchestrator before its next tool call, or as soon as it finishes answering. Quotient stops that model call and resumes the same session with the message; finished work is kept and workers keep running. If the turn is already over, T3 sends the message as the next turn.

**Benefits:** credentials stay out of sandboxes, the orchestrator sees every transcript, sandboxes need no CLI (one general-purpose image), usage logging is centralised.

**Caveats:**
- CLI file tools run in the orchestrator → each session runs as **its own Unix user** limited to its chat's workspace folder; credentials readable only via a dedicated group; CLI deny rules as a second layer.
- Built-in CLI sandboxes (e.g. Codex) must be relaxed — the container is the isolation.
- Orchestrator is a single point of failure → sessions resumable (`--resume`), volumes outside the container.

> **First milestone:** validate this with Claude Code alone (shell disabled + MCP exec + shared volume) and check it codes as well as with its native shell.

---

[← Providers & orchestrator model](03-providers.md) · [Index](../README.md) · [Routing policy →](05-routing.md)
