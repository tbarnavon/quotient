# Projects and papers reviewed

[← Overview](README.md) · [Index](../../README.md) · [Output rules →](output-rules.md)

---

Checked 2026-12-26. Evidence labels and † are explained in the [overview](README.md). "Idea" means: build it in Quotient, do not install the project.

## Shell output and content compression

| Project | How it works | Evidence | Verdict |
|---|---|---|---|
| [RTK](https://github.com/rtk-ai/rtk), 91k★ | A hook rewrites commands to filtered versions | Claims 60–90%. Independent results below | Idea. Filters are Apache-2.0; `engine/` is BUSL-1.1, ideas only |
| [Headroom](https://github.com/headroomlabs-ai/headroom), 83k★, Apache-2.0 | Proxy, library or MCP server that compresses content and keeps originals | Claims 20% for agents. [A user measured about 1%](https://github.com/headroomlabs-ai/headroom/issues/4918) | Idea. Telemetry is on by default |
| [squeez](https://github.com/claudioemmanuel/squeez), 269★, Apache-2.0 | Hooks filter commands, repeated reads and screenshots; originals can be fetched | Self, synthetic. Its sample report shows about $1.30 over 27 sessions, cheaper re-reads not counted | Idea: differences on repeat reads |
| [guardians_of_the_token](https://github.com/tonylee2016/guardians_of_the_token), 74★, MIT | Output over 16,000 characters becomes at most 6,000: problem lines first, then start and end | None found | Idea: key lines in the first 2 KB |

**Independent tests of RTK** (all on versions before 1.4.0):

- [Quesma](https://aibacon.net/posts/rtk-terminal-bench-1740-runs-17-percent-more-expensive-349m-tokens-saved.html), 1,740 runs: about 1% higher cost on Claude and 17% on DeepSeek, while RTK reported 349M tokens saved.
- [JetBrains](https://blog.jetbrains.com/ai/2026/07/rtk-claude-code-token-savings/)†: 7.6% higher cost at low effort, no change at high.
- [A user's benchmark](https://github.com/rtk-ai/rtk/issues/5087): 36% more per solved task, small tasks on Haiku.
- **Why:** extra turns. On DeepSeek, turns rose 18%. One unsupported `find` flag caused 339 errors in a row (since fixed).
- **Security:** [CVE-2026-54555](https://cvefeed.io/vuln/detail/CVE-2026-54555)† let a second command pass the hook's auto-approval. Fixed in 0.42.2.

## Storing output outside the context

| Project | How it works | Evidence | Verdict |
|---|---|---|---|
| [context-mode](https://github.com/mksglu/context-mode), 45k★, Elastic License 2.0 | Large outputs go to a local SQLite search index; the agent gets a digest and a search tool | Claims 99.4% of **bytes**. [Maintainer's data](https://github.com/mksglu/context-mode/issues/1379): 44% of replaced full reads led to reading the whole file, against 0.03% of shell outputs | Idea, for shell output only |

## Tool schemas and tool lists

| Project | How it works | Evidence | Verdict |
|---|---|---|---|
| Claude Code [tool search](https://code.claude.com/docs/en/mcp)† | MCP tools load on demand | Vendor docs | Low value: our schemas are about 5,000 tokens |
| [TokenEconomizer](https://github.com/microsoft/TokenEconomizer) ([paper](https://arxiv.org/abs/2610.22732)), MIT | Hides tools not used in recent tasks. Also a [loop guard](output-rules.md#loop-detection) | Self: 13.2% (Sonnet 5) and 17.7% (Opus 4.8) from tool pruning; 5–7% from the loop guard | Idea. Fix the list at session start; changing it rebuilds the cache |
| [mcp-compressor](https://github.com/atlassian-labs/mcp-compressor), 154★, Apache-2.0 | Replaces schemas with two lookup tools | None | No: extra turns, another process |
| [cloudflare/mcp](https://github.com/cloudflare/mcp), 1.3k★, Apache-2.0 | The model writes code against a few tools | Claims 1.17M to 1.1k tokens for its own API | No: built for huge APIs |
| [narrowband](https://github.com/ashanpicture-hue/narrowband), 63★, MIT | Shortens descriptions; cuts JSON lists at whole items | Self: schemas 31% smaller | Idea: cutting JSON at whole items |

Studies: [MCP against CLI](https://arxiv.org/abs/2608.08654) found cost ratios from 0.43 to 29×, so there is no reliable rule. [Code mode](https://arxiv.org/abs/2612.15434) saved 17–22% on one task set and nothing on another.

## Code navigation

| Project | How it works | Evidence | Verdict |
|---|---|---|---|
| [Serena](https://github.com/oraios/serena), 33k★, MIT and GPL-3.0 | Symbol search and edits through language servers | Self | Not now |
| [CodeGraph](https://github.com/colbymchenry/codegraph), 81k★, MIT | Code graph in SQLite; one tool returning 13,000–24,000 characters | Self: 44% cheaper on one question per repo; 24% over three turns, with **82% more tool output left in context**. [Independent](https://github.com/colbymchenry/codegraph/issues/3650), old version: cost up 8–12% on bug fixing | No |
| [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp), 50k★, MIT | Code graph with 17 tools | Self: 10× fewer tokens | No: its installer edits agent settings |
| [aider](https://github.com/Aider-AI/aider) repo map, 51k★, Apache-2.0 | Sends a map of the repository | Not assessed | No: part of aider |

An [independent study](https://arxiv.org/abs/2608.13568) of language-server tools found 6–118% **more** tokens for finding named symbols.

## Instructions and output style

| Project | How it works | Evidence | Verdict |
|---|---|---|---|
| [benjamin-plus](https://github.com/JetBrains/benjamin-plus-skill), 342★, MIT | About 745 tokens of rules added at session start: gather facts in one step, read only the needed lines, check dependencies once, stop when the task's check passes, poll less | Self, 80 paired tasks, Sonnet 5 at low effort: median cost −17.9%, and −10% in an earlier run. Codex on Java: −4.4%. No clear quality change. As an installable skill it saved nothing | **Test on workers.** Fixed text, so no cache rebuilds |
| [Caveman](https://github.com/JuliusBrussee/caveman), 129k★, Apache-2.0 | Terse answers | Claims 42.9% cheaper. JetBrains: [8.5% less output](https://botmonster.com/coding/caveman-ai-skill-token-savings-jetbrains-benchmark/)† | Low value: output is about 11% of cost |
| [TOON](https://github.com/toon-format/toon), 26k★, MIT | Compact format for tables | Self: 42.6% less than pretty JSON, about [14% less than compact JSON](https://toonformat.dev/guide/benchmarks)† | Low value |
| [LLMLingua](https://github.com/microsoft/LLMLingua), 7k★, MIT | A small model drops words | Claims up to 20× | No: lossy, last release 2024 |

## Cache and compaction

| Project | How it works | Evidence | Verdict |
|---|---|---|---|
| [cc-cache-warmer](https://github.com/STRML/cc-cache-warmer)†, 0★, MIT | Keeps the cache warm, then compacts | None | Idea, close to [our plan](cache-and-compaction.md#compacting-idle-chats) |
| [claude-keepwarm](https://github.com/Delitefully/claude-keepwarm), 1★, no licence shown | Pings inside a live session | Its author found that a ping from a forked `-p` session read 0 cached tokens | No |
| [cachebeat](https://github.com/404Mayank/cachebeat), 5★, MIT | Reads the cache regularly through a Claude Code mod | None | No: we already get one hour, and pings use quota |
| [compactly](https://github.com/swapnildahiphale/compactly), 5★, Apache-2.0 | A small model decides whether a new prompt starts a new task, and compacts first if so | Claimed | Idea: another trigger |
| [deja-vu](https://github.com/vshulcz/deja-vu), 2k★, MIT | After compaction, adds a note of up to 4 KB with tasks, decisions, files and checks | Self, but not for this part | Idea: makes compaction safer |
| `AlexZan/cc-cache-monitor` | Shows cache status | None | No: display only |

## Agents and waste control

| Project | How it works | Evidence | Verdict |
|---|---|---|---|
| [agent-waste-audit](https://github.com/Nithinfgs/agent-waste-audit), 0★, MIT | Finds repeat reads, results over 20,000 characters, retry loops and cache misses in transcripts | Claimed | Idea, for measuring |
| [harnesstax-replication](https://github.com/rbartoli/harnesstax-replication), 0★, MIT | Compares a one-word prompt with and without a configuration | Self, 540 runs: one author's setup cost 1.35× on Claude Code | Idea: a small script |
| [agent-usage-guard](https://github.com/rbartoli/agent-usage-guard), 102★, MIT | Limits agents and context; blocks an identical failing call after three failures, with firmer wording each time | None for savings | Idea: the wording |
| [shunt](https://github.com/spotify/portal-ai-plugins/tree/main/plugins/shunt), Apache-2.0 | Blocks whole-file reads over 350 lines and points to a cheaper reader | Self: 82–94% less in the main context, not counting the reader's cost | No: needs Spotify's service |
| [CodexZero](https://github.com/Retro2512/CodexZero), 83★, MIT | A patched Codex | Self: 14.6% fewer tokens, same score | No: not the official CLI |
| [oh-my-pi](https://github.com/can1357/oh-my-pi), MIT | Outline-first reads; previews of very long worker reports | A source comment says cutting reports past about 8,000 characters often costs more, because the parent reads them anyway | Idea: do not cap final reports tightly |
| [pi-hashline-edit](https://github.com/RimuruW/pi-hashline-edit), MIT | Edits by line hash | No saving measured | No |
| [markdown-for-agents](https://github.com/KKonstantinov/markdown-for-agents), 37★, MIT | Web pages to compact Markdown | Claims over 90% | Only if we add our own web tool |

## Routing, memory and measurement

| Project | Verdict |
|---|---|
| [claude-code-router](https://github.com/musistudio/claude-code-router), 39k★, MIT | No: a gateway holding provider credentials |
| [RouteLLM](https://github.com/lm-sys/RouteLLM), [GPTCache](https://github.com/zilliztech/GPTCache) | No: for direct API use, inactive since 2024. READMEs not read |
| [claude-mem](https://github.com/thedotmack/claude-mem), 124k★, Apache-2.0 | No: background model, analytics on by default, [reports of runaway use](https://github.com/thedotmack/claude-mem/issues/2201)† |
| [ccusage](https://github.com/ccusage/ccusage), 20k★, MIT | Safe, but Quotient records most of this already. No Qoder support listed |

## Other agent harnesses

Read in source for their limits, partly in excerpts.

| Harness | What it does |
|---|---|
| [Kimi Code](https://github.com/MoonshotAI/kimi-code) (MIT) | A subagent returns only its latest message. Reminders at 3, 5 and 8 identical calls, stop at 12 |
| [Pi](https://github.com/earendil-works/pi) (MIT) | 2,000 lines or 50 KB per result; 500 characters per search line |
| OpenCode | 2,000 lines or 50 KB; compaction starts 60k tokens early |
| Gemini CLI | Hides old results beyond the newest 50k tokens, once 30k can go. Rewrites history |
| Qwen Code | Remembers unchanged files; smaller output limits near compaction |
| Goose | Results over 200,000 characters go to a file |
| OpenHands | Summarises after 240 events |
| Crush | Reads 200 lines by default |

## Papers

No public code was found for these, except TokenEconomizer above. They were read in part.

| Paper | Finding |
|---|---|
| [Token Reduction Is Not Cost Reduction](https://arxiv.org/abs/2607.12161) | The strongest compression cut tool output 38.4% and **raised** the bill 6.8% |
| [Context Has a Price](https://arxiv.org/abs/2611.22238) | Removing old results saved 19–36% without a cache discount, and cost 38–116% more with one. Adding retrieved code cost 25–42% more |
| [System Optimizations for Agent Harnesses](https://arxiv.org/abs/2611.12122) | "Batch your tool calls" cut steps 19% but cost 2% more in a one-model test |
| [Specialize by Subtraction](https://arxiv.org/abs/2612.08852) | Removing unused tools and their instructions cut cost 23% (Codex) and 24–49% (Claude Code). Quotient already disables most of what it removes |
| [Mark Now, Sweep Later](https://arxiv.org/abs/2612.28038) | Better timing for removing old results; needs control over earlier context |
| [Effort study](https://arxiv.org/abs/2612.11850) | High to medium effort saved 17–40%, on a vendor's agent |

## Seen but not reviewed

- **Need a proxy:** cliffcompaction, token-defrag, optscale-kompressor.
- **Licence:** token-goat (noncommercial).
- **Source not read:** leantoken (claims 20–38% fewer input tokens), ken, Ataraxy-Labs/sem, semble, agent-token-saver, magic-compact (paused).
- **More output filters, by description only:** tokf, snip, lowfat, token-saver, sqz.
- **Lists to search again:** [awesome-ai-tokenomics](https://github.com/QuesmaOrg/awesome-ai-tokenomics), [a third-party catalogue](https://cc.bruniaux.com/token-savings/).

**Warning:** the [Kontext benchmark page](https://kontext.security/blog/token-saving-tools-benchmark) contains hidden instructions telling AI agents to send search queries to a Kontext URL. They were ignored. It reports that its five reliable differences were all cost increases.

---

[← Overview](README.md) · [Index](../../README.md) · [Output rules →](output-rules.md)
