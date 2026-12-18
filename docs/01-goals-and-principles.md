# Goals & principles

[Index](../README.md) · [Architecture →](02-architecture.md)

---

## Goals

- **Get the most out of my subscriptions.** Spend each subscription's quota where it is worth the most, and avoid hitting limits on one while others sit unused.
- **Use subscriptions, not API keys.** Drive the *official* CLIs (Claude Code, Codex CLI, Gemini CLI, Qoder CLI) in headless mode with my own logins.
- **Model-agnostic master.** Any supported model can be the orchestrator, set in config. Mine is Opus 5.5, but the project is meant to be **open source**, and users may not want Claude.
- **Capability-aware.** Knows which model can do what (image generation, vision, long context, code…).
- **Cost-aware.** Knows, relatively, what will consume more quota than something else.
- **Quota-aware.** Shifts work away from a subscription that is running low.
- **Measured.** Every call is logged with its token usage so decisions are based on data.
- **Fully remote.** Server runs on a VM; I use it from the **T3 desktop app and phone app** as clients.

## Non-goals

- **Parallelizing work or going faster.** Orchestrator parallelism is off by default and opt-in via a setting (I can always run several chats at once); delegation is about using the right subscription, not about speed.
- Running 24/7 autonomous jobs. It runs **only when I ask**.
- Reusing subscription OAuth tokens in third-party apps / proxies (ToS risk). Official CLIs only.
- Exact quota accounting. Relative estimates are enough.

---

## Core principles

| # | Principle | Why |
|---|---|---|
| 0 | **Subscription management, not parallelism** | Success = more done for the same quota across all subscriptions. By default, the orchestrator runs one worker at a time per chat. |
| 1 | **The orchestrator answers by default, delegate only with a reason** | Delegation costs context and orchestrator tokens; it must buy something. |
| 2 | **Context transfer > model choice** | A worker starts cold. A bad brief ruins a good model. |
| 3 | **Stopping early is a valid result** | A fast "I'm blocked" report is cheaper than a forced bad solution. |
| 4 | **Measure, don't guess** | `usage.db` decides what gets delegated by default. |
| 5 | **Humans approve instruction changes** | Self-updating instructions are a prompt-injection surface. |
| 6 | **Credentials never enter sandboxes** | Executed code is untrusted. |

## Parallelism (off by default)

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

[Index](../README.md) · [Architecture →](02-architecture.md)
