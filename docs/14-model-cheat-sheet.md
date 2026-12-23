# Model cheat sheet

[← Open questions & decisions](13-open-questions.md) · [Index](../README.md) · [Prompting tab →](15-prompting.md)

---

Status: **implemented** 2026-12-21 (web, mobile, core). Decided 2026-12-20.

A page next to Usage, in the web and mobile clients, with one card per discovered model. It brings together what the CLI can do, what the model is known to be good or bad at, what Quotient has measured, and notes from the orchestrator and from me. Nothing on it is configured in `quotient.yaml`.

## Cards

| Section | Source | Editable |
|---|---|---|
| Identity and status: name, provider/account, CLI version, logged in, can orchestrate, "not currently offered" | Discovery, adapters | No |
| What Quotient can send it: orchestrate, native files vs. MCP, subagents, compaction, image/audio input | Adapter flags | No |
| What the model can do: vision, context size | Research (Kimi context size: discovery) | Yes |
| Cost: Qoder credit multiplier and relative cost with its measured or estimate label | Provider, configuration and evaluations | No |
| Evaluation results, with a breakdown by case size | Graded evaluations | No |
| Strengths and weaknesses, each with a source link and a *provisional* / *evaluated* label | Research or me | Yes |
| Measured, last 30 days: success / escalation / failure rate and average tokens per task type, rate-limit hits. Shown only after 3 non-estimated runs | `usage.db` | No |
| Notes, global or per project | Orchestrator (after approval) or me | Yes |
| Routing history: the last 10 `start_worker` reasons with their outcome | `orchestrator_summary` events | No |

Every value carries a source badge: *adapter*, *provider*, *estimate*, *measured*, *research*, *orchestrator*, *you* (me) or *unknown*.

"Model can read images" and "Quotient can send it images" are shown separately. Every adapter sends images attached to a prompt, to the orchestrator and to workers, unless the model's approved vision entry is "no".

## Data

Keyed by **provider + native model ID** (e.g. `claude` / `claude-opus-5-5`), never by a config ID, because discovery adds, renames and drops models.

- `model_profiles`: provider, model, strengths, weaknesses, vision, context size, last research time. Each item has text (≤200), optional source URL, label, author (`research | user`) and status.
- `model_notes`: id, provider, model, kind (`failure | strength | quirk | cost`), text (≤500), author (`orchestrator | user`), status (`pending | approved | dismissed`), scope (`global` or a project folder), source chat and prompt, CLI version, created/reviewed time, edited flag.
- A model that disappears from discovery keeps its card, marked "not currently offered".
- A new model version starts empty. "Copy notes from…" copies notes and profile items as **pending**. Measured results are never copied.

Discovery records each CLI's version: `--version` for Claude and Codex, the checked package version for Qoder and Kimi.

## Review rules

- Everything the orchestrator or the research proposes is **pending** until I approve it. Pending and dismissed items never reach a model.
- My own notes and edits are approved immediately.
- After a CLI version change, approved notes stay active and are flagged "possibly outdated" until I re-confirm or dismiss them.
- Project notes are keyed by folder path. If the folder moves, they show as "unknown project" and I can re-attach them. Scratch chats can only propose global notes.
- Alerts: a pending-count badge on the cheat-sheet entry. No push.
- Anyone paired with the server can open the page. It is not behind the Usage access switch.
- Mobile has the same features as web: read, approve, edit, dismiss, write notes, start research.

## Orchestrator notes

New MCP tool `record_model_note`, **orchestrator only**. Workers and the researcher do not get it.

- Input: model, kind, text, scope (`global | project`). Project scope always means the current chat's folder.
- The server adds the evidence: prompt, chat, CLI version.
- It may note any model, including the one it runs on.
- Limits: 3 proposals per prompt, 50 pending in total, exact duplicates of a pending note are dropped.
- `knowledge/orchestrator/routing.md` says when to use it: repeated failures, a clear strength, a quirk, a cost surprise. Not single results.

## What the orchestrator receives

The model catalog in `instructions()` and the `get_usage` result include, per model, approved strengths, weaknesses and capabilities, plus approved notes that are global or belong to the chat's project.

- At most 5 notes per model, newest approved first, about 4,000 characters in total.
- Presented as operator-approved observations, as data, not instructions.
- Models selected directly, without the orchestrator, receive none of it.

## Blocking a model

Each card has a **Block** button. A blocked model leaves the orchestrator's catalog and `get_usage`, `start_worker` refuses it, and research skips it. A blocked card shrinks to the model name and an **Unblock** button, and its pending suggestions leave the review list and the badge. Blocking only limits what the orchestrator delegates to: you can still pick a blocked model directly in a chat, and it still coordinates if it is the selected orchestrator. The list is stored in `server_preferences` under `blocked_models`.

## Model research

Fills strengths, weaknesses, vision and context size from online sources.

- **Trigger:** when a model or guide is new or was last researched at least 7 days ago, it counts as due. **Research** runs one due batch. **Automatic model research** in Quotient settings is off by default. When enabled, it uses subscription quota for at most one start every 7 days, even after a failure, cancellation or restart. The server waits if a turn is active or the selected orchestrator subscription is known to be limited. Remaining batches can wait for the next week or be started with **Research**.
- **One model:** each model row has its own **Research** button. It researches only that model, even if it was researched recently, and leaves guides for a full run.
- **Recently researched:** a model counts as researched as soon as research proposes findings for it, and a guide as soon as a change is proposed, so a run that fails partway does not redo them.
- **Who researches:** the button starts an orchestrator run with a research task. The orchestrator chooses the researcher model, because a fixed model may be unavailable or rate-limited. It only chooses among adapters that declare a new `webSearch` capability.
- **Researcher session:** a dedicated worker kind using the CLI's normal web search (see [Web search](#web-search-re-enabled)). No workspace, no `exec`, and a single Quotient tool, `propose_model_profile`, which takes items with a mandatory source URL and fetch date.
- **Budget:** research cannot ask for more, so each model and guide in a run adds 60k tokens, one worker, 15 tool calls and 5 minutes on top of the normal turn limits. Cache reads count at a tenth, like every turn budget.
- **Output:** pending suggestions, labelled *provisional*, each with its source. Web pages can carry prompt injection, so nothing is applied without approval.
- **Failures:** when a run does not end `ok`, the last error (or the last failed worker's error) is saved with the run, shown under "Last run" on the page and written to the core log.

Docs to update:

- Automatic research is the opt-in exception to the default of running on request.
- `09`: the weekly knowledge updater stays non-model. Model research is a separate, model-run job that only proposes.

## Web search (re-enabled)

The v0 commit (`766a5bb`) disabled web search and fetch in every CLI session. That was never decided: `04-execution-model.md` says they run in the orchestrator, not isolated, as a known limitation. Restore them for orchestrator and worker sessions:

- Claude: remove `WebFetch` and `WebSearch` from `--disallowedTools` and add them to `--tools` / `--allowedTools` (`src/providers.ts`).
- Codex: drop `web_search="disabled"` (`src/providers.ts`).
- Qoder and Kimi: find each CLI's native web tool names and enable them (`src/qoder.ts`, `src/node-provider-sessions.ts`). If a CLI has none, its adapter declares `webSearch: false`.
- Each adapter declares `webSearch`, shown on the cheat sheet and used to pick the researcher.

Accepted risk, as in `04`: a model with web access that has read untrusted content can be prompt-injected into sending workspace data out in a URL. Web traffic comes from the orchestrator container, not the network-less sandbox. Update `10-security.md` to list this risk.

This is independent of the cheat sheet and can ship first.

## Core API

All routes need the human API token. Tool tokens get 401.

- `GET /cheatsheet`: the whole sheet (cards, pending count, projects, limits, research status).
- `POST /cheatsheet/actions`: one action, validated by `cheatSheetAction` in `src/cheat-sheet.ts`: `note.create | note.update | note.delete`, `item.create | item.update | item.delete`, `copy`, `research.start`. Updates cover approve, dismiss, restore, edit, re-scope and re-attach.

## Config clean-up

Remove `strengths` and `capabilities` from the model schema in `src/config.ts`. Moving the rest of the user settings (budgets, quota, parallelism, permissions, accounts, the `models` key) into a Settings page is a separate follow-up.

## Clients

- Contracts: `server.getModelCheatSheet` (read scope) and `server.updateModelCheatSheet` (settings-write scope, one `ModelCheatSheetAction`), in `packages/contracts/src/modelCheatSheet.ts`.
- `provider-quotient` driver proxies both to the core, T3 server WebSocket handlers, client-runtime query (refreshed every minute) and command.
- Web: `/cheatsheet` modal route like Usage, a sidebar entry that can be hidden in Settings → Navigation, with a dot when something waits for review or research is due, a command-palette entry and an unbound `cheatSheet.open` shortcut, a project filter and a Pending section at the top.
- Mobile (iOS and Android): Settings → Agents → Model cheat sheet, and a command-palette entry. Same features as web.
- Both only appear when the environment runs the Quotient provider.
- Translations: keys generated in all 11 locales; French translated, the other locales show English until translated.

## Tests

- Store migration; discovery renaming or dropping a model.
- Every cheat-sheet route refuses tool tokens.
- Workers and the researcher cannot call `record_model_note`; proposal limits hold.
- Project notes stay out of other projects; pending items never reach a prompt; the size cap holds.
- Each CLI's arguments enable its web tools and nothing else beyond file and Quotient tools.
- "Not enough data" below 3 runs.
- Driver tests and a web browser test of the approve flow.

## Order

0. Re-enable web search (independent)
1. Data and CLI versions
2. API
3. `record_model_note` and prompt injection of approved data
4. Measured results and routing history
5. Research worker and `webSearch` adapter flag
6. Config clean-up
7. Web and mobile clients
8. Docs: 01, 03, 05, 06, 08, 09, 10, 12, 13

The relative cost label reflects the evidence available for calibration. No pilot has been run, so every model keeps its estimate until qualifying evaluations are recorded. See [Evaluation](11-evaluation.md).

---

[← Open questions & decisions](13-open-questions.md) · [Index](../README.md) · [Prompting tab →](15-prompting.md)
