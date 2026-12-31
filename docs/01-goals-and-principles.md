# Goals & principles

[Index](../README.md) · [Architecture →](02-architecture.md)

---

## Goals

- **Get the most out of existing subscriptions.** Spend each subscription's quota where it is worth the most, and avoid hitting limits on one while others sit unused.
- **Use subscriptions through official CLIs.** Drive Claude Code, Codex CLI, Qoder CLI and Kimi Code in headless mode with the user's own logins.
- **Model-agnostic master.** Any supported model can be the orchestrator, set in config. The default is Opus, but the project is meant to be **open source**, and users may not want Claude.
- **Capability-aware.** Knows which model can do what (image generation, vision, long context, code…).
- **Cost-aware.** Knows, relatively, what will consume more quota than something else.
- **Quota-aware.** Shifts work away from a subscription that is running low.
- **Measured.** Every call is logged with its token usage so decisions are based on data.
- **Fully remote.** The server runs on any Docker host; the **desktop app and phone app** are its clients.

## Non-goals

- Running 24/7 autonomous jobs. It runs **only when I ask**.
- Reusing subscription OAuth tokens in third-party apps / proxies (ToS risk). Official CLIs only.
- Exact quota accounting. Relative estimates are enough.

---

## Core principles

| # | Principle | Why |
|---|---|---|
| 0 | **Efficient by default** | The orchestrator uses one worker at a time and weighs quality, total effort and quota. Fast is available when parallelism is enabled. |
| 1 | **The orchestrator answers by default, delegate only with a reason** | Delegation costs context and orchestrator tokens; it must buy something. |
| 2 | **Context transfer > model choice** | A worker starts cold. A bad brief ruins a good model. |
| 3 | **Stopping early is a valid result** | A fast "I'm blocked" report is cheaper than a forced bad solution. |
| 4 | **Measure, don't guess** | The orchestrator uses quota and usage observations from `usage.db` to decide what to delegate. |
| 5 | **Humans approve instruction changes** | Self-updating instructions are a prompt-injection surface. |
| 6 | **Credentials never enter sandboxes** | Executed code is untrusted. |

## Parallelism (off by default)

**By default, the orchestrator never spawns agents in parallel.** Within a chat, at most one worker runs at a time, and the orchestrator waits for it before doing anything else. Enabling parallelism lets **Efficient** run up to 3 workers on independent parts, and **Fast** up to `max_workers`.

Enable parallelism and set `max_workers` to at least two to offer **Fast** in the Orchestrator settings:

```yaml
orchestrator:
  parallelism:
    enabled: false          # default
    max_workers: 1          # per chat; used only when enabled
    native_subagents: false # native subagents require adapter support
```

**Scope:** the setting covers only agents spawned by the orchestrator. **I can still run several chats at the same time**; each chat has its own orchestrator session and follows the rule on its own.

**Why off by default:** the project is about spending quota well. Parallel agents burn quota in bursts, make cost harder to attribute and predict, and add coordination overhead that buys only speed, which is not a goal.

**Enforced in code, not just in prompts** (an instruction can be ignored, a lock cannot). The setting drives each layer:

| Layer | Enforcement |
|---|---|
| **Spawner** | Limit **per chat**: at most `max_workers` running workers per orchestrator session (1 when disabled). Requests above the limit are refused. Other chats are unaffected. |
| **Orchestrator** | Efficient allows up to 3 active workers, or `max_workers` if lower. Fast allows up to the configured cap. The orchestrator may work beside its workers; its instructions, not a lock, keep it out of their files. It waits for them before it reviews, commits or ends its turn. |
| **Native subagent tools** | Unless `native_subagents: true`, disabled in every CLI session (orchestrator and workers): e.g. Claude Code `--disallowedTools Agent`, Codex `spawn_agent` / multi-agent features off, equivalents in Kimi and Qoder. No CLI may fan out internally. |
| **Fork** | T3 Code's multiple user chats are kept. Orchestrator-initiated fan-out (several child threads from one chat) is gated by the setting instead of removed. |

Side benefits: cleaner per-call usage attribution and more predictable quota per chat. Concurrent chats on the same CLI are not a login problem: all CLIs live in the orchestrator with a single login store per CLI, and T3 Code already runs multiple conversations on one CLI (e.g. one Codex app-server process hosting several threads).

---

[Index](../README.md) · [Architecture →](02-architecture.md)
