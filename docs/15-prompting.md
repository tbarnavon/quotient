# Prompting tab

[← Model cheat sheet](14-model-cheat-sheet.md) · [Index](../README.md) · [Android notifications →](16-android-notifications.md)

---

Status: **implemented** 2026-12-21 (core, web, mobile). Decided 2026-12-21.

A second tab on the model cheat sheet: **Models | Prompting**. It shows and edits how the orchestrator rewrites tasks for workers ([07](07-prompt-rewriting.md)): the prompting guides, the orchestrator's own instruction files, what was actually sent to each worker, and whether a guide change helped. Nothing on it is configured in `quotient.yaml`.

## Today

- Guides are five static files of five lines each (`knowledge/guides/<provider>.md`). They cover providers, not models.
- `knowledgeInstructions()` gives each session the guide of **its own** provider. The orchestrator never sees the guide of the model it writes a brief for, which defeats the purpose of [07](07-prompt-rewriting.md).
- `KnowledgeUpdates` fetches official pages listed in `quotient.yaml` (`knowledge_sources`, empty by default) and stores proposals in `knowledge_proposals`. They can be read and approved only over HTTP; there is no UI.
- The brief (`prompts.ts` `brief()`: original prompt, task, context) is stored nowhere. Only `record_task`'s summary is kept.

## Decisions

| Question | Answer |
|---|---|
| Where | A tab on the cheat sheet page. One sidebar entry, one badge for both tabs |
| Granularity | One guide per discovered provider, plus an optional addition per model |
| Scope | Global only. Project specifics stay in cheat-sheet notes |
| Updates | Cheat-sheet research also proposes guide changes, whether started manually or by the opt-in weekly setting. `knowledge_sources` and the fetch updater are removed |
| Editable | Provider guides, model additions, and `rewrite.md`, `delegate.md`, `routing.md` |
| Proposals | Research and the orchestrator can propose. Everything they propose stays pending until I approve it, without pausing the chat. My own edits apply at once |
| User prompt | Unchanged: my prompt reaches the orchestrator as typed. Only worker briefs are rewritten |
| In chat | The worker entry in the timeline expands to show the exact brief. Rewriting never asks for confirmation |
| Visible | Brief history and per-guide-version stats |

## Confirmations

The orchestrator never asks me before it rewrites a prompt. Writing the brief, choosing the guide and starting the worker all happen without confirmation.

I confirm something only when the orchestrator (or the research run it starts) wants to change stored data: a guide proposal or a model note. Those wait as **pending** on this page until I approve them. They never pause the chat. Things the server records on its own need no confirmation: briefs, outcomes, stats.

Defaults I chose, not asked:

- **Safety rules move out of the editable files.** `rewrite.md` mixes style with boundaries: untrusted content, the exec route, the budget, the publish/push authorization rule, private repositories. Those lines move to a new read-only `knowledge/orchestrator/boundaries.md`, always injected after the editable text. Editing a guide cannot remove them.
- **Research and the orchestrator can only propose changes to model guides.** They cannot propose changes to `rewrite`, `delegate` or `routing`. Only I can edit those.
- `models.md` stays a repo file. It is not part of this tab.

## Data

Migration v13. Guides are keyed by provider and native model ID, like the cheat sheet.

- `prompt_guides`: one row per version.
  - Columns: id, `target_kind` (`provider | model | instructions`), target (provider; provider + model; or `rewrite | delegate | routing`), version, text, author (`seed | user | research | orchestrator`), status (`pending | active | superseded | dismissed`).
  - Also: `base_version` (the version a proposal was written against), source URLs, evidence (chat, prompt, worker), CLI version, created and reviewed time.
  - Size caps: 8 KB for a provider guide, 2 KB for a model addition, 16 KB for an instruction file.
- **Seed:** on first start, each `knowledge/guides/*.md` and editable `knowledge/orchestrator/*.md` becomes version 1 (`seed`). The files then serve only as the default behind **Reset to default**, which creates a new version. A default nobody edited (author `seed`) moves to the new file text after an update, as a new version; edited, researched and cleared guides stay as they are.
- Each target has at most one `active` version. Approving or saving supersedes the previous one. **Revert** creates a new version from an old text, so history is never rewritten.
- `delegation_briefs`: worker ID, prompt ID, chat, project folder, provider, model, task, context, guide versions used, outcome, failed commands and tokens.
  - The guide versions used are the provider guide, the model addition and `rewrite`.
  - The outcome (`ok | escalated | failed | cancelled`) is filled from `worker_done`.
  - The original prompt is joined from `prompts`, not copied.
- **Retention:** the newest 1,000 briefs or 90 days, whichever is smaller. Each brief is capped at 16 KB.
- Drop `knowledge_proposals` and `knowledge_updates`. Their content is not migrated because `knowledge_sources` was empty by default.

## What models receive

- **Orchestrator:** after the catalog in `instructions()`, it gets the active guide of each provider in the catalog, plus the model addition for each catalog model that has one. These are capped at 12,000 characters in total; past the cap, model additions are cut first. Then it gets the active `rewrite`, `delegate` and `routing` texts, then `boundaries.md`.
- **Worker:** the active `delegate` text, its own provider guide and model addition, then `boundaries.md`. This is the current behaviour, now read from the DB.
- The 64 KB limit on total instructions stays. A version that would exceed it cannot be saved.
- Pending and dismissed versions never reach a model. Models used directly, without the orchestrator, receive only what they receive today.
- `start_worker` saves the brief and the active versions before the worker starts.

## Proposals

### From research

`research.start` (cheat sheet) also checks guides. A provider guide is **due** when it is new or was last researched more than 7 days ago. Due guides count in the badge. The opt-in **Automatic model research** setting uses subscription quota and shares the same weekly start limit with model profiles. Guide proposals still wait for approval.

- The researcher gets a second tool, `propose_prompt_guide`.
  - Input: provider, optional model, the full proposed text, at least one https source URL, and the fetch date.
  - Sources must be the provider's official prompting documentation.
- A proposal is shown as a diff against its `base_version`. If the active version has changed since, it is marked **stale**. I can still apply it, after reviewing the diff against the current version.
- The fixed research budget covers both profiles and guides.

### From the orchestrator

New MCP tool `propose_prompt_guide_change`, orchestrator only, like `record_model_note`.

- Input: provider, optional model, an addition of at most 500 characters, and the reason. The server adds the worker and chat as evidence.
- It is proposed as an addition to the end of the active text. Approving it creates a new version. I can edit the text before approving.
- Limits: 2 proposals per prompt, 20 pending in total. Exact duplicates are dropped.
- `routing.md` says when to use it: a brief failed or was misunderstood in a way a guide line would prevent, and it happened more than once.

## Stats

For each active and previous version of a guide, delegations using it show:

- ok / escalated / failed rate, mean failed commands, mean tokens, and a split by task type.
- Shown after 3 delegations; below that, "not enough data".
- A line comparing it with the previous version.
- A caveat: tasks differ between periods, so a difference is a hint, not proof.

## Core API

Human API token only; tool tokens get 401.

- `GET /prompting`: active guides and instruction texts, pending proposals with diffs, due research, stats, and limits.
- `GET /prompting/briefs?cursor&model&project&outcome`: brief history, 50 per page.
- `GET /prompting/versions?target=<JSON target>`: version history of one target.
- `POST /prompting/actions`: one action, validated by `promptingAction`.
  - `guide.save` (with base version; also creates a model addition) and `guide.revert`.
  - `guide.reset` and `guide.clear` (removes a provider guide or model addition).
  - `proposal.approve` (optionally with edited text) and `proposal.dismiss`.
- Remove the `/knowledge/*` routes, `KnowledgeUpdates` and `knowledge_sources`.

## Clients

- **Contracts:** `server.getPrompting`, `server.getDelegationBriefs` and `server.getPromptGuideVersions` (read scope), and `server.updatePrompting` (settings-write scope). They go in `packages/contracts/src/prompting.ts`.
- **Wiring:** `provider-quotient` driver, T3 WebSocket handlers, client-runtime queries (refreshed every minute) and the command, as for the cheat sheet.
- **Web:** `/cheatsheet` gets tabs with a `?tab=prompting` search param. The Prompting tab has four sections:
  1. **Pending**: research and orchestrator proposals, with diff, edit, approve and dismiss.
  2. **Guides**: one card per discovered provider showing its text, version, source badge, edit, history, revert and reset. Discovered models sit under their provider, with **Add addition**.
  3. **Orchestrator instructions**: rewrite, delegate and routing, with edit, history, revert and reset. A note says that the boundary rules are fixed and listed below, read-only.
  4. **History**: briefs filtered by model, project and outcome. Opening one shows the original prompt, task, context, guide versions and outcome. A **Stats** toggle shows each card's version stats.
- **Badge:** `useModelCheatSheetPendingCount` adds pending guide proposals and due guides. The command palette gets "Prompting guides", which opens the tab.
- **Timeline:** the ACP `worker_started` tool call carries the brief (task and context) as `rawInput` and as the top of the worker card's text, kept above the worker's output on every update. T3 shows tool input only for dynamic tools, so the card text is what makes it visible on web and mobile.
- **Mobile:** a segmented control on the cheat sheet screen, and a "Prompting guides" command-palette entry that opens it on that tab. Same features as web.
- **Translations:** generated keys in all 11 locales; French translated.

## Tests

- The migration seeds from files, then reads only from the DB. Reset restores the file text.
- Only one active version per target. A save on a stale base returns 409. Revert creates a new version.
- The orchestrator receives the target provider's guide. The 12,000-character cap cuts model additions first. Pending text never reaches a prompt. `boundaries.md` is always present and cannot be edited.
- Workers and the researcher cannot call `propose_prompt_guide_change`. The orchestrator cannot call `propose_prompt_guide`. Proposal limits hold. Proposals to `rewrite`, `delegate` or `routing` are refused.
- Briefs are recorded with their versions and outcome, and retention holds.
- Every route refuses tool tokens. The `/knowledge` routes and `knowledge_sources` are gone, and an old config containing that key fails with a clear message.
- A driver test, and a browser test of edit and approve.

## Order

1. Split out `boundaries.md`, then migration v13 and seeding
2. Injection: the target guides for the orchestrator, read from the DB
3. Brief recording and outcomes
4. API, then removal of the knowledge updater
5. Orchestrator and research proposal tools
6. Stats
7. Clients: tab, history, timeline brief, mobile
8. Docs: 07, 09, 10, 12, 14, README

---

[← Model cheat sheet](14-model-cheat-sheet.md) · [Index](../README.md) · [Android notifications →](16-android-notifications.md)
