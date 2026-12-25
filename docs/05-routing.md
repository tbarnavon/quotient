# Routing policy

[← Execution model](04-execution-model.md) · [Index](../README.md) · [Delegation & escalation →](06-delegation.md)

---

**Orchestrator** is the default picker choice. The configured orchestrator LLM chooses whether to answer itself or delegate to a configured model and subscription. **Efficient** minimizes total effort at the required quality bar. It can select a stronger worker upfront to avoid expensive rework. **Fast** prioritizes elapsed time and can use independent workers concurrently when parallelism is enabled. Choose a specific model and subscription for direct execution.

The orchestrator considers delegation when one of these applies (examples below assume a Claude orchestrator):

| # | Trigger | Example |
|---|---|---|
| 1 | **Quota balancing** | Orchestrator's subscription above **90%** of its window (configurable) → shift work to a subscription with room left |
| 2 | **Cheaper model is enough** | Task a cheaper model can handle (e.g. Sonnet), large vs. its brief, verifiable ("implement feature + tests") → **full delegation to Sonnet**, with escalation |
| 3 | **Missing capability** | A model clearly better at X per the approved [model cheat sheet](14-model-cheat-sheet.md). Making an image needs no worker: every model has [`generate_image`](04-execution-model.md) |
| 4 | **Second opinion** | Cross-family review of code or a plan |
| 5 | **Explicit request** | "Ask Gemini to…" |

These triggers reach the model through `knowledge/orchestrator/routing.md`; keep the two in step. Self-contained work goes to a worker when that lowers the total. A free model or another subscription spares the orchestrator's quota. A cheaper model on the same subscription does not: Sonnet costs about half of Opus per token, so it needs long work, handed over whole, to make up for the brief, the wait and the check.

Efficient uses one worker at a time. Fast requires parallelism and at least two configured workers (see [Parallelism](01-goals-and-principles.md#parallelism-off-by-default)).

Do **not** delegate: short Q&A, tasks heavily dependent on conversation context, small edits where the brief would be longer than the work.

**Variant:** for a prompt a cheaper model can fully handle, the orchestrator only triages and that model handles it end to end.

**Budget per prompt:** max number of conversations and tokens; above it, ask me. Starts with a conservative default (a few delegated conversations per prompt), then tuned from `usage.db`.

**Generated files:** images and previews are shown **inline in the chat**, with a download link for other files.


## Cheat sheet in the prompt

In Efficient and Fast modes the orchestrator's model catalog carries a `cheat_sheet` per model: only approved strengths, weaknesses, vision, context size, notes and measured results, notes scoped to another project left out, capped at about 4,000 characters. Direct model use and workers get nothing. The orchestrator can propose notes with `record_model_note` (at most 3 per prompt); they stay pending until approved on the cheat-sheet page.

---

[← Execution model](04-execution-model.md) · [Index](../README.md) · [Delegation & escalation →](06-delegation.md)
