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
- Quotient can calibrate relative costs from shared evaluation cases recorded in **`usage.db`**. No pilot has been run, so every model keeps its configured estimate until qualifying evaluations are recorded. See [Evaluation](11-evaluation.md).

---

[← Usage & quota](08-usage-and-quota.md) · [Index](../README.md) · [Security →](10-security.md)
