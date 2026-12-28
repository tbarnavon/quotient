# CLI settings that affect tokens

[← Cache and compaction](cache-and-compaction.md) · [Index](../../README.md) · [Overview](README.md)

---

Official settings found on 2026-12-26. None was tried in Quotient. Check each against the installed version first.

## Claude Code

Sources: [environment variables](https://code.claude.com/docs/en/env-vars), [flags](https://code.claude.com/docs/en/cli-reference), [models](https://code.claude.com/docs/en/model-config), [hooks](https://code.claude.com/docs/en/hooks), [settings](https://code.claude.com/docs/en/settings-reference).

| Setting | Effect |
|---|---|
| `MAX_MCP_OUTPUT_TOKENS` | Limit for one MCP result, 25,000 by default. Results over 50,000 characters or this limit are saved to a file |
| `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS` | Limit for one file read |
| `BASH_MAX_OUTPUT_LENGTH` | Native Bash only, which Quotient disables |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | Window for automatic compaction, at least 100k. Default: 400k on 1M models, compacting near 367k |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | Compacts at a lower percentage of that window |
| `DISABLE_AUTO_COMPACT` | Turns automatic compaction off |
| `idleCompaction` | Compacts idle chats over 200k tokens after about an hour. Not in `-p` runs |
| `CLAUDE_CODE_PROMPT_CACHE_TTL` | `5m` or `1h` for the main conversation, which includes `-p` runs |
| `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` | The same for everything else |
| `--system-prompt-snapshot` | `on` keeps the first system prompt on resume; Quotient passes `off` |
| `--exclude-dynamic-system-prompt-sections` | More cache reuse across machines and directories |
| `--effort`, `CLAUDE_CODE_EFFORT_LEVEL` | Effort level |
| `ENABLE_TOOL_SEARCH` | `true`, `false`, `auto` or `auto:N`: load MCP tools on demand† |
| `--tools`, `--disallowedTools`, `--strict-mcp-config`, `--setting-sources`, `--disable-slash-commands` | Fewer tools and instructions. Quotient uses these |
| `CLAUDE_CODE_DISABLE_AUTO_MEMORY` | No automatic memory. Quotient sets it |
| `CLAUDE_CODE_DISABLE_CLAUDE_MDS` | Does not load `CLAUDE.md` files |
| Hook field `updatedToolOutput` | Replaces a built-in tool's result before the model sees it. A wrong shape is silently ignored. Quotient uses it for repeated reads |
| Hook field `updatedInput` | Changes a tool's arguments |

## Codex

Sources: [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference.md), [source](https://github.com/openai/codex/blob/HEAD/codex-rs/config/src/config_toml.rs).

| Setting | Effect |
|---|---|
| `tool_output_token_limit` | Limit for one tool result |
| `mcp_servers.<id>.tools.<tool>.output_token_limit` | The same for one MCP tool |
| `enabled_tools`, `disabled_tools` | Tool list for an MCP server |
| `include_permissions_instructions`, `include_collaboration_mode_instructions`, `include_apps_instructions` | Leave out built-in instructions. May change behaviour |
| `model_auto_compact_token_limit` | Automatic compaction, at most 90% of the window |
| `model_post_turn_compact_threshold_percent` | Compacts after the final answer; off by default |
| `compact_prompt` | Instructions for local compaction |
| `model_reasoning_effort`, `model_verbosity` | Effort and answer length |
| `project_doc_max_bytes`, `web_search` | Project instructions and web search |

`features.code_mode.enabled` is under development. `features.tool_search` appears to be retired.

## Qoder

Sources: [settings](http://docs.qoder.com/cli/settings-reference), [flags](http://docs.qoder.com/cli/cli-reference).

| Setting | Effect |
|---|---|
| `mcp.lazyLoad`, `QODER_MCP_LAZY=1` | Load MCP tools on demand; on by default |
| `tools.core`, `tools.exclude` | Tool list |
| `model.summarizeToolOutput` | Summarises tool output |
| `--reasoning-effort`, `--context-window`, `--max-output-tokens`, `--max-turns` | Limits per run |

No documented setting for automatic compaction or cache lifetime was found.

## Kimi

Sources: [configuration](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/config-files.html), [environment variables](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/env-vars.html).

| Setting | Effect |
|---|---|
| `[loop_control] compaction_trigger_ratio`, `KIMI_LOOP_COMPACTION_TRIGGER_RATIO` | When to compact, 0.85 by default |
| `reserved_context_size` | Space kept free |
| `[mcp] default_deferred` | Load MCP tools on demand; on by default |
| `[read] max_chars` | Limit for one read, 100,000 by default |
| `[thinking] effort` | Effort level |

---

[← Cache and compaction](cache-and-compaction.md) · [Index](../../README.md) · [Overview](README.md)
