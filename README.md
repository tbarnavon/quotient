# Quotient — Design Doc

> Status: **planning only (no code or tests yet)** · Last updated: 2026-12-18

One remote orchestrator, powered by **any model the user chooses** (my default: Claude Opus 5.5), that receives any prompt and decides whether to answer itself or delegate to another model running on one of my **existing subscriptions** (Claude, ChatGPT/Codex, Gemini, Qoder…), while being aware of **capabilities**, **relative cost** and **remaining quota**.

> **The point is to manage my subscriptions smarter, not to parallelize work. By default, the orchestrator never spawns agents in parallel** (see [Parallelism](docs/01-goals-and-principles.md#parallelism-off-by-default)). Each prompt should land on the subscription and model that gets it done well for the least quota, so I get more out of what I already pay for.

---
---

## At a glance

- **Orchestrator:** any model with an adapter (default Claude Opus 5.5); answers itself unless delegating clearly saves quota or adds a capability.
- **Workers:** official CLIs (Claude Code, Codex, Gemini, Qoder…) on my own subscriptions, one worker at a time per chat by default.
- **Base:** stripped, rebranded fork of T3 Code; desktop (Linux, Windows, macOS) and Android apps as remote clients; no T3 relay; self-hosted push.
- **Isolation:** CLIs and logins in one orchestrator container; commands run in per-chat sandbox containers.
- **Quota-aware:** every call logged in `usage.db`; orchestrator notified at every 5% of a quota window.

## Docs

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
