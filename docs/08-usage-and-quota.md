# Usage & quota

[← Prompt rewriting](07-prompt-rewriting.md) · [Index](../README.md) · [Knowledge layer →](09-knowledge.md)

---

Every call goes through the orchestrator, which records usage from each CLI's JSON output.

| CLI | Source |
|---|---|
| Claude Code | `claude -p --output-format json` (+ session logs as backup) |
| Codex | `codex exec --json` turn events |
| Kimi Code | No token counts over ACP, so tokens are estimated from text length and flagged `estimated` |
| Qoder | Credits per request from `stream-json` assistant messages. Its CLI sets token counts to zero, so tokens are estimated from text length and flagged `estimated` |

> Field names change between CLI versions — verify at build time.

## Schema (draft)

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

## What it enables

- **Breakdown:** tokens per subscription, task type, original prompt.
- **Cost per task type:** average tokens per task per CLI → the *Measured* section of the [model cheat sheet](14-model-cheat-sheet.md).
- **Quota matching:** correlate tokens with `quota_snapshots` → per-model weights ("1M Opus tokens ≈ N% of the window"). Approximate, but enough to **rank** options.
- **Rate-limit history:** when each subscription blocked and after how much.

Access: read-only SQL tool for the orchestrator ("what used the most this week?"), optional dashboard page.

`read_sql` reads the usage and quota tables, `bug_reports`, and only these columns of the two tables that hold chat content:

| Table | Columns |
|---|---|
| `prompts` | `id`, `chat_id`, `ts`, `total_tokens`, `status`, `task_type` |
| `chats` | `id`, `workspace`, `workspace_kind`, `created_at` |

Prompt text, session ids and session keys stay blocked, so `SELECT *` on either table is refused. Tokens per project are `calls` → `conversations` (`calls.conversation_id`) → `prompts` (`conversations.prompt_id`) → `chats` (`prompts.chat_id`), grouped by `chats.workspace`; calls of workers are included. `workspace_kind = 'scratch'` marks chats without a project, and a git worktree has its own path there. The Usage page's **Project** breakdown shows the same records and also counts a confirmed worktree to its project.

### Percent per million tokens (estimate)

`quotaRates` (`src/quota-rates.ts`) fits, for each subscription, window and model, how many percent of the window 1M tokens use. Overlapping calls are merged into busy intervals, the snapshot rise around each is read, and non-negative least squares splits it between models. Tokens are weighted by each model's list-price ratios, an assumption; the raw rate then follows each model's own cache mix. It is in `get_usage` and on the Usage pages (at least the last 30 days).

The weights are in `src/token-weights.ts`, relative to input (December 2026):

| Model | Output | Cache read | Cache write |
|---|---|---|---|
| Claude Opus and Sonnet 5.5 and 5.6 | 5 | 0.05 | 2 (1 hour), 1.25 (5 minutes) |
| Claude Fable and Mythos 5.1 and 5.2 | 5 | 0.025 | 2 / 1.25 |
| Claude Haiku 5.5 and other Claude models | 5 | 0.1 | 2 / 1.25 |
| GPT 6.2 and 6.3 Astra, 6.1 and 6.2 Sol, 6.1 Terra | 5 | 0.05 | 1.25 |
| GPT 5.4 to 5.6 | 6 | 0.1 | 1.25 |
| GPT 5.1 and 5.2 | 8 | 0.1 | 1.25 |
| Everything else, including Kimi | 5 | 0.1 | 1.25 |

Calls do not record the cache lifetime, so Claude writes are weighed at the one-hour price. The per-prompt budget counts tokens, not price: only cache reads are scaled down, to the model's read weight, and cache writes count once.

Limits:

- Use of the subscription outside Quotient raises the percent too and cannot be told apart, so rates can read high.
- Percents are mostly whole numbers: little data means a rough figure, flagged `low` confidence. Models that always run together in the same proportion cannot be separated.
- Models without enough evidence are omitted. Qoder tokens are not measured, so Qoder has no rates.

### When a window runs out (estimate)

`quotaForecasts` (`src/quota-forecast.ts`) extends the recent pace of each 5-hour and weekly window to 100 %. The pace covers the last 48 hours for a weekly window and the last 90 minutes for a 5-hour one, idle time included, and starts over at a reset. `reachesAt` is null when the window resets first. A window without enough history (12 hours, or 20 minutes) or without a reset time, such as Qoder credits, has no forecast. It is in `get_usage` and on the Usage pages.

An Android phone with alerts switched on is also told when a window reaches 80 % and 95 %; see [Android notifications](16-android-notifications.md).

### Start the estimates over

When a provider changes its limits, for example a temporary doubling, the older measurements make both estimates wrong. **Usage → Data behind the estimates** shows, per subscription, how much data they rest on and since when. **Reset** makes them start over from now (`src/usage-data.ts`); **Undo reset** brings the older data back. Nothing is deleted, and the totals, costs and history on the Usage page do not change. Reset again when the change ends.

## Usage per chat

`GET /chats/:id/usage` (same token as the other endpoints, read-only) returns:

```json
{
  "chatId": "uuid",
  "totals": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0, "estimatedTokens": 0 },
  "byModel": [{ "provider": "claude", "account": "default", "model": "opus", "calls": 1, "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0, "estimatedTokens": 0, "credits": null }],
  "quota": [{ "subscription": "claude", "window": "seven_day", "percent": 1.5, "coveredTokens": 0, "totalTokens": 0, "confidence": "low" }],
  "contextTokens": null,
  "expensive": false,
  "reasons": []
}
```

`account` is `default` for the core's own login. `estimatedTokens` is the part of `total` the provider did not report. `quota.percent` is the estimated share of one window's size, only for models with a fitted rate: `coveredTokens` of the subscription's `totalTokens` in this chat. A chat can exceed one window over several periods. `contextTokens` is what the chat's session last held, or null when unknown. `expensive` is true at 150,000 context tokens or 20% of one window; `reasons` says which, and a fresh chat is then advisable.

The web, desktop and Android apps show this for a Quotient chat (tokens by model and account, the quota shares marked as estimates, and, when `expensive`, a hint with **Start fresh**, the same as `/clear`): on web and desktop in the thread details beside the usage limits, on Android in the `/usage-limits` panel. It is read when shown and again when a turn ends.

## Lost prompt cache

When a model in the main conversation has to read most of its earlier context again at full price, the chat says so, with the size (at least 20k tokens) and the likely cause: another model, other instructions or tools, or, for Claude, more than an hour since the last message (`src/cache-notice.ts`). It is a session notice where the client shows those and a quoted line elsewhere, and it is never sent to a model. Only measured usage counts, so Claude Code and tested Codex versions can report it, while workers, Qoder and Kimi do not.

## Quota awareness: pull + push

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

[← Prompt rewriting](07-prompt-rewriting.md) · [Index](../README.md) · [Knowledge layer →](09-knowledge.md)
