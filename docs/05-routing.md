# Routing policy

[← Execution model](04-execution-model.md) · [Index](../README.md) · [Delegation & escalation →](06-delegation.md)

---

Default: **the orchestrator answers.** Delegate when one of these applies (examples below assume a Claude orchestrator):

| # | Trigger | Example |
|---|---|---|
| 1 | **Quota balancing** | Orchestrator's subscription above **90%** of its window (configurable) → shift work to a subscription with room left |
| 2 | **Cheaper model is enough** | Task a cheaper model can handle (e.g. Sonnet), large vs. its brief, verifiable ("implement feature + tests") → **full delegation to Sonnet**, with escalation |
| 3 | **Missing capability** | Image generation, a model clearly better at X per `models.md` |
| 4 | **Second opinion** | Cross-family review of code or a plan |
| 5 | **Explicit request** | "Ask Gemini to…" |

By default, one task goes to one model at a time. Splitting work across agents running at the same time only happens if parallelism is enabled (see [Parallelism](01-goals-and-principles.md#parallelism-off-by-default)).

Do **not** delegate: short Q&A, tasks heavily dependent on conversation context, small edits where the brief would be longer than the work.

**Variant:** for a prompt a cheaper model can fully handle, the orchestrator only triages and that model handles it end to end.

**Budget per prompt:** max number of conversations and tokens; above it, ask me. Starts with a conservative default (a few delegated conversations per prompt), then tuned from `usage.db`.

**Generated files:** images and previews are shown **inline in the chat**, with a download link for other files.

---

[← Execution model](04-execution-model.md) · [Index](../README.md) · [Delegation & escalation →](06-delegation.md)
