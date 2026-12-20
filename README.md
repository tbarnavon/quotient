# Quotient

> **v0: Claude-first core and unofficial T3 client fork** · 2026-12-18 · MIT

Choose **Orchestrator** to let an LLM select models and subscriptions for the task. **Efficient** is the default and minimizes total effort and quota while meeting the task’s quality bar. **Fast** prioritizes completion time and can run independent workers in parallel when enabled. Choose a specific model to run it directly. Separate chats may run concurrently.

This repository contains the execution core and the actual T3 source fork in `t3/`, pinned to `fd984a52213a027cbe6713fbd8408e4e2e38d5ea`. Quotient is **unofficial and not affiliated with, endorsed by, or maintained by T3 Tools, Inc.** The client uses its own branding and an authenticated ACP bridge to the core. See [fork scope and boundaries](t3/STRIPPED.md).

## Included

- Claude Code subscription login, normalized streaming events, persistent session resume and cancellation. Opus/Sonnet/Haiku are configurable aliases, not fixed version guesses.
- Authenticated HTTP API and CLI client; persistent chats, transcripts and SQLite `usage.db` (including orchestrator overhead and cached tokens).
- Native Claude Read/Write/Edit/Glob/Grep/NotebookEdit in a Linux session boundary; scoped MCP shell execution, usage and worker start/status/wait/stop, progress and escalation tools.
- Persistent per-session Unix identities and private CLI homes, Landlock ABI 3+, native restricted mode and pre-execution capability/budget checks. No same-user model-execution fallback.
- Per-chat and per-tool locks, no recursive delegation, observed-token/tool-call/delegation/time limits, quota-window notes at 5% steps. Unknown quota stays unknown; expired windows do not become fictional zero-percent estimates.
- Expandable **Orchestrator summaries** in chat activity. Each reports the coordinating model and subscription, worker choices and their stated reasons, measured and estimated tokens, elapsed time, parallel worker count and observed quota holds. Direct-model turns skip the summary.
- **Orchestrator run** activity shows worker progress, approvals and quota blocks as they happen. Run checkpoints keep completed worker results across restarts. After an interruption or a quota failure, send `Continue where you left off.` in the same Orchestrator chat. If a command or edit may have been interrupted, the run flags it for inspection before work is repeated. Earlier approvals never authorize a recovered operation.
- Separate Docker spawner, fixed image, workspace-root allowlist, no credentials/socket in sandboxes, no native CLI tools, no host-shell fallback.
- On-demand Qoder and Kimi Code subscription usage lookup, separate from model execution; successful observations persist alongside token accounting.
- Dedicated execution adapters for Claude Code, Codex, Qoder CLI and Kimi Code. Codex, Qoder and Kimi each require an explicit executable entry and use scoped MCP tools for project access.
- Resume at reset in the T3 client when an ACP provider supplies a reset time or an exhausted quota window supplies one. A limit without a known reset can be resumed manually.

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
npm start -- usage --provider qoder --account work
npm start -- usage --provider kimi
npm start -- usage
```

Sign in to the official CLIs on the **API server**. Lookup was previously checked with Qoder CLI **1.2.0**, Kimi Code **2.9.0**, and Linux's `script` utility. The Compose image includes the execution versions below. Set trusted usage executables with `usage_lookup: { qoder: /absolute/path/to/qodercli, kimi: /absolute/path/to/kimi }`.

Quotient refreshes configured Qoder accounts on startup and every minute using each account's configured credential home. The Qoder CLI's usage control request reads account-wide usage and its current credit pools without sending a model prompt. Older or unavailable structured responses fall back to `/usage` via a Linux PTY. Routing uses the reported account-wide limit and the configured switch threshold. An exhausted individual credit pool does not block routing. Plan expiration does not establish a credit-reset schedule.

Kimi's official `web --json` service provides subscription windows through its authenticated loopback usage endpoint. Its ephemeral local token stays in memory, and the official CLI owns cloud authentication.

Lookups are bounded to 45 seconds, concurrent requests are deduplicated per account, and results are cached for 30 seconds. Read the returned `status` (`ok`, `login_required`, or `unavailable`). Successful provider snapshots appear in ordinary `usage` with an `observedAt` timestamp. Qoder percentages become unknown after three minutes without a fresh snapshot.

## T3 client fork

The nested workspace supports Node 26.14+ on the Node 26 release line and uses pnpm **12.26.0**. Use Node **26.15.1** for the same patched version as the client image. The core supports Node 24+. An optional local install is picked up by the launcher:

```sh
mkdir -p .quotient/toolchain
npm install --prefix .quotient/toolchain --no-save node@26.15.1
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

Open the pairing URL printed by the fork server in your browser and keep the link private. Select a project allowed by `workspace_roots`. The Quotient model picker defaults to **Orchestrator** with **Efficient** selected. **Fast** appears when `orchestrator.parallelism.enabled` is true and `max_workers` is at least two. In **Settings → Providers → Quotient**, use **Orchestrator model** to choose which model coordinates both modes. The server saves the selection and uses it from the next Orchestrator turn. Until a model is saved, Quotient uses `orchestrator.model` from its YAML configuration. The coordinator decides when to answer directly or delegate to the configured models and subscriptions. Choose a named model in the picker for direct execution. Text prompts stream through the core, which owns chat history and cancellation. Use the same absolute workspace paths on the server and in the core.

`npm run fork:dev -- --config quotient.yaml` starts the upstream development runner with an explicit isolated home and no live-database seeding. `.quotient/t3/bridge.json` holds the API credential with mode `0600`; it is server-side, never shipped to web/mobile clients. The launcher preserves unrelated settings and configures the dedicated Quotient driver and model defaults on each launch. A denied usage-access setting stays denied. Do not use `~/.t3/userdata` or upstream release/update scripts. Keep the fork server private; use TLS and additional access controls for remote connections.

Desktop is configured as a remote client, with local/WSL backends and auto-updates disabled. Android source uses `dev.quotient.app`, its own scheme, no upstream EAS ownership and no OTA updates; producing a signed APK requires your own signing setup. Neither native desktop installers nor an Android device build have been verified.

**User-operated terminal, git/worktree, file editing and integration actions in the T3 UI run on the host.** Only model-side tools routed through Quotient use its sandbox policy. The client server and its human operators are trusted. The production server registers the dedicated Quotient driver. Titles are generated on request, and source-control writing and voice cleanup use the configured subscription model. The production server omits hosted Connect, guest, external-agent MCP, peer-pairing, device proxy, telemetry proxy and webhook HTTP routes. Some upstream RPCs, client surfaces and source packages remain. See [STRIPPED.md](t3/STRIPPED.md) and [fork attribution](t3/README.md).

## Docker deployment

### Disposable test stack

Run this on a Linux host with Docker Engine 26 or newer and Compose. The stack builds the core, T3 client, spawner, and sandbox images from the checkout with `quotient.test.yaml` in the application images. Projects, scratch work, credentials, sessions, and application state use named volumes. The spawner connects to the host Docker socket. The API and T3 client bind to host loopback ports `44317` and `44319`.

```sh
cp -n .env.example .env
# Fill QUOTIENT_TEST_TOKEN and QUOTIENT_TEST_SPAWNER_TOKEN in .env.
# Run openssl rand -hex 32 separately for each value.
docker compose -f compose.test.yaml up -d --build
docker compose -f compose.test.yaml exec orchestrator qodercli login
docker compose -f compose.test.yaml exec client node t3/apps/server/dist/bin.mjs auth pairing create \
  --base-dir /fork-state --base-url http://127.0.0.1:44319
```

Open the pairing link and use `/var/tmp/quotient-test/projects/smoke` as the workspace. The test config defaults to Qoder with Efficient and Fast available. For a second Qoder subscription, sign into the named account from a separate credential home. The quota commands below make no model calls.

```sh
docker compose -f compose.test.yaml exec orchestrator sh -c \
  'install -d -m 700 /home/node/accounts/qoder-second && HOME=/home/node/accounts/qoder-second QODER_CONFIG_DIR=/home/node/accounts/qoder-second/.qoder qodercli login'
docker compose -f compose.test.yaml exec orchestrator node dist/src/cli.js usage --provider qoder
docker compose -f compose.test.yaml exec orchestrator node dist/src/cli.js usage --provider qoder --account second
```

Open **Usage → Quotient usage** and refresh to see both snapshots. The same test config exposes Claude, Codex, and Kimi after you sign into each CLI in the orchestrator container. Use the login commands below with `docker compose -f compose.test.yaml exec orchestrator`. Use `docker compose -f compose.test.yaml down` to stop the stack and preserve its sessions and usage for a restart check.

### Standard deployment

Use one Linux Docker host with Engine 26 or newer and one spawner instance. The standard images include `quotient.example.yaml` as their configuration. Compose initializes named project and scratch volumes at `/projects` and `/scratch`. Create or clone projects into `/projects` from the client container, and give imported files and directories group write access for the sandbox GID (default 1000). Each sandbox mounts its selected project directory from the volume. If you have files in the old host-bound folders, copy them into the new volumes to use them from this deployment.

Edit `quotient.example.yaml` before rebuilding if you need a custom standard deployment. Keep its workspace and scratch paths in sync with the Compose volume destinations.

```sh
# Set QUOTIENT_TOKEN and QUOTIENT_SPAWNER_TOKEN in .env.
docker compose up -d --build
docker compose exec client node t3/apps/server/dist/bin.mjs auth pairing create \
  --base-dir /fork-state --base-url http://127.0.0.1:4319
```

Compose builds the core and the fork server as separate services. The core API binds to host loopback on port `4317` and the fork server on `4319`. Use the printed one-time pairing link with the browser or a remote client. For remote access, put a TLS reverse proxy with additional authentication and rate limiting in front of port `4319`, and use the proxy's public URL as `--base-url` when creating a pairing link. Keep the core API and spawner private.

Open **Settings → Providers → Add provider** to add Claude, Codex, Qoder, or Kimi. On desktop and web, setup accepts an optional native model ID. Quotient saves the model on the core server and makes it available to both the standalone chat provider and Orchestrator. The **Quotient** chat entry shows Orchestrator. Use **Orchestrator model** in Quotient’s settings to select its coordinator.

In **Settings → Providers**, open a provider and choose **Sign in**. Open the official sign-in link on your device. For Claude, paste the browser's one-time code back into Quotient. For ChatGPT and Kimi, enter the device code on the provider's page. For Qoder, approve access in the browser and wait for Quotient to confirm sign-in. ChatGPT accounts may need to enable device code authorization in their security settings first.

The official CLI saves the login in the core server's credential volume. Each provider has one default login shared by its standalone instances and Orchestrator. Existing conversations retain their isolated login state. The CLI remains available for manual sign-in and sign-out.

```sh
docker compose exec orchestrator claude auth login
docker compose exec orchestrator codex -c 'cli_auth_credentials_store="file"' login --device-auth
docker compose exec orchestrator qodercli login
docker compose exec orchestrator kimi login
```

Existing YAML models and named credential homes remain supported. Kimi token accounting uses estimates when the CLI reports only context usage.

When Kimi reports a quota failure without a reset timestamp, Quotient checks the same private login's native usage endpoint for exhausted windows. Resume at reset becomes available when the provider supplies usable timing.

The operator's native Claude login is persisted in `claude-home`, transcripts and usage in `data`, private per-session CLI homes in `sessions`, and fork settings and pairing state in `fork-state`. The login's `.claude/.credentials.json` and `.claude.json` must not be world-readable. On first use, native state is copied opaquely into the selected private home with its dedicated UID and credential group. The official CLI owns authentication and refresh there, and resume reuses that home. Quotient does not implement OAuth calls or merge refreshed credentials back into the operator login. Keep the data and sessions volumes together so immutable identity bindings can reject mismatched restored state. Only the spawner has the Docker socket. The API bearer token grants control of projects and access to transcripts, so treat it as a password.

Sandboxes have no network, read-only root filesystems, a temporary `/tmp`, dropped capabilities, no-new-privileges, 1 CPU, 1 GiB RAM and 128 processes. Only the selected project is mounted writable. Node, Python, git, build tools and ffmpeg are included; dependency downloads and installing extra system tools are intentionally unavailable in v0. Prepare dependencies in the project or extend the sandbox image deliberately. Each sandbox runs with its conversation’s persisted Unix UID. Successful chat turns can reuse the chat sandbox until its idle timeout. Worker sandboxes close when workers finish. Stopping a sandbox clears `/tmp` and preserves project files. The spawner independently caps concurrent worker containers per chat, including containers still being created. Chats sharing a project share its files; project-level races are not prevented.

On restart the spawner removes containers labeled for its installation. Compose scopes recovery by project name and configured data directory. Standalone spawners with identical data-directory strings on the same daemon need distinct, stable `QUOTIENT_INSTALLATION` values. SQLite marks unfinished calls/prompts interrupted and preserves CLI session IDs. Services stop active work on SIGTERM. Back up the data and login volumes securely.

## API

Every endpoint needs `Authorization: Bearer <QUOTIENT_TOKEN>`, except `/tools` and `/native-tools`, which accept a short-lived per-call capability available only to the matching MCP child or trusted native hook. Native hooks send tool identity/path and completion state, never file contents.

| Method | Path | Input / output |
|---|---|---|
| GET | `/health` | Version |
| PATCH | `/settings/orchestrator` | `{ "model": "claude-sonnet" }` → save the coordinating model |
| POST | `/settings/native-provider` | `{ "provider": "qoder", "model": "Efficient" }` → register an explicit adapter model and return the shared catalog |
| GET | `/chats` | Persistent chat list |
| POST | `/chats` | `{ "workspace": "/projects/example" }` → Efficient Orchestrator chat. Pass `model` for direct execution or `orchestrator_mode: fast` when enabled. |
| GET | `/chats/:id` | Chat, prompts, events and run checkpoints for ACP history |
| PATCH | `/chats/:id` | Change `model` or `orchestrator_mode` between turns |
| POST | `/chats/:id/turns` | `{ "prompt": "..." }` → newline-delimited JSON events. Pass `resume: true` to continue the latest interrupted or quota-blocked Orchestrator run. |
| POST | `/chats/:id/stop` | Cancel active turn |
| GET | `/chats/:id/events` | Persisted events |
| GET | `/chats/:id/runs` | Saved Orchestrator runs, also available via `runs --chat UUID` |
| GET | `/usage` | Token totals, current quota windows and last successful subscription observations |
| GET | `/usage/dashboard` | Subscription totals and Efficient/Fast run metrics. Accepts a start-inclusive `from` and end-exclusive `to` in epoch milliseconds. |
| GET | `/usage/qoder` or `/usage/kimi` | On-demand native subscription lookup; same bearer authentication |

The final prompt event is `{"type":"done","status":"ok",...}` **without a role**. Provider-level `done` events have a role and do not terminate the prompt stream. Worker events carry `workerId`. A 409 rejects a simultaneous turn in the same chat. Keep one API process per database: locking is process-local, not distributed.

Orchestrator turns write an `orchestrator_summary` event before the final `done`. The chat and CLI use this event for the per-turn routing and usage breakdown. Repeated tool failures count observed attempts after the first failure. Quota observations describe reported subscription windows.

The `orchestrator_run` stream event updates the run activity row. The LLM coordinator can replan or pause after it observes a worker quota block. A pause with a known reset uses T3’s existing **Resume at reset** flow. Each continuation is a new turn linked to the saved run with a fresh turn budget.

Open **Usage** on web, desktop, or Android to see **Quotient usage** for the selected environment and period. The dashboard reads stored usage and the latest reported quota windows. Mode comparisons include failed and cancelled attempts, and a resumed turn counts as a separate attempt. Average elapsed time uses recorded wall-clock timing, including for parallel runs. Subscription totals include recorded direct-model and auxiliary calls, while mode totals cover Orchestrator turns.

## Android push setup

1. In your own Firebase project, enable the Cloud Messaging API and add an Android app for `dev.quotient.app`. Use the matching `.development` or `.preview` package for those builds. Set `QUOTIENT_ANDROID_GOOGLE_SERVICES_FILE` to the downloaded `google-services.json` path before Android prebuild and rebuild the APK. For the GitHub Actions APK, set the repository variable `QUOTIENT_ANDROID_GOOGLE_SERVICES_JSON` to the Android app configuration. [Expo Android configuration](https://docs.expo.dev/push-notifications/fcm-credentials/)
2. Set `QUOTIENT_FCM_CREDENTIALS_FILE` in the T3 server environment to the path of a service-account JSON key with permission to send FCM messages for that project. For Docker Compose, mount it read-only and set the in-container path on the `client` service. Keep the key out of the APK and the repository. Restart the server after configuring it. [FCM server authorization](https://firebase.google.com/docs/cloud-messaging/send/v1-api)
3. Pair Android with the server, then open **Settings → Notifications** and turn on alerts for that environment. Approvals open the matching request when it is still pending. Finished runs alert in the background. Automatic quota resumes stay quiet.

## Verification and limits

The core suite covers budgets, approvals, Linux filesystem isolation, worker interactions, scratch chats, read-only usage queries, artifact ownership, evaluation fixtures, and the approval-based knowledge updater. Use `npm test` for local verification. Fixture tests use an injected Docker runner. Native sandbox execution, credential refresh across resumed sessions, and the coding-quality evaluation still need a Docker host and an authenticated provider.

Token accounting uses CLI telemetry when available and marks text-length estimates when it is missing. A provider can spend tokens before its telemetry arrives, so a response can overshoot its budget. Quota notes are delivered at the next user turn. `get_usage` is available within a turn. Relative model costs remain uncalibrated.

Native Claude file tools use a private Unix identity, Landlock, and pre/post-tool hooks. The Codex process runs outside the project directory with its private CLI home and a single executable allowed by Landlock. Both adapters send workspace commands through the sandbox. Networkless sandboxes are the only supported mode. The fork still needs complete upstream source stripping, Android FCM push, and client wiring for core attachments and artifacts. Native installer and Android device validation remain outstanding.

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
