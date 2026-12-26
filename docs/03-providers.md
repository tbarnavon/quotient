# Providers & orchestrator model

[← Architecture](02-architecture.md) · [Index](../README.md) · [Execution model →](04-execution-model.md)

---

## Provider adapter layer

Goal: support **many CLIs, better than T3 does**, with every provider behaving the same way for the orchestrator. Each CLI gets one adapter implementing a common interface:

| Capability | What the adapter must provide |
|---|---|
| **Sessions** | Start, resume, send a message, stop. Several conversations on one CLI (multiplexed when the CLI supports it, e.g. Codex app-server). |
| **Event stream** | Normalized events: text, tool call, tool result, error, done. |
| **Usage** | Tokens per call extracted from the CLI's output → `usage.db` (or `estimated` fallback). |
| **Limits** | Detect rate-limit / quota-exhausted errors and report them in one standard form. |
| **Auth** | Logged in or not, and which plan, so the orchestrator never routes to a dead subscription. |
| **Tool control** | Disable native shell and native subagents, plug in the MCP `exec` tool. |
| **Capabilities** | Declares what Quotient can send it (native files, web search, image/audio input). What the model itself is good at, its vision and context size live on the [model cheat sheet](14-model-cheat-sheet.md), not in the adapter or `quotient.yaml`. |

Adding a provider = writing one adapter (its models are discovered and get a cheat-sheet card), with no change to routing, usage or sandbox code.

**Provider order (based on my subscriptions):**

| Priority | Provider | Status |
|---|---|---|
| 1 | **Claude Code** (Opus / Sonnet / Haiku) | Have it, works today |
| 2 | **Codex** (ChatGPT) | Have it, works today |
| 3 | **Qoder CLI** | Dedicated headless adapter |
| 4 | **Kimi Code** | Dedicated native ACP adapter |

## Choosing the orchestrator model

The orchestrator is **not tied to Claude**. Any provider with an adapter can fill the role, selected in config:

```yaml
orchestrator:
  provider: claude        # claude | codex | qoder | kimi
  model: claude-opus
```

Quotient accepts Claude, Codex, Qoder and Kimi execution models. Codex, Qoder and Kimi require explicit CLI entries in `sessions`. A new execution provider needs its own adapter and enforced tool boundary before it appears in the model catalog.

**Requirements** (declared by the adapter as `can_orchestrate`):
- headless mode with resumable sessions,
- MCP tool support (spawner, `exec`, usage),
- reliable tool calling and long-context reasoning.

Adapters that don't meet these can still be **workers**, just not the orchestrator.

**Keeping it provider-neutral:**
- **One source of truth for instructions** (`knowledge/orchestrator/`), written in plain Markdown, not Claude-only "skills". Each adapter gives it to its CLI as a system prompt, or ahead of the prompt where the CLI has no option for one.
- **No Claude-specific tool names** in routing logic. Everything goes through the adapter interface.
- **Self-routing is normal:** the orchestrator's own provider appears in `models.md` like any other, so a Codex orchestrator can delegate to GPT-mini, and a Claude orchestrator to Sonnet.
- **The prompting guide matters both ways:** instructions are tuned to the orchestrator's model, and briefs are rewritten for the *target* model.
- **The eval set compares orchestrator models**, so users can see which one routes best for their subscriptions.

**Inside one subscription**, the orchestrator already earns its keep: routing between **Opus, Sonnet and Haiku** is a quota lever on Claude alone. ChatGPT, through Codex, adds a second subscription to route to.

---

[← Architecture](02-architecture.md) · [Index](../README.md) · [Execution model →](04-execution-model.md)
