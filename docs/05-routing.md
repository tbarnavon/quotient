# Routing policy

[← Execution model](04-execution-model.md) · [Index](../README.md) · [Delegation & escalation →](06-delegation.md)

---

**Orchestrator** is the default picker choice. Its default model is always the newest Claude Opus; Settings can pick another. The orchestrator chooses whether to answer itself or delegate to a configured model and subscription. **Efficient** minimizes total effort at the required quality bar. It can select a stronger worker upfront to avoid expensive rework, and keeps small requests simple. **Fast** prioritizes elapsed time and can use independent workers concurrently when parallelism is enabled. Choose a specific model and subscription for direct execution.

The orchestrator delegates self-contained work by default, before investigating it. These triggers say to whom (examples assume an Opus orchestrator):

| # | Trigger | Example |
|---|---|---|
| 1 | **Free model** | Searches, summaries, mechanical edits, doc updates: simple work that is easy to check |
| 2 | **Quota balancing** | Another subscription or account with room, above all when the orchestrator's is above **90%** of its window (configurable). Between accounts of one model, the one with the most room |
| 3 | **Cheaper model is enough** | "Implement feature + tests", about 8–10 tool calls or more → **full delegation to Sonnet**, with escalation |
| 4 | **Missing capability** | A model clearly better at X per the approved [model cheat sheet](14-model-cheat-sheet.md). Making an image needs no worker: every model has [`generate_image`](04-execution-model.md) |
| 5 | **Second opinion** | Cross-family review of code or a plan |
| 6 | **Explicit request** | "Ask Gemini to…" |

These triggers reach the model through `knowledge/orchestrator/routing.md`; keep the two in step. A free model or another subscription spares the orchestrator's quota. A cheaper model on the same subscription does not: Sonnet costs about half of Opus per token, so very short work does not repay the brief, the wait and the check. Independent parts with separate write boundaries go to several workers, up to the cap.

Two things are done in code, because text alone was not followed:

- **Reminder.** After 12 work calls of its own in a turn without a worker (commands, GitHub calls, native file tools), the next tool result tells the orchestrator to hand over what is left, and names up to three workers that are not quota-blocked: free ones first, then a cheaper model of each subscription, most room first. At most twice a turn, and not while a worker runs, without delegations left or without a candidate. It refuses nothing. Direct model use, workers and evaluations never get it.
- **Accounts.** When several accounts offer one model, `start_worker` picks the account itself: the one with the most known room divided by one more than the workers already running on it, over all chats, so parallel workers spread out. Accounts that are at their limit, signed out or just refused are skipped. Unknown usage is not zero: the requested account stays when its own usage is unknown, and an account with unknown usage is chosen only when the requested one cannot run. `keep_account` keeps the account the user asked for, and evaluations always run the model they name. The result names the account used (`account`) and the model it replaced (`switched_from`). The request and `get_usage` still list the accounts with the most room first.

A model is marked free only while its rate is current: a free offer can end.

With parallelism enabled, Efficient runs up to 3 workers (or `max_workers` if lower), for independent parts only; Fast runs up to `max_workers` and parallelizes whenever it saves time. Fast requires parallelism and at least two configured workers (see [Parallelism](01-goals-and-principles.md#parallelism-off-by-default)).

Do **not** delegate: short Q&A, tasks heavily dependent on conversation context or already read into, tiny edits.

**Variant:** for a prompt a cheaper model can fully handle, the orchestrator only triages and that model handles it end to end.

**Budget per prompt:** max number of conversations and tokens; above it, ask me. Starts with a conservative default (a few delegated conversations per prompt), then tuned from `usage.db`.

**Generated files:** images and previews are shown **inline in the chat**, with a download link for other files.


## Cheat sheet in the prompt

In Efficient and Fast modes the orchestrator's model catalog carries a `cheat_sheet` per model: only approved strengths, weaknesses, vision, context size, notes and measured results, notes scoped to another project left out, capped at about 4,000 characters. Direct model use and workers get nothing. The orchestrator can propose notes with `record_model_note` (at most 3 per prompt); they stay pending until approved on the cheat-sheet page.

---

[← Execution model](04-execution-model.md) · [Index](../README.md) · [Delegation & escalation →](06-delegation.md)

## Measured costs from finished tasks

Each model starts with a hand-set `relative_cost`. Worker tasks of the last 30 days that finished `ok` can refine it, with no evaluation run. A model needs 5 such tasks of one task type, and another model with 5 of the same type to compare with. The comparison uses the first unit both share:

| Basis in the catalog | Compared | Between |
| --- | --- | --- |
| `measured_credits` | median credits per task | models on one subscription |
| `measured_quota` | median estimated percent of one quota window per task, from rates of at least medium confidence | models on one subscription |
| `measured_tokens` | median budget tokens per task (non-estimated only) | models of one provider |

Percentages of different subscriptions are never compared. Credits and quota include each model's price, so they replace the hand-set ratios between the compared models, on the hand-set scale. Tokens say nothing about price, so they only scale each model's own hand-set cost. A factor stays between 0.5 and 2. Real tasks are not identical: cheaper models tend to get easier ones, which the clamp only limits.

An evaluation result wins (`measured`, see [11-evaluation.md](11-evaluation.md)), and a cost written in the configuration file wins over both. Without enough data the value stays `configured`. A chat keeps the values it first saw. The cheat sheet screen of the app still shows only evaluation results.

## Broken providers

A worker ends as `provider_broken`, not `ok`, when nothing of its reached Quotient's tools and there is a sign it tried: its CLI refused two or more Quotient calls, reported the tool server as failed, or the answer says the tools could not be used after a refused call or with a CLI that never connected. A call that reaches Quotient and is refused by the user or by policy, or a command that fails, is a working connection. A text-only answer that needed no tool stays `ok`.

The reason is on the worker's card. The orchestrator is told to use another provider, and that account is left out of the suggested and balanced candidates for 30 minutes, or until one of its tool calls succeeds. This is kept in memory only.
