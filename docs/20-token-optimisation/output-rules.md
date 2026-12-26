# Output rules

[← Projects](projects.md) · [Index](../../README.md) · [Cache and compaction →](cache-and-compaction.md)

---

Rules read in the source of RTK, Headroom, context-mode, narrowband, squeez and TokenEconomizer on 2026-12-26, as input for filtering in the `exec` tool. Sizes are rough TypeScript lines without tests.

## Principles

1. Filter **before** the result enters the context. That never touches the cache.
2. Never rewrite the command and never change its exit code.
3. Always say what was removed, how much, and how to get it.
4. On failure, show more, not less. Keep **every** failing test name.
5. If parsing fails, fall back to the start and end of the raw text.
6. Never return more text than the raw output.
7. Skip command-specific filters for pipes, redirects and unknown flags.
8. Never filter text the agent fetched from the store.

## Rules to build

| Rule | Source | Loss risk | Size |
|---|---|---|---|
| Keep start and end, more of the end on failure, under 50,000 characters for the whole JSON result | RTK, Pi | Low with a store | 60 |
| Store the original; `read_output(id, offset, limit, pattern)` | RTK, Headroom | Low | 150 |
| Strip colour codes and progress redraws; drop compile, download and install progress | RTK, Headroom | Very low | 80 |
| Safety checks from the principles above | RTK's bugs | Lowers it | 80 |
| Tests: counts and warnings on success; all failing names plus detail for the first 5–10 on failure | RTK | Low | 250 |
| Merge identical or nearly identical log lines with counts, keeping order | RTK, Headroom | Medium | 80 |
| Search 25 per file and 200 in total, diffs 500 lines, with the omitted count | RTK | Medium | 150 |
| Cut JSON lists at whole items, with a note | narrowband | Medium | 80 |
| Replace a long exact repeat with a pointer to the earlier copy | Headroom | Medium: compaction can remove the original | 120 |
| Note after three identical failures | TokenEconomizer | Low | 60 |

Measure which commands produce the most tokens before building anything command-specific.

## What RTK does

Files are under `src/` (Apache-2.0). Copying needs the licence and attribution.

| Command | Kept | On failure or parse error |
|---|---|---|
| [vitest, jest](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/js/vitest_cmd.rs) | Counts and 5 failures with full messages, without `node_modules` frames | First 2,000 characters |
| [pytest](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/python/pytest_cmd.rs) | 10 failures, 4 `E` lines each, 100 characters per line | Raw text, cut at 2,000 characters |
| [cargo](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/rust/cargo_cmd.rs) | Error and warning blocks, summed test results | Last 5 meaningful lines |
| [tsc](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/js/tsc_cmd.rs) | Every diagnostic, counts, top 5 codes | First 5 and last 5 lines |
| [eslint](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/js/lint_cmd.rs) | Counts only. **Do not copy** | First 2,000 characters |
| [Other test runners](https://github.com/rtk-ai/rtk/blob/HEAD/src/core/runner.rs) | 10 failures, 20 detail lines | Last 5 lines |
| [npm](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/js/npm_cmd.rs) | Drops banners, warnings, notices and spinners | – |
| [pnpm install](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/js/pnpm_cmd.rs) | Errors, summary, `+` and `-` lines | – |
| [docker logs](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/cloud/container.rs) | Last 100 lines, merged | – |
| [git](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/git/git_cmd.rs) | Status: every file. Diff: 500 lines, 100 per hunk. Log: 10 commits, 80 characters. `git show` of a file: 8 KiB | – |
| [grep, rg](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/system/search.rs) | 25 per file, 200 in total, long lines cut around the match | – |
| [find](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/system/find_cmd.rs), [ls](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/system/ls.rs) | 50 entries, then "+N more" | – |
| [JSON](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/system/json_cmd.rs) | Strings to 80 characters, first item of lists over 5, 21 keys | – |
| [Logs](https://github.com/rtk-ai/rtk/blob/HEAD/src/cmds/system/log_cmd.rs) | 10 unique errors and 5 warnings with counts | – |

- No filter for `node --test` was found.
- Raw text is used when the [filtered text is larger](https://github.com/rtk-ai/rtk/blob/HEAD/src/core/guard.rs).
- On success, long stderr keeps its last 10 lines. On failure it stays whole.
- [Failed runs](https://github.com/rtk-ai/rtk/blob/HEAD/src/core/tee.rs) of 500 bytes or more are stored in [SQLite](https://github.com/rtk-ai/rtk/blob/HEAD/src/core/retriever.rs): 200 entries, 30 days, 10 MiB each. The model sees `[full output: rtk recall <hash>]`.

## What Headroom does

Apache-2.0, with a NOTICE file to carry over.

- **[Logs](https://github.com/headroomlabs-ai/headroom/blob/HEAD/crates/headroom-core/src/transforms/log_compressor.rs):** untouched under 50 lines. Otherwise at most 100: 10 errors, 3 context lines, 3 stack traces of 20 lines, 5 warnings, summaries.
- **[Diffs](https://github.com/headroomlabs-ai/headroom/blob/HEAD/crates/headroom-core/src/transforms/diff_compressor.rs):** 2 context lines, 10 hunks per file, 20 files.
- **[Search](https://github.com/headroomlabs-ai/headroom/blob/HEAD/crates/headroom-core/src/transforms/search_compressor.rs):** 5 matches per file, 30 in total, 15 files.
- **[JSON lists](https://github.com/headroomlabs-ai/headroom/blob/HEAD/crates/headroom-core/src/transforms/smart_crusher/config.rs):** from 5 items and 200 tokens. A lossless table if it saves 15%, else about 15 items.
- **[Repeats](https://github.com/headroomlabs-ai/headroom/blob/HEAD/headroom/transforms/cross_turn_dedup.py):** 3 or more lines and 40 characters become a pointer. Only new output changes.
- **[Store](https://github.com/headroomlabs-ai/headroom/blob/HEAD/headroom/cache/compression_store.py):** 30 minutes, 1,000 entries.

## What the others do

- **context-mode:** replaces output over [4,096 bytes](https://github.com/mksglu/context-mode/blob/main/src/core/contracts/constants.ts), replies up to 16,384. Entries expire after 30 days unused or above 500 MB per project. Its 4 KB limit is too low; about 16 KB is a better start.
- **narrowband:** plain text keeps 80% from the start and 20% from the end. Errors are never cut. It stores no original.
- **squeez:** a repeat read of an unchanged file becomes "identical to Read #N". A small edit becomes one diff hunk, if the file has at least 40 lines and at most 30% changed. It uses Claude's `updatedToolOutput` hook field; a wrong shape is silently ignored.

## Loop detection

**TokenEconomizer** ([state](https://github.com/microsoft/TokenEconomizer/blob/HEAD/tokeneconomizer/loopguard/state.py), [rules](https://github.com/microsoft/TokenEconomizer/blob/HEAD/tokeneconomizer/loopguard/rules.py)):

1. Take the first error line of a failing output, remove numbers, addresses and paths, and hash it.
2. Act only after 18 tool calls, plus a repeated hash or 8 errors.
3. A model judges whether it is a loop (confidence 0.7), at most every 5 calls.
4. First tell the agent to try a clearly different idea, then stop it.

**For Quotient:** no model as judge. Count only non-zero exits, not the word "failed". After three identical failures add one line; repeat more firmly, as agent-usage-guard does. `exec` does not see native file edits, so edit loops stay invisible.

## Bugs to avoid

| Bug | Lesson |
|---|---|
| RTK [#2317](https://github.com/rtk-ai/rtk/issues/2317): a pytest import error shown as "No tests collected" | Never report success from a failed parse |
| RTK [#3421](https://github.com/rtk-ai/rtk/issues/3421): middle lines removed without a marker | Always mark gaps |
| RTK [#2995](https://github.com/rtk-ai/rtk/issues/2995): `find` hides ignored files silently | Say what was left out |
| RTK [#2446](https://github.com/rtk-ai/rtk/issues/2446): `diff` returned exit 0 for different files | Keep exit codes |
| RTK [#1313](https://github.com/rtk-ai/rtk/issues/1313): agents act on partial lists | Give the omitted count |
| Headroom [#3814](https://github.com/headroomlabs-ai/headroom/issues/3814): failing test names dropped | Keep all names |
| Headroom [#3650](https://github.com/headroomlabs-ai/headroom/issues/3650): 120 items cut to 16 without a marker | Always mark gaps |
| Headroom [#3780](https://github.com/headroomlabs-ai/headroom/issues/3780), [#4585](https://github.com/headroomlabs-ai/headroom/issues/4585): fetched text compressed again, causing a loop | Never filter store results |
| Headroom [#2604](https://github.com/headroomlabs-ai/headroom/issues/2604): entries expired during a session | Keep originals for the chat's life |
| TokenEconomizer [#128](https://github.com/microsoft/TokenEconomizer/issues/128), [#151](https://github.com/microsoft/TokenEconomizer/issues/151): success counted as failure | Use exit codes, not words |
| TokenEconomizer [#437](https://github.com/microsoft/TokenEconomizer/issues/437): polling triggered thousands of judge calls | Ignore successful repeats |

---

[← Projects](projects.md) · [Index](../../README.md) · [Cache and compaction →](cache-and-compaction.md)
