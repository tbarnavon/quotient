# Cache and compaction

[← Output rules](output-rules.md) · [Index](../../README.md) · [CLI settings →](cli-settings.md)

---

Checked 2026-12-26 for Claude Code 2.1.354 and Codex 0.174.0, the versions in [providers/package.json](../../providers/package.json).

## Prices

Relative to the model's input price ([source](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)):

| Model | Cache read | 5-minute write | 1-hour write |
|---|---|---|---|
| Opus 5.6, Opus 5.5, Sonnet 5.6 | 0.05× | 1.25× | 2× |
| Haiku 5.5 | 0.1× | 1.25× | 2× |

Rebuilding a context once costs as much as reading it 25–40 times.

## What keeps and what breaks the cache

From the [Claude Code docs](https://code.claude.com/docs/en/prompt-caching). The cache matches from the start of the request, so a change invalidates everything after it.

| Breaks it | Keeps it |
|---|---|
| Another model | Anything added at the end |
| Adding or removing a loaded tool | Editing files already read |
| A changed system prompt, with the snapshot off | Another effort level, on 5.5 and later models with a subscription |
| Compaction (conversation part only) | |
| A pause longer than the cache lifetime | |

- `-p` runs count as the main conversation. On a subscription, within plan limits, they get **one hour**. Beyond plan limits they get five minutes.
- `usage.cache_creation` shows which lifetime was used: `ephemeral_1h_input_tokens` or `ephemeral_5m_input_tokens`.

**System prompt snapshot.** By default a resumed session keeps its first system prompt until compaction. Quotient passes `--system-prompt-snapshot off`, so changed notes, guides or limits apply at once and rebuild the cache. Turning it on saves those rebuilds but delays such changes.

**Five-minute cache for workers.** Writes cost 1.25× instead of 2×. One pause over five minutes, such as a long build, rewrites the whole context and can cancel the gain. The orchestrator waits up to 50 minutes, so it must keep one hour.

**Accounts.** A session and its cache belong to one account. An Orchestrator chat on another account of the main model stays there while the one-hour cache is warm ([details](../04-execution-model.md#moving-a-long-conversation-to-another-account)). A move from a chat that was ever summarised or compacted summarises it first, however small, so the summary is not lost. `/compact` and idle compaction use the session's account.

## Compacting idle chats

The largest avoidable cost found: resuming after an hour rewrites about 247k tokens.

**Plan to test**

1. About 50 minutes after a turn, if the context is above about 150k tokens and nothing is running, resume the session once with the usual flags and send `/compact` with instructions.
2. Check that the result is a real summary. Otherwise go back to the original session.
3. Optionally add a note of up to 4 KB with open tasks, decisions, files and checks, as deja-vu does.

**Estimate, in weighted tokens, for a 247k context**

| | Cost |
|---|---|
| Cold resume | about 494k |
| Warm compaction | about 42k |
| Resume with an assumed 40k compacted context | about 80k |

- That is about 75% less per cold resume, or up to 10–15% of orchestrator cost.
- If the user never returns, 42k is wasted. It pays off when more than about 1 in 10 idle chats are resumed.
- Part of the 247k is new content, so the real saving will be lower.

**What is known**

| Point | Source |
|---|---|
| `/compact` works through `claude -p --resume` | [Issue with steps](https://github.com/anthropics/claude-code/issues/96261) |
| `--disable-slash-commands`, which Quotient passes, blocks it: "isn't available in this environment" | [Issue 101927](https://github.com/anthropics/claude-code/issues/101927), seen on 2.1.299 |
| Claude Code's own idle compaction does not cover `-p` runs | [Settings](https://code.claude.com/docs/en/settings-reference) |
| Kept: system prompt, `CLAUDE.md`, a summary, paths of up to five recently changed files | [Context window](https://code.claude.com/docs/en/context-window) |
| Warm, the summary request reads the cache. Cold, it reprocesses everything | [Prompt caching](https://code.claude.com/docs/en/prompt-caching) |

**Bugs to guard against**

- Sonnet 5 sometimes [treats the compaction request as an injection](https://github.com/anthropics/claude-code/issues/96261) and stores an unrelated answer as the summary. The history is lost.
- From 2.1.355, compaction can [stall for hours](https://github.com/anthropics/claude-code/issues/120240). The reporter saw no stall on 2.1.354.

**Not confirmed**

- Whether dropping `--disable-slash-commands` for that one run keeps the cache warm. Check `cache_read_input_tokens` on one test chat.
- Whether instructions after `/compact` work with `-p`.
- How to return safely to the original session. Working on a forked copy may help.

**Other triggers:** a smaller automatic window ([settings](cli-settings.md#claude-code)), or compactly's method, where a small model decides that a new task has started. The second needs an extra model call.

### Before a new task

Built as `task_compaction` ([README](README.md#features-with-a-switch)). When a message arrives in a large chat whose cache is warm and whose task list is finished, the cheapest reachable Claude model is asked whether it starts a new task. Only a clear yes compacts, on a fork and with the same checks as idle compaction. The user sees a notice, and the message is sent afterwards. A judge that fails or takes over 20 seconds counts as no.

### On request

`/compact` works in Orchestrator threads on Claude, Codex, Qoder and Kimi. The idle settings, waiting time, cache age, size, savings and quota thresholds do not apply; a subscription at its limit and a missing login still do. It waits for no turn: a running turn refuses it, and a new message or Stop ends it. When it fails, the original session stays. It never turns idle compaction off. A second `/compact` with nothing new is refused.

**Claude** runs the same forked compaction as above, with the same summary check, switch and usage record. A chat needs one finished turn first.

**Codex, Qoder and Kimi** can neither compact nor fork a session here, so Quotient does it:

1. It asks the chat's model, in its session, for a summary with one call whose tools are refused. If that call fails, a new session summarises the stored record, but only when the whole record fits (160k characters).
2. The summary passes the same checks as Claude's.
3. The next message starts a new session of the same model and account with the summary, the open tasks, the changed files and the last request. Until then the old session stays. The summary is saved, survives a restart and is sent again if that turn fails before the model answers.

When an attempt fails or is cancelled, the question stays in the old session. The next message says that it was not part of the task. A new message waits until the summary call has stopped, because both use the same session. Usage is recorded with the role `compaction`.

## Codex

- `codex exec` has [no compact command](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/exec/src/cli.rs).
- `model_auto_compact_token_limit` is [at most 90% of the window](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/protocol/src/openai_models.rs), which is also the default.
- `model_post_turn_compact_threshold_percent` compacts after the final answer. It is [off by default](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/config/src/config_toml.rs). It adds time to the turn and may compact sessions nobody resumes.
- Local compaction keeps a summary and up to 20k tokens of recent user messages ([source](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/compact.rs)).

---

[← Output rules](output-rules.md) · [Index](../../README.md) · [CLI settings →](cli-settings.md)
