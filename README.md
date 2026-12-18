# Quotient — Design Doc

> Status: **planning only (no code or tests yet)** · Last updated: 2026-12-17

One remote orchestrator, powered by **any model the user chooses** (my default: Claude Opus 5.5), that receives any prompt and decides whether to answer itself or delegate to another model running on one of my **existing subscriptions** (Claude, ChatGPT/Codex, Gemini, Qoder…), while being aware of **capabilities**, **relative cost** and **remaining quota**.

> **The point is to manage my subscriptions smarter, not to parallelize work. By default, the orchestrator never spawns agents in parallel** (see [Parallelism](#parallelism-off-by-default)). Each prompt should land on the subscription and model that gets it done well for the least quota, so I get more out of what I already pay for.

---

## Table of contents

1. [Goals & non-goals](#1-goals--non-goals)
2. [Core principles](#2-core-principles)
3. [Architecture](#3-architecture)
   - [3.1 Provider adapter layer](#31-provider-adapter-layer)
   - [3.2 Choosing the orchestrator model](#32-choosing-the-orchestrator-model)
4. [Execution model: "fake" environments](#4-execution-model-fake-environments)
5. [Routing policy](#5-routing-policy)
6. [Delegation & escalation](#6-delegation--escalation)
7. [Prompt rewriting](#7-prompt-rewriting)
8. [Usage tracking](#8-usage-tracking)
9. [Knowledge layer & updates](#9-knowledge-layer--updates)
10. [Security](#10-security)
11. [Evaluation](#11-evaluation)
12. [Roadmap](#12-roadmap)
13. [Open questions](#13-open-questions)

---

## 1. Goals & non-goals

### Goals

- **Get the most out of my subscriptions.** Spend each subscription's quota where it is worth the most, and avoid hitting limits on one while others sit unused.
- **Use subscriptions, not API keys.** Drive the *official* CLIs (Claude Code, Codex CLI, Gemini CLI, Qoder CLI) in headless mode with my own logins.
- **Model-agnostic master.** Any supported model can be the orchestrator, set in config. Mine is Opus 5.5, but the project is meant to be **open source**, and users may not want Claude.
- **Capability-aware.** Knows which model can do what (image generation, vision, long context, code…).
- **Cost-aware.** Knows, relatively, what will consume more quota than something else.
- **Quota-aware.** Shifts work away from a subscription that is running low.
- **Measured.** Every call is logged with its token usage so decisions are based on data.
- **Fully remote.** Server runs on a VM; I use it from the **T3 desktop app and phone app** as clients.

### Non-goals

- **Parallelizing work or going faster.** Orchestrator parallelism is off by default and opt-in via a setting (I can always run several chats at once); delegation is about using the right subscription, not about speed.
- Running 24/7 autonomous jobs. It runs **only when I ask**.
- Reusing subscription OAuth tokens in third-party apps / proxies (ToS risk). Official CLIs only.
- Exact quota accounting. Relative estimates are enough.

---

## 2. Core principles

| # | Principle | Why |
|---|---|---|
| 0 | **Subscription management, not parallelism** | Success = more done for the same quota across all subscriptions. By default, the orchestrator runs one worker at a time per chat. |
| 1 | **The orchestrator answers by default, delegate only with a reason** | Delegation costs context and orchestrator tokens; it must buy something. |
| 2 | **Context transfer > model choice** | A worker starts cold. A bad brief ruins a good model. |
| 3 | **Stopping early is a valid result** | A fast "I'm blocked" report is cheaper than a forced bad solution. |
| 4 | **Measure, don't guess** | `usage.db` decides what gets delegated by default. |
| 5 | **Humans approve instruction changes** | Self-updating instructions are a prompt-injection surface. |
| 6 | **Credentials never enter sandboxes** | Executed code is untrusted. |

### Parallelism (off by default)

**By default, the orchestrator never spawns agents in parallel.** Within a chat, at most one worker runs at a time, and the orchestrator waits for it before doing anything else.

It is a **setting**, not a hard-coded rule, so users who prefer speed can opt in:

```yaml
orchestrator:
  parallelism:
    enabled: false          # default
    max_workers: 1          # per chat; used only when enabled
    native_subagents: false # allow CLIs' own subagent tools (Agent, spawn_agent…)
```

**Scope:** the setting covers only agents spawned by the orchestrator. **I can still run several chats at the same time**; each chat has its own orchestrator session and follows the rule on its own.

**Why off by default:** the project is about spending quota well. Parallel agents burn quota in bursts, make cost harder to attribute and predict, and add coordination overhead that buys only speed, which is not a goal.

**Enforced in code, not just in prompts** (an instruction can be ignored, a lock cannot). The setting drives each layer:

| Layer | Enforcement |
|---|---|
| **Spawner** | Limit **per chat**: at most `max_workers` running workers per orchestrator session (1 when disabled). Requests above the limit are refused. Other chats are unaffected. |
| **Orchestrator** | When disabled, waits for the current worker to finish or escalate before doing anything else. Its instructions are rendered with or without fan-out guidance depending on the setting. |
| **Native subagent tools** | Unless `native_subagents: true`, disabled in every CLI session (orchestrator and workers): e.g. Claude Code `--disallowedTools Agent`, Codex `spawn_agent` / multi-agent features off, equivalents in Gemini and Qoder. No CLI may fan out internally. |
| **Fork** | T3 Code's multiple user chats are kept. Orchestrator-initiated fan-out (several child threads from one chat) is gated by the setting instead of removed. |

Side benefits: cleaner per-call usage attribution and more predictable quota per chat. Concurrent chats on the same CLI are not a login problem: all CLIs live in the orchestrator with a single login store per CLI, and T3 Code already runs multiple conversations on one CLI (e.g. one Codex app-server process hosting several threads).

---

## 3. Architecture

Base: a **stripped fork of [T3 Code](https://github.com/pingdotgg/t3code)** (MIT) running in server mode (`t3 serve`) on the VM. The **desktop app and phone app are kept as clients** of that remote server; only the parts of the desktop app and web UI I don't use are stripped. T3's provider support is limited, so the fork adds **its own provider adapter layer** (see [3.1](#31-provider-adapter-layer)) that makes adding a CLI a matter of writing one adapter.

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

### Remote access without T3's relay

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

### 3.1 Provider adapter layer

Goal: support **many CLIs, better than T3 does**, with every provider behaving the same way for the orchestrator. Each CLI gets one adapter implementing a common interface:

| Capability | What the adapter must provide |
|---|---|
| **Sessions** | Start, resume, send a message, stop. Several conversations on one CLI (multiplexed when the CLI supports it, e.g. Codex app-server). |
| **Event stream** | Normalized events: text, tool call, tool result, error, done. |
| **Usage** | Tokens per call extracted from the CLI's output → `usage.db` (or `estimated` fallback). |
| **Limits** | Detect rate-limit / quota-exhausted errors and report them in one standard form. |
| **Auth** | Logged in or not, and which plan, so the orchestrator never routes to a dead subscription. |
| **Tool control** | Disable native shell and native subagents, plug in the MCP `exec` tool. |
| **Capabilities** | Declares what it can do (vision, image gen, context size, models), cross-checked against `models.md`. |

Adding a provider = writing one adapter + a `models.md` entry, with no change to routing, usage or sandbox code.

**Provider order (based on my subscriptions):**

| Priority | Provider | Status |
|---|---|---|
| 1 | **Claude Code** (Opus / Sonnet / Haiku) | Have it, works today |
| 2 | **Codex** (ChatGPT) | Subscription planned soon |
| 3+ | Gemini CLI, Qoder CLI, others | Later, only if I subscribe |

### 3.2 Choosing the orchestrator model

The orchestrator is **not tied to Claude**. Any provider with an adapter can fill the role, selected in config:

```yaml
orchestrator:
  provider: claude        # claude | codex | gemini | qoder | …
  model: opus-5.5
```

**Requirements** (declared by the adapter as `can_orchestrate`):
- headless mode with resumable sessions,
- MCP tool support (spawner, `exec`, usage),
- reliable tool calling and long-context reasoning.

Adapters that don't meet these can still be **workers**, just not the orchestrator.

**Keeping it provider-neutral:**
- **One source of truth for instructions** (`knowledge/orchestrator/`), written in plain Markdown, not Claude-only "skills". The adapter renders it into whatever the CLI reads: `CLAUDE.md` for Claude Code, `AGENTS.md` for Codex, `GEMINI.md` for Gemini, or a system prompt.
- **No Claude-specific tool names** in routing logic. Everything goes through the adapter interface.
- **Self-routing is normal:** the orchestrator's own provider appears in `models.md` like any other, so a Codex orchestrator can delegate to GPT-mini, and a Claude orchestrator to Sonnet.
- **The prompting guide matters both ways:** instructions are tuned to the orchestrator's model, and briefs are rewritten for the *target* model.
- **The eval set compares orchestrator models**, so users can see which one routes best for their subscriptions.

**Until ChatGPT arrives**, the orchestrator already earns its keep inside Claude alone: routing between **Opus, Sonnet and Haiku** on the same subscription is the main quota lever. The multi-provider design is built from day one, but routing logic is exercised with Claude models first.

---

## 4. Execution model: "fake" environments

The CLIs run in the orchestrator, but their **effects** happen in a per-conversation sandbox container.

| CLI action | How it's redirected |
|---|---|
| **Shell commands** | Native shell tool disabled (`--disallowedTools Bash`, `excludeTools`, …). Replaced by an MCP `exec(cmd)` tool → spawner → `docker exec conv-<id> bash -c "…"`. |
| **File read/edit** | Native file tools kept (models are trained on them). The chat's workspace is mounted at the **same path** in the orchestrator and in the sandbox, so both see the same files. |
| **Web fetch/search** | Runs in the orchestrator (not isolated — known limitation). |

```
orchestrator
├── chat A  cwd=/projects/foo ──────┐ same path, same files
│      exec() → spawner ───────────┼──→ conv-A sandbox (mounts /projects/foo)
└── chat B  cwd=/scratch/2026-…-b ─┼──→ conv-B sandbox (mounts /scratch/2026-…-b)
```

**Workspaces work exactly like T3 Code:** a chat belongs to a **project** (any folder, git or not, optional worktrees) or to a **scratch** folder for chats without a project. Nothing is tied to git. The sandbox mounts only that chat's folder. Chats in the same project share its folder, as in T3 Code.

Each chat runs at most `max_workers` worker sandboxes at a time (1 by default); separate chats can always run in parallel.

**Benefits:** credentials stay out of sandboxes, the orchestrator sees every transcript, sandboxes need no CLI (one general-purpose image), usage logging is centralised.

**Caveats:**
- CLI file tools run in the orchestrator → each session runs as **its own Unix user** limited to its chat's workspace folder; credentials readable only via a dedicated group; CLI deny rules as a second layer.
- Built-in CLI sandboxes (e.g. Codex) must be relaxed — the container is the isolation.
- Orchestrator is a single point of failure → sessions resumable (`--resume`), volumes outside the container.

> **First milestone:** validate this with Claude Code alone (shell disabled + MCP exec + shared volume) and check it codes as well as with its native shell.

---

## 5. Routing policy

Default: **the orchestrator answers.** Delegate when one of these applies (examples below assume a Claude orchestrator):

| # | Trigger | Example |
|---|---|---|
| 1 | **Quota balancing** | Orchestrator's subscription above **90%** of its window (configurable) → shift work to a subscription with room left |
| 2 | **Cheaper model is enough** | Task a cheaper model can handle (e.g. Sonnet), large vs. its brief, verifiable ("implement feature + tests") → **full delegation to Sonnet**, with escalation |
| 3 | **Missing capability** | Image generation, a model clearly better at X per `models.md` |
| 4 | **Second opinion** | Cross-family review of code or a plan |
| 5 | **Explicit request** | "Ask Gemini to…" |

By default, one task goes to one model at a time. Splitting work across agents running at the same time only happens if parallelism is enabled (see [No parallelism](#parallelism-off-by-default)).

Do **not** delegate: short Q&A, tasks heavily dependent on conversation context, small edits where the brief would be longer than the work.

**Variant:** for a prompt a cheaper model can fully handle, the orchestrator only triages and that model handles it end to end.

**Budget per prompt:** max number of conversations and tokens; above it, ask me. Starts with a conservative default (a few delegated conversations per prompt), then tuned from `usage.db`.

**Generated files:** images and previews are shown **inline in the chat**, with a download link for other files.

---

## 6. Delegation & escalation

Every brief includes the original prompt, the rewritten task, the relevant context/files, the expected output, and the escalation block below.

### Three exits

1. **Recon** — read brief + relevant files, change nothing → go, or report immediately.
2. **Stop signals** (measurable, not "I feel stuck"):
   - same failure 3× with different approaches
   - needs a decision the brief doesn't cover
   - real scope clearly larger than announced
3. **Structured report** so the orchestrator resumes without redoing the investigation.

### Escalation block (appended to every brief)

```text
Before you start, take a quick look: read the brief and the relevant files,
without changing anything. If the brief is ambiguous or contradicts what you
see, or if the task is clearly bigger than described, stop and report it
right away. A fast report is more useful than a long attempt, because it
lets the orchestrator send the task to the right model or clarify the brief.

While you work, stop and report if:
- the same problem fails 3 times despite different approaches,
- you need a decision that the brief doesn't cover,
- the real scope is clearly bigger than announced.

Stopping in these cases is a good result, not a failure: the orchestrator
would rather know quickly than get a forced solution. Otherwise, go all the
way, including checking your own work (tests, build).

If you stop, report:
- STATUS: blocked | needs decision | scope too large
- What you checked and what you found
- What you tried, and why it failed
- What would unblock you (information, decision, more capable model)
- The state of the files (what was changed)
```

### Worker status

The orchestrator can check on a running worker at three levels, cheapest first:

| Level | How | Cost to the worker |
|---|---|---|
| **1. Passive snapshot** (default) | `get_worker_status(id)`: the server builds it from the worker's event stream (current step, last tool calls, files changed, tokens used, elapsed time, time since last progress, repeated failures). | **None**: the worker is not touched. |
| **2. Worker progress notes** | The worker calls a `report_progress(step, done, next)` MCP tool at milestones (asked for in every brief). Shown in the snapshot. | A few tokens per milestone. |
| **3. Ask the worker** | `ask_worker(id, question)` sends a message into its session, answered at its next turn boundary. | Real tokens + interrupts its flow. **Rare use only.** |

**Waiting with check-ins.** Since the orchestrator waits for its worker (parallelism off), it uses `wait_worker(id, timeout)`: it returns when the worker finishes or escalates, or after the timeout with a status snapshot, so the orchestrator can keep waiting, redirect or stop.

**Control actions:**
- `redirect_worker(id, instruction)`: new instruction delivered at the next turn boundary.
- `stop_worker(id)`: stop it; files stay as they are and the snapshot is kept for the report.

**Automatic alerts** (pushed like usage notes): no progress for N minutes, the same command failing repeatedly, or the worker's tokens passing its share of the budget. The orchestrator hears about a stuck worker without having to ask.

### Review policy

- Read the summary + diff, not the full transcript (transcript available if needed).
- Deep review only when stakes justify it (security, architecture, sensitive code).

---

## 7. Prompt rewriting

- **Purpose:** add missing context and constraints, make the expected output explicit. Not style tricks — current models need fewer "techniques", and some old ones hurt.
- **Per target model:** rewrite following that model's current prompting guide (`knowledge/guides/<provider>.md`).
- **Always attach the original prompt** to avoid drifting from what I meant.
- Explain *why* in instructions rather than shouting rules (Claude follows reasoned instructions better).

---

## 8. Usage tracking

Every call goes through the orchestrator, which records usage from each CLI's JSON output.

| CLI | Source |
|---|---|
| Claude Code | `claude -p --output-format json` (+ session logs as backup) |
| Codex | `codex exec --json` turn events |
| Gemini CLI | `--output-format json` → `stats` |
| Qoder | TBD — fallback: estimate from text length, flagged `estimated` |

> Field names change between CLI versions — verify at build time.

### Schema (draft)

```sql
prompts(
  id, ts, original_text, rewritten_summary, total_tokens
)

conversations(
  id, prompt_id, cli, model, task_type,      -- code, image_gen, vision, research…
  created_at, closed_at, status              -- ok / failed / quota_hit / escalated
)

calls(
  id, conversation_id, ts, duration_ms,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
  estimated BOOLEAN,
  outcome                                    -- ok / error / rate_limited
)

quota_snapshots(
  ts, subscription, window, percent_used, source
)
```

The orchestrator's own usage is logged too (`cli = 'orchestrator'`).

### What it enables

- **Breakdown:** tokens per subscription, task type, original prompt.
- **Cost per task type:** average tokens per task per CLI → feeds `models.md`.
- **Quota matching:** correlate tokens with `quota_snapshots` → per-model weights ("1M Opus tokens ≈ N% of the window"). Approximate, but enough to **rank** options.
- **Rate-limit history:** when each subscription blocked and after how much.

Access: read-only SQL tool for the orchestrator ("what used the most this week?"), optional dashboard page.

### Quota awareness: pull + push

Quota is tracked **automatically**, from every source available: the CLIs' usage commands (e.g. `/usage`), rate-limit errors, and token-based estimates in between.

The orchestrator learns about it in two ways:

| Mode | How | When |
|---|---|---|
| **Pull** | MCP tool `get_usage()` → current % per subscription window, plus what this conversation has used so far | Whenever the orchestrator wants detail before a decision |
| **Push** | The server injects a short note into the orchestrator's context | Only when a **threshold is crossed**, not every turn |

**Push thresholds** (configurable):
- a subscription window crosses **every 5% step** (5%, 10%, 15%…; step configurable),
- this conversation crosses 50% / 80% of its per-prompt budget,
- a subscription gets rate-limited or recovers.

**Push note format**, kept to a line or two so it costs almost nothing:

```text
[usage] Claude Pro 5h window: 76% (was 52%) · resets in 1h40
[usage] This conversation: 41k tokens · 2/4 delegations · 55% of budget
```

Why 5% steps: a note is ~30 tokens, so even 20 notes per window cost almost nothing, and fine-grained updates let the orchestrator plan earlier. To keep it clean:
- **at most one note per turn**, carrying only the latest values (several steps crossed during one turn are merged),
- delivered at the **start of the orchestrator's next turn**, never mid-generation,
- no note if nothing crossed a step.

Crossing points are when a routing decision can change. The hard limits (budget, switch threshold) are still **enforced in code**; the notes only let the orchestrator plan ahead instead of hitting a wall.


---

## 9. Knowledge layer & updates

```
knowledge/
├── models.md            capabilities, context size, relative cost weight, quota window, strengths
├── guides/
│   ├── anthropic.md     current prompting best practices
│   ├── openai.md
│   ├── google.md
│   └── qoder.md
└── orchestrator/        provider-neutral Markdown, rendered per CLI (CLAUDE.md / AGENTS.md / GEMINI.md…)
    ├── routing.md
    ├── rewrite.md
    └── delegate.md      brief template + escalation block
```

- **`models.md` is built from real CLI tests**, not marketing pages — CLIs expose less than the web apps (image gen, deep research, etc. may be missing).
- Cost weights are **updated from `usage.db`**.
- **Weekly updater** re-reads official prompting docs and **proposes a diff; I approve** before it applies.

---

## 10. Security

| Risk | Mitigation |
|---|---|
| Executed code steals CLI credentials | Credentials only in orchestrator; sandboxes have none |
| Prompt-injected agent reads credentials via file tools | Per-session Unix user, path deny rules |
| LLM controls Docker | No socket in orchestrator; spawner exposes whitelisted actions only (images, CPU/RAM limits, no privileged) |
| Sandboxes reach each other | Isolated networks; internet only |
| Poisoned instruction updates | Updater proposes diffs, human approves |
| Runaway loops burning quota | Per-prompt budget, ask above it |
| Quota bursts from fan-out | Parallelism off by default; when on, capped by `max_workers` and still bound by the per-prompt budget |
| ToS | Official CLIs only, on-demand use, no OAuth reuse in third-party proxies |

---

## 11. Evaluation

- **Eval set:** 10–20 typical prompts.
- Run each with **the orchestrator model alone** vs. **orchestrated** (incl. full delegation to cheaper models).
- Run the same set with **different orchestrator models** to compare routing quality.
- Compare **quota used per subscription** (including orchestrator overhead) and **result quality**. The headline metric: how much work I get done before any subscription hits its limit.
- Task types where delegation wins at equal quality become default delegations in `models.md`.
- Track escalation rates per model to tune the "3 failures" threshold.

---

## 12. Roadmap

| Phase | Deliverable |
|---|---|
| **0 — Spike** | Claude Code with shell disabled + MCP `exec` into a container + shared volume. Does it code as well? |
| **1 — Fork** | Fork T3 Code into a new repo named **quotient**, described as "a fork of T3 Code" (unofficial); this design doc moves into its `docs/`. |
| **1b — Map** | Map T3 Code (`apps/server` adapters, thread lifecycle); list which desktop/web UI features I actually use and strip the rest; `t3 serve` on the VM; desktop + phone connected to it |
| **2 — Sandboxes** | Spawner service + MCP tool; per-conversation containers; per-session Unix users |
| **3 — Usage** | `usage.db`, logging per CLI, read-only SQL tool |
| **4 — Knowledge** | `models.md` from real tests, guides, provider-neutral orchestrator instructions + per-CLI rendering |
| **5 — Multi-CLI** | Adapter layer proven on Claude, then Codex as soon as I have ChatGPT; Gemini/Qoder only if I subscribe |
| **6 — Eval & tune** | Eval set, quota weights, thresholds, weekly updater with approval |
| **7 — Dashboard** | Optional usage page, visible in the desktop and phone apps |

---

## 13. Open questions

- Subscriptions: **Claude Pro today, ChatGPT Plus soon.**
- Default orchestrator on Claude Pro (Opus always vs. **Sonnet, escalating to Opus**): **decided by the eval set**, Opus until then. Also verify Opus 5.5 availability/limits in Claude Code on Pro.
- Host: any Linux machine with Docker (location doesn't matter). Size it for one orchestrator + a few light sandboxes.
- Which capabilities are actually available in each CLI (image gen, vision)?
- Does Qoder CLI expose token usage?
- Sandbox image: usage is broad (code, research, images, everything), so start with **one general-purpose image** (common languages, build tools, media tools) and let chats install extras inside their sandbox. Split into specialised images only if it gets too big.
- Quota: **automatic, pull + push** (see [Quota awareness](#quota-awareness-pull--push)). To check: what each CLI's usage command actually exposes in headless mode.
- Switch threshold set to **90%**: little headroom for direct use outside the orchestrator, and quota estimates are approximate, so watch for limits being hit early; lower it if that happens.
- Mobile: **Android only** (signed APK, own app ID). No iOS build, no Apple developer account.
- Desktop: **Linux and Windows** builds only (no macOS).
- Open-sourcing: **MIT license** (decided; T3 Code's copyright notice kept), project name **Quotient** (decided; npm `quotient` is taken and the name is common, so the npm package / CLI may need a variant like `quotient-ai`; check for existing trademarks in software), and a clear note that each user is responsible for their providers' terms of service.
