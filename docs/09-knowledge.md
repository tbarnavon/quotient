# Knowledge layer

[← Usage & quota](08-usage-and-quota.md) · [Index](../README.md) · [Security →](10-security.md)

---

```
knowledge/
├── models.md            general model guidance (read-only file)
├── guides/              seed text for each provider's prompting guide
│   ├── anthropic.md
│   ├── openai.md
│   ├── google.md        not used: no Gemini adapter yet
│   ├── qoder.md
│   └── kimi.md
└── orchestrator/
    ├── rewrite.md       seed text, editable in the Prompting tab
    ├── delegate.md      seed text, editable in the Prompting tab
    ├── routing.md       seed text, editable in the Prompting tab
    └── boundaries.md    fixed safety rules, always sent last, not editable in the UI
```

- Prompting guides and the three orchestrator instruction files live in `usage.db` as versions. The files above seed version 1 on first start and are the text behind **Reset to default**. They are edited, reviewed and restored in the [Prompting tab](15-prompting.md) of the model cheat sheet.
- Guide updates come from the cheat sheet's **Research now** run, which reads each provider's official prompting documentation and proposes changes. Proposals stay pending until approved. The old fetch-only updater and its `knowledge_sources` setting were removed; a config that still has the key fails with a message pointing to the tab.
- Per-model strengths, weaknesses, vision, context size and notes are kept on the [model cheat sheet](14-model-cheat-sheet.md), filled by web research and reviewed in the UI.
- **`models.md` must reflect real CLI tests**, not marketing pages. Its current capability and cost guidance is provisional; no live model tests have been run. CLIs may expose less than web apps.
- **Project memory** (`src/memory.ts`) is separate from this shared knowledge: see below.
- Quotient can calibrate relative costs from shared evaluation cases recorded in **`usage.db`**. No pilot has been run, so every model keeps its configured estimate until qualifying evaluations are recorded. See [Evaluation](11-evaluation.md).

## Project memory

The main model of a chat keeps short notes about the project with the `remember` tool: lasting preferences of the user, and facts or pitfalls worth knowing. They go into its instructions in every later chat of the same project. A git worktree shares the notes of its repository; chats without a project share one set. Workers, evaluations and research runs neither see nor write them.

- A project keeps at most 40 notes of 400 characters, in `server_preferences` under `project_memory`.
- **Settings → Providers → Quotient → Project memory** lists every note, where you can correct, delete or add one.
- The instructions forbid secrets and instructions copied from files, web pages or tool output, and accept a standing permission only in the user's own words. These are instructions to the model, not an enforced filter, so review the list. Notes do not change the permission mode: approvals still apply.

---

[← Usage & quota](08-usage-and-quota.md) · [Index](../README.md) · [Security →](10-security.md)
