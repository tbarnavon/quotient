# Token optimisation

[Index](../../README.md) · [Projects →](projects.md)

---

Status: researched 2026-12-26, partly implemented, last extended 2026-12-28. See [what was built](#what-was-built). The rest of this page describes the state before it.

What exists on GitHub to save tokens in coding agents, what Quotient already does, and what could be added safely.

| Page | Contents |
|---|---|
| This page | Where tokens go, current behaviour, ranked list of changes |
| [Projects](projects.md) | Every project and paper reviewed, with evidence and verdict |
| [Output rules](output-rules.md) | Concrete filter, truncation and loop rules read in source, and the bugs they caused |
| [Cache and compaction](cache-and-compaction.md) | Prompt cache prices and rules, and how to compact chats |
| [CLI settings](cli-settings.md) | Official settings that affect tokens, per CLI |

**Evidence labels.** *Measured here*: from `usage.db`. *Code*: read in source. *Independent*: tested by someone other than the author. *Self*: tested by the author. *Claimed*: no test seen. *Estimate*: our own inference. A † marks a source seen only as a search excerpt.

## What was built

Tested with fake CLIs. One real Claude compaction is on record: it read about 152k tokens from the cache and wrote under 2k. Nothing else has run against a real model, and no saving has been measured.

| Change | List items | Notes |
|---|---|---|
| Compact large idle Claude chats | 9 | After 50 minutes, above 150k tokens, on a fork of the session. The chat moves to the fork only if the summary passes checks. Turns itself off for a CLI version that does not compact, gives no summary or misses the cache |
| Shorter `exec` and GitHub results, `read_output` | 3, 4, 5 | About 16,000 characters, 40,000 on failure. Originals: 32 MiB per chat, in `usage.db` and so in backups |
| Filters for test runs, repeated lines, searches, diffs and JSON lists | 12, 13 | Only plain commands with known flags. A final `2>&1` is allowed, other redirects and pipes are not |
| System prompt kept on resume | 15 | Changed parts go with the next message. A change over 30% rebuilds the prompt |
| Automatic compaction near 200k | 11 | Claude and Codex |
| `effort` and `short` on `start_worker` | 14, 17 | Set by the orchestrator per worker. `short` uses the five-minute cache |
| Fixed worker rules | 10 | About 100 tokens; required tests and checks stay required |
| Cache prices per model, size of every tool result | 1, 2 | Table `tool_results`, readable with `read_sql`. Rates still weigh the writes of `short` workers at 2× |
| Repeated text removed | 6, 7 | Short `get_usage`, one cheat sheet per model, final message only, request not sent again to workers |

Settings, in the `compaction` section of the configuration: `auto_tokens` (200000, 0 for the CLI default), `idle` (true), `idle_minutes` (50), `idle_tokens` (150000).

### Features with a switch

Added 2026-12-28. Each has a switch in the `token_features` section of the configuration, on by default, so that it can be turned off or compared.

| Switch | What it does | Limits |
|---|---|---|
| `repeat_reads` | Claude: a file read again in a session comes back as "unchanged" or as its differences | Forgotten after 55 minutes, a compaction, a failed call, a large drop in context or a restart; the next read is complete |
| `parallel_reads` | Native reads and searches run at the same time. Writes and all other tools run one at a time: calls sent together wait in line, in the order they came | A read waits for a write or command that came first |
| `task_compaction` | A large Claude chat (from 100k tokens) with a warm cache and no open tasks is compacted when a small model says the message starts a new task | The question may add up to 20 seconds, the compaction more. Any doubt or failure leaves the chat as it is |
| `instructions_once` | Codex and Kimi get their instructions once per session, then only changes | Sent again after 10 messages (Kimi: 3, because it reports neither compactions nor context), and whenever they may have been lost |
| `task_tools` | GitHub, install and network tools that cannot work are left out. Decided once, when the session starts | Signing in to GitHub later only helps new sessions |
| `plain_exec` | `exec` results are plain text instead of JSON | |
| `failure_warning` | A warning after the second equal failure, before the third stops the worker or turn | |

Without a switch: table `tool_results` now includes native file tools, and table `start_costs` holds the size of the instructions and the tool list, and the tokens of the first request, for each new session. Both are readable with `read_sql`.

**Not verified with a real CLI:**

- Whether Claude accepts the replaced `Read` result. A wrong shape is silently ignored, so the full text would stay.
- Whether Claude runs the compaction hooks in `-p` mode.
- How well the small model recognises a new task.

To compare whole sessions with and without a feature, see [Evaluation](../11-evaluation.md#comparing-a-token-feature).

**Check first on a real chat:** the event `idle_compaction` says whether a compaction was accepted, or why not. The role `compaction` in `conversations` shows its tokens.

## Main conclusions

1. The cost is mostly long Claude contexts being written to the cache and read again. Output is a small part.
2. So the useful changes keep text out of the context before it enters, or avoid rebuilding the cache. Rewriting earlier context usually costs more than it saves.
3. "60–99% saved" headlines count bytes removed, not session cost. Independent tests of the best-known filter found equal or higher cost, because hidden information leads to extra turns.
4. Most of the gain is in Quotient's own code. From the projects, ideas are worth more than installing the tools.

## Where the tokens go

Measured here, 21–26 December 2026. Shares are weighted by list price for Opus and Sonnet 5.5/5.6 (cache read 0.05× input, one-hour cache write 2×, output 5×). How subscription quota weighs them is not published, so the shares are estimates.

| Opus 5.6 and 5.5 orchestrator, 318 runs | Tokens | Share of cost |
|---|---|---|
| Cache writes | 30.1M | about 64% |
| Cache reads | 469M | about 25% |
| Output | 2.2M | about 11% |

Time since the chat's previous orchestrator run:

| Gap | Runs | Cache writes | Runs writing over 100k |
|---|---|---|---|
| First in chat | 44 | 2.8M | 7 |
| Under 5 minutes | 175 | 11.5M | 38 |
| 5–60 minutes | 61 | 6.5M | 23 |
| Over 60 minutes | 38 | 9.4M | 38 |

- **Cold restarts:** after an hour the cache has expired. Those 38 runs wrote about 247k tokens each, roughly 20% of orchestrator cost.
- The 61 later runs within the hour that wrote over 100k tokens are a mix of long work and possible rebuilds. The data does not separate them.
- Qoder and Kimi counts are estimates, so they cannot be compared.

## What Quotient does today

Read in the code on 2026-12-26, before the changes above.

**Already good**
- `wait_worker` and `wait_github_run` block instead of polling, for up to 50 minutes with Claude.
- A running worker's status is cut to 500 characters and 5 tools.
- Worker sessions are resumed, not replayed. A replay uses only the last four prompts, 2,000 characters each.
- Tools are filtered by role. The CLIs' auto-memory, slash commands and other settings sources are off.
- Lost cache is detected and shown ([08](../08-usage-and-quota.md)).

**Costs and waste**

| Finding | Where |
|---|---|
| `exec` keeps the first 256 KiB and drops the end, where errors usually are | [`spawner.ts`](../../src/spawner.ts) |
| Claude Code saves large MCP and web results to a file under `/sessions`, which the deny rules block. Seen with a web page; `exec` probably behaves the same (not triggered) | [`providers.ts`](../../src/providers.ts) |
| GitHub output may be 128 KiB | [`github.ts`](../../src/github.ts) |
| `get_usage` returns all-time history and the whole model catalog, which is already in the prompt | [`record-tools.ts`](../../src/orchestrator/tools/record-tools.ts) |
| A model available on two accounts has its cheat sheet in the prompt twice | seen in a live orchestrator prompt |
| A finished worker returns the last 32,000 characters of all its text, not only its final message. In the reports of this research, one of the first four had extra text, and it was short | [`model-call.ts`](../../src/orchestrator/model-call.ts) |
| `--system-prompt-snapshot off`: a changed note, guide or limit rebuilds the whole cache | [`providers.ts`](../../src/providers.ts) |
| No effort level is passed to any CLI | [`providers.ts`](../../src/providers.ts) |
| Codex and Kimi get the full instructions again with every message | [`providers.ts`](../../src/providers.ts), [`kimi.ts`](../../src/kimi.ts) |
| `ask_worker` and `redirect_worker` send the original prompt again | [`workers.ts`](../../src/orchestrator/workers.ts) |
| Tool results are JSON, so newlines and quotes are escaped | [`mcp-tools.ts`](../../src/mcp-tools.ts) |
| Quota rates and budgets count cache reads as 0.1×, and rates count writes as 1.25×. Current prices are 0.05× and 2× (one hour) | [08](../08-usage-and-quota.md), [`types.ts`](../../src/types.ts) |
| No record of how many tokens each tool's results use | [`store.ts`](../../src/store.ts) |

**Smaller than expected:** tool schemas are about 20,000 characters for the orchestrator, roughly 5,000 tokens. At cache-read prices they cost little per request.

**Possible bug, not tested:** text a worker writes after calling `escalate` appears to overwrite the escalation report, because both use `snapshot.summary`.

## Ranked list

### First: low risk

| # | Change | Idea from | Reason |
|---|---|---|---|
| 1 | Correct the cache prices in quota rates and budgets | Anthropic pricing | Before/after comparisons mislead without it |
| 2 | Record the size of each tool's results, and the starting cost of prompt and tools per CLI and role | agent-waste-audit, harnesstax-replication | Shows which later items are worth building |
| 3 | Keep the start and end of `exec` and GitHub output, below 50,000 characters in total | RTK, Pi | Keeps the errors and avoids the unreadable file |
| 4 | Store the full output, with a tool to page and search it | RTK, Headroom, context-mode | Avoids running a command again |
| 5 | Strip colour codes, progress bars and download lines. Cap very long lines | RTK, Headroom, Pi | Almost no loss |
| 6 | `get_usage` returns current quotas by default. One cheat sheet per model | Quotient's code | Removes repeated text |
| 7 | Return a worker's final message or escalation report only | Kimi Code | Small gain |
| 8 | After three identical failures, suggest another approach, and get firmer each time | TokenEconomizer, agent-usage-guard | Fewer wasted turns |

### Then: test each one separately

| # | Change | Possible gain | Risk |
|---|---|---|---|
| 9 | Compact large idle chats while the cache is warm ([details](cache-and-compaction.md#compacting-idle-chats)) | Up to about 10–15% of orchestrator cost (estimate) | Lost detail |
| 10 | Add adapted [benjamin-plus](projects.md#instructions-and-output-style) rules to worker prompts | 10–18% median on Claude Code, 4.4% on Codex (self) | One rule discourages unrequested test suites |
| 11 | Compact automatically at about 200k tokens | Unknown | More compactions, lost detail |
| 12 | Shorten passing test output to counts, keeping every failing test name | Depends on item 2 | Hidden information |
| 13 | Merge repeated log lines. Cap search results and diffs. Cut JSON lists at whole items | Depends on item 2 | Extra turns |
| 14 | Set effort per worker | 17–40% from high to medium in one vendor study | Lower quality |
| 15 | Keep the system prompt fixed on resume | Unknown | New notes and limits apply only after compaction or in a new chat |
| 16 | A fixed, smaller tool list per session | 13–18% in TokenEconomizer's paper, probably much less here | A missing tool |
| 17 | Five-minute cache for short workers | Up to about 15% of Claude worker cost (estimate) | One command over five minutes can cancel it |
| 18 | Codex: lower tool output limit, fewer built-in instructions | Small | Changed behaviour |
| 19 | On a second read of a file, return "unchanged" or the differences | Depends on how common repeat reads are | Wrong if the first read was compacted away |

### Small extras

- Plain text instead of JSON for `exec` results.
- Codex and Kimi instructions once per session; no repeated original prompt in worker follow-ups.
- Tables with column names sent once.
- Tell the model when parallel tool calls will be refused, or allow parallel reads.
- Hold extra workers with the same model until the first has answered, so they can share its cache. Not confirmed for separate `-p` processes.
- Smaller screenshots before the model sees them (squeez uses 1,024 px on the long edge).
- Outline-first reads of large files. Could cost more through extra turns.

### Avoid

| What | Why |
|---|---|
| Proxies and routers in front of subscription logins | [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) appear to rule them out (our reading; other providers not checked). They also hold credentials |
| Clearing old tool results often | 38–116% more cost with caching on ([study](https://arxiv.org/abs/2611.22238)) |
| Adding retrieved code to every brief | 25–42% more cost, no clear gain ([same study](https://arxiv.org/abs/2611.22238)) |
| Replacing whole-file reads with previews | In context-mode, 44% of replaced full reads ended with the whole file being read anyway |
| Lint results as counts only | Hides the messages and line numbers needed for the fix |
| Observer-style memory (claude-mem) | A second model runs in the background; users report runaway use† |
| Switching model in a session | Rebuilds the whole cache |
| Unblocking `/sessions` for the agent | The rule also protects credentials |

## How to measure

- Compare **whole sessions**: cost per finished task, turns, cache writes and cache reads. Not tokens per result.
- Use rows in `calls` with `estimated=0`. One row is one CLI run, and `ts` is its **end** time.
- Compare similar tasks with and without the change, one change at a time. `--compare-feature` does this ([Evaluation](../11-evaluation.md#comparing-a-token-feature)).

## Limits of this research

- No project was installed or run, and no saving was reproduced.
- Four research passes covered well-known projects, five projects in source, other agent harnesses, and small repositories. Many small-repo searches returned nothing, so some projects were probably missed.
- Cline and SWE-agent were not read. Nothing specific to Qoder or Kimi turned up among the small tools.
- Prices, versions and star counts are from 2026-12-26.

---

[Index](../../README.md) · [Projects →](projects.md)
