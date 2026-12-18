# Quotient

> **v0: Claude-first core and unofficial T3 client fork** · 2026-12-18 · MIT

Manage existing subscriptions smarter, not faster. The orchestrator answers by default and delegates only when a cheaper model, quota balancing, a capability or an explicit request justifies it. One turn per chat and one worker by default; capped worker parallelism is opt-in. Separate chats may run concurrently.

This repository contains the execution core and the actual T3 source fork in `t3/`, pinned to `fd984a52213a027cbe6713fbd8408e4e2e38d5ea`. Quotient is **unofficial and not affiliated with, endorsed by, or maintained by T3 Tools, Inc.** The client uses its own branding and an authenticated ACP bridge to the core. Native installers and Firebase push are not delivered in this milestone. See [fork scope and boundaries](t3/STRIPPED.md).

## Included

- Claude Code subscription login, normalized streaming events, persistent session resume and cancellation. Opus/Sonnet/Haiku are configurable aliases, not fixed version guesses.
- Authenticated HTTP API and CLI client; persistent chats, transcripts and SQLite `usage.db` (including orchestrator overhead and cached tokens).
- Native Claude Read/Write/Edit/Glob/Grep/NotebookEdit in a Linux session boundary; scoped MCP shell execution, usage and worker start/status/wait/stop, progress and escalation tools.
- Persistent per-session Unix identities and private CLI homes, Landlock ABI 3+, native restricted mode and pre-execution capability/budget checks. No same-user model-execution fallback.
- Per-chat and per-tool locks, no recursive delegation, observed-token/tool-call/delegation/time limits, quota-window notes at 5% steps. Unknown quota stays unknown; expired windows do not become fictional zero-percent estimates.
- Separate Docker spawner, fixed image, workspace-root allowlist, no credentials/socket in sandboxes, no native CLI tools, no host-shell fallback.
- On-demand Qoder and Kimi Code subscription usage lookup, separate from model execution; successful observations persist alongside token accounting.
- Codex stream-event parser and argument builder. **Codex execution is disabled** until its native file tools can be isolated; Gemini/Qoder/Kimi model execution is not implemented.

## Local development

Requires Node **24+**, npm, Claude Code **2.1.337**, an official subscription login, and Docker for workspace operations. No API key or undocumented OAuth endpoint is used.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
cp quotient.example.yaml quotient.yaml
```

Edit `quotient.yaml`: choose an existing absolute `workspace_roots` directory, a dedicated writable `data_dir`, `server.host: 127.0.0.1`, `spawner.host: 127.0.0.1`, and `spawner.url: http://127.0.0.1:4318/`. The example is configured for Compose. Paths are literal YAML, not shell-expanded. Model costs are provisional relative weights, not measured savings.

Generate two different tokens; keep them private and use the same values in both server terminals. `quotient.yaml`, `.env`, databases and generated files are gitignored.

```sh
export QUOTIENT_TOKEN="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
export QUOTIENT_SPAWNER_TOKEN="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
npm start -- doctor
claude auth login
```

Build the fixed sandbox image, then start services in separate terminals with the exported environment:

```sh
docker build -f Dockerfile.sandbox -t quotient-sandbox:0.0.1 .
npm start -- spawner
npm start -- serve
```

The spawner needs access to Docker; the orchestrator does not. Native model execution requires the privileged **Linux orchestrator container** and the compiled root-owned launcher; a non-root local API still serves usage lookup but rejects model execution. The trusted API runs as root inside that container, while each Claude session drops to its own non-root UID. The CLI process itself is trusted; this is not protection against a compromised Claude executable or a Docker/kernel exploit.

```sh
npm start -- chat --workspace /absolute/path/to/project --prompt "Explain this project"
npm start -- chat --chat UUID --prompt "Continue"
npm start -- spike --workspace /absolute/path/to/project --model claude-haiku
npm start -- usage
npm start -- chats
npm start -- stop --chat UUID
```

`spike` uses native Write and Read on **quotient-spike.txt**, then verifies it through sandbox shell execution; run it in a disposable project. Usage lookup works without Docker. Model execution fails closed without the Linux session runtime; shell execution additionally needs the Docker spawner. Disconnecting the streaming client cancels the turn. CLI nonzero exit status means the turn failed, was cancelled or exhausted its budget.

## Subscription usage lookup

With the core API running:

```sh
npm start -- usage --provider qoder
npm start -- usage --provider kimi
npm start -- usage
```

Install and sign in to the official CLIs on the **API server**. Lookup was tested with Qoder CLI **1.2.0**, Kimi Code **2.9.0**, and Linux's `script` utility. Trusted executable paths can be set in `quotient.yaml` as `usage_lookup: { qoder: /absolute/path/to/qodercli, kimi: /absolute/path/to/kimi }`; remote clients cannot choose executables.

Qoder's JSON status checks login; its native `/usage` view supplies plan/add-on credit pools through a temporary PTY. The statusline route did not emit credits during testing and is not used. Qoder's text format may change, and this lookup requires Linux. Kimi's official `web --json` service provides subscription windows through its authenticated loopback usage endpoint. Its ephemeral local token stays in memory; the official CLI owns cloud authentication. Kimi K3 shares account subscription windows: this is not a fabricated model-specific quota or per-chat token count.

Neither lookup submits a model prompt, extracts subscription OAuth tokens, or adds MCP tools. Lookups are bounded to 45 seconds, concurrent requests are deduplicated, and results are cached for 30 seconds. Read the returned `status` (`ok`, `login_required`, or `unavailable`); missing/expired percentages stay unknown. Credit amounts are provider-reported observations with an `observedAt` timestamp, not spending estimates. Successful snapshots appear in ordinary `usage` and existing usage consumers; lookup failures do not overwrite the last successful observation. Qoder/Kimi are not installed in the supplied Docker image.

## T3 client fork

The nested workspace requires Node **26.14.0** and pnpm **12.26.0** on `PATH`; the core still supports Node 24+. Use a separate toolchain rather than changing your system Node. An optional local install is picked up by the launcher:

```sh
mkdir -p .quotient/toolchain
npm install --prefix .quotient/toolchain --no-save node@26.14.0
export PATH="$PWD/.quotient/toolchain/node_modules/node/bin:$PATH"
npm run fork:install
pnpm --dir t3 rebuild node-pty
npm run fork:icons
npm run fork:build
pnpm --dir t3 run build:desktop:bundle
```

With the core/spawner running and the same `QUOTIENT_TOKEN` exported:

```sh
npm run fork:setup -- --config quotient.yaml
npm run fork:start -- --config quotient.yaml --port 4319 --host 127.0.0.1
```

Open the pairing URL printed by the fork server in your browser; pairing links are credentials, so keep them private. Select an existing project whose directory is allowed by `workspace_roots`, then use the **Quotient** provider and a configured Claude model. Text prompts stream through the core; attachments are rejected by the bridge. Use the same configured absolute workspace paths on the server and in the core. Models, history and cancellation use the core's persistent chat IDs.

`npm run fork:dev -- --config quotient.yaml` starts the upstream development runner with an explicit isolated home and no live-database seeding. `.quotient/t3/bridge.json` holds the API credential with mode `0600`; it is server-side, never shipped to web/mobile clients. Existing fork settings are not overwritten on each launch. Do not use `~/.t3/userdata` or upstream release/update scripts. Keep the fork server private; use TLS and additional access controls for remote connections.

Desktop is configured as a remote client, with local/WSL backends and auto-updates disabled. Android source uses `dev.quotient.app`, its own scheme, no upstream EAS ownership and no OTA updates; producing a signed APK requires your own signing setup. Neither native desktop installers nor an Android device build have been verified.

**User-operated terminal, git/worktree, file editing and integration actions in the T3 UI run on the host.** Only model-side tools routed through Quotient use its sandbox policy. The client server and its human operators are trusted; initial native-provider disabling does not prevent an operator from changing settings. Hosted Connect/Clerk/telemetry and automatic text generation are disabled, but tightly coupled upstream subsystems remain in source. See [STRIPPED.md](t3/STRIPPED.md) and [fork attribution](t3/README.md).

## Docker deployment

One Linux Docker host, one spawner instance. Host workspace paths must match mount paths **exactly** in both services and sandboxes. The supplied Compose file uses `/projects`; provision workspace directories and files as writable by the configured sandbox GID (default 1000), including group-writable existing files and group-writable/searchable directories. Session processes share that workspace group and use umask 0002; Landlock restricts them to the selected project despite shared group access. Quotient does **not** recursively change host-mounted ownership, modes or ACLs. Do not use a directory containing credentials as a workspace root.

```sh
cp quotient.example.yaml quotient.yaml
# Export both tokens as above; prepare /projects with appropriate ownership.
docker build -f Dockerfile.sandbox -t quotient-sandbox:0.0.1 .
docker compose build
docker compose run --rm --no-deps orchestrator claude auth login
docker compose up -d
```

The operator's native Claude login is persisted in `claude-home`; transcripts/usage in `data`; private per-session CLI homes in `sessions`. The login's `.claude/.credentials.json` and `.claude.json` must not be world-readable. On first use, native state is copied opaquely into the selected private home with its dedicated UID/credential group; the official CLI owns authentication and refresh there, and resume reuses that home. Quotient does not implement OAuth calls or merge refreshed credentials back into the operator login. Keep the data and sessions volumes together: immutable identity bindings reject mismatched restored state. Only the spawner has the Docker socket. Only the API is published, on host loopback `127.0.0.1:4317`; use a TLS reverse proxy with additional authentication and rate limiting for remote access. Never publicly expose the spawner. The API bearer token grants control of projects and access to transcripts, so treat it as a password.

Sandboxes have no network, read-only root filesystems, a temporary `/tmp`, dropped capabilities, no-new-privileges, 1 CPU, 1 GiB RAM and 128 processes. Only the selected project is mounted writable. Node, Python, git, build tools and ffmpeg are included; dependency downloads and installing extra system tools are intentionally unavailable in v0. Prepare dependencies in the project or extend the sandbox image deliberately. Each model conversation owns its own sandbox, which is stopped when that conversation ends; project files survive but `/tmp` does not. The spawner independently caps concurrent worker containers per chat, including containers still being created. Chats sharing a project share its files; project-level races are not prevented.

On restart the spawner removes leftover containers labeled `quotient.managed=true`; do not run multiple Quotient spawners on the same daemon. SQLite marks unfinished calls/prompts interrupted and preserves CLI session IDs. Services stop active work on SIGTERM. Back up the data and login volumes securely.

## API

Every endpoint needs `Authorization: Bearer <QUOTIENT_TOKEN>`, except `/tools` and `/native-tools`, which accept a short-lived per-call capability available only to the matching MCP child or trusted native hook. Native hooks send tool identity/path and completion state, never file contents.

| Method | Path | Input / output |
|---|---|---|
| GET | `/health` | Version |
| GET | `/chats` | Persistent chat list |
| POST | `/chats` | `{ "workspace": "/projects/example", "model": "claude-opus" }` → chat |
| GET | `/chats/:id` | Chat, prompts and events for ACP history |
| PATCH | `/chats/:id` | `{ "model": "claude-haiku" }`; rejects changes during a turn |
| POST | `/chats/:id/turns` | `{ "prompt": "..." }` → newline-delimited JSON events |
| POST | `/chats/:id/stop` | Cancel active turn |
| GET | `/chats/:id/events` | Persisted events |
| GET | `/usage` | Token totals, current quota windows and last successful subscription observations |
| GET | `/usage/qoder` or `/usage/kimi` | On-demand native subscription lookup; same bearer authentication |

The final prompt event is `{"type":"done","status":"ok",...}` **without a role**. Provider-level `done` events have a role and do not terminate the prompt stream. Worker events carry `workerId`. A 409 rejects a simultaneous turn in the same chat. Keep one API process per database: locking is process-local, not distributed.

## Verification and limits

39 core/ACP automated tests cover configuration, SQLite recovery, event/usage parsing, quota/reset notes, serial/default and opt-in capped workers, budgets, escalation, cancellation, HTTP auth, real stdio MCP/native-hook subprocesses, per-conversation sandbox ownership, path/symlink rejection and subprocess termination. The compiled launcher also passed a real Linux Landlock test for workspace file operations, outside-file reads/truncation/rename and other session homes; this test does not prove distinct-UID deployment or native credential refresh. Native usage tests also cover missing telemetry, authentication, cache/deduplication, persistence, redirects, output bounds, timeouts and child cleanup. Both real provider lookup commands passed through the authenticated API and persisted snapshots, with zero model calls recorded. A real-Claude smoke test passed through the CLI and HTTP API, called MCP `get_usage`, returned `ok` and recorded real tokens plus five-hour/weekly quota percentages.

The server/web and desktop bundles built successfully, and 40 targeted fork regression tests passed. The real web client passed authenticated connection, permitted project creation, a Haiku response through the ACP/core bridge, history restoration, model listing and cancellation checks in Chromium with isolated data. The fork's format/lint/type-check command failed before analysis because its native formatter exited 132; it is not a passing check.

**Docker is unavailable in the implementation environment. Docker builds, container isolation and the live coding spike have not been verified.** Container tests use an injected Docker runner; they are not evidence of live isolation or coding quality. Run the spike on your Docker host before relying on this for coding.

Token budgets stop work when telemetry arrives, not before a provider spends tokens; a response can overshoot the limit. Missing telemetry uses a flagged text-length estimate, never claims zero-cost success. Tool count, time and delegation limits are hard caps. Quota routing is model-directed with a code gate on worker launches; unknown quota does not block a provider, and direct answers remain possible when a subscription is low. There is no measured token-to-quota estimator yet. Quota notes are delivered at the next user turn, not injected mid-generation; use `get_usage` within a turn.

Native shell, skills and native subagents remain disabled in Claude. Native file tools now replace the MCP file wrappers, with private Unix sessions, Landlock, restricted mode and trusted native pre/post-tool hooks. The complete distinct-UID/credential-refresh/resume and native-file-plus-MCP-shell coding spike still needs validation in Docker. Worker parallelism is opt-in and capped at both layers; internet-only sandbox egress and scratch-chat creation are not implemented yet. Worker redirect/interactive questions, automatic instruction updates, evaluation claims and push notifications are also pending. The imported client fork is a first milestone, not complete removal of every upstream subsystem. Users are responsible for their providers' terms of service. No remote repository creation or publishing is part of v0.

## Design docs (target architecture)

| # | Doc | What's inside |
|---|---|---|
| 1 | [Goals & principles](docs/01-goals-and-principles.md) | What it's for, what it isn't, the rules every design choice follows, and the parallelism setting. |
| 2 | [Architecture](docs/02-architecture.md) | Containers, the T3 Code fork, remote access without T3's relay. |
| 3 | [Providers & orchestrator model](docs/03-providers.md) | Adapter layer for each CLI, and choosing any model as orchestrator. |
| 4 | [Execution model](docs/04-execution-model.md) | CLIs in the orchestrator, commands in per-chat sandboxes, T3-style workspaces. |
| 5 | [Routing policy](docs/05-routing.md) | When the orchestrator answers itself and when it delegates. |
| 6 | [Delegation & escalation](docs/06-delegation.md) | Briefs, the escalation block, worker status and review. |
| 7 | [Prompt rewriting](docs/07-prompt-rewriting.md) | How prompts are rewritten for the target model. |
| 8 | [Usage & quota](docs/08-usage-and-quota.md) | Token logging, usage.db schema, quota awareness (pull + push). |
| 9 | [Knowledge layer](docs/09-knowledge.md) | models.md, prompting guides, approved weekly updates. |
| 10 | [Security](docs/10-security.md) | Risks and mitigations. |
| 11 | [Evaluation](docs/11-evaluation.md) | How to prove it beats a single model. |
| 12 | [Roadmap](docs/12-roadmap.md) | Phases from spike to dashboard. |
| 13 | [Open questions & decisions](docs/13-open-questions.md) | Decisions made and what's still open. |
