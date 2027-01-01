# Delegation & escalation

[← Routing policy](05-routing.md) · [Index](../README.md) · [Prompt rewriting →](07-prompt-rewriting.md)

---

Every brief includes the original prompt, the rewritten task, the relevant context/files, the expected output, and the escalation block below.

## Three exits

1. **Recon** — read brief + relevant files, change nothing → go, or report immediately.
2. **Stop signals** (measurable, not "I feel stuck"):
   - same failure 3× with different approaches
   - needs a decision the brief doesn't cover
   - real scope clearly larger than announced
3. **Structured report** so the orchestrator resumes without redoing the investigation.

## Escalation block (appended to every brief)

```text
Before you start, take a quick look: read the brief and the relevant files,
without changing anything. If the brief is ambiguous or contradicts what you
see, or if the task is clearly bigger than described, stop and report it
right away. A fast report is more useful than a long attempt, because it
lets the orchestrator send the task to the right model or clarify the brief.

While you work, stop and report if:
- the same problem fails 3 times despite different approaches,
- you need a decision that the brief doesn't cover,
- the real scope is clearly bigger than announced.

Stopping in these cases is a good result, not a failure: the orchestrator
would rather know quickly than get a forced solution. Otherwise, go all the
way, including checking your own work (tests, build).

If you stop, report:
- STATUS: blocked | needs decision | scope too large
- What you checked and what you found
- What you tried, and why it failed
- What would unblock you (information, decision, more capable model)
- The state of the files (what was changed)
```

## Worker status

The orchestrator can check on a running worker at three levels, cheapest first:

| Level | How | Cost to the worker |
|---|---|---|
| **1. Passive snapshot** (default) | `get_worker_status(id)`: the server builds it from the worker's event stream (current step, last tool calls, files changed, tokens used, elapsed time, time since last progress, repeated failures). | **None**: the worker is not touched. |
| **2. Worker progress notes** | The worker calls a `report_progress(step, done, next)` MCP tool at milestones (asked for in every brief). Shown in the snapshot, and as a row of its own in the chat. | A few tokens per milestone. |
| **3. Ask the worker** | `ask_worker(id, question)` sends a message into its session, answered at its next turn boundary. | Real tokens + interrupts its flow. **Rare use only.** |

**Waiting with check-ins.** Since the orchestrator waits for its workers, it uses `wait_worker(id)`: it returns when a worker finishes or escalates, when the user sends a message, or when a worker has been quiet for 4 minutes, with a short status snapshot, so the orchestrator can keep waiting, redirect or stop. A Claude orchestrator is otherwise left alone for up to 50 minutes, inside its one-hour prompt cache; others look every 4 minutes, because their HTTP clients may drop a longer silent request. The server sets the length, because each check makes the orchestrator reread its conversation. Repeated `get_worker_status` calls on a running worker wait the same way.

**Waiting for CI.** `wait_github_run` waits for a GitHub Actions run in the core, so following a build or a release costs one model call instead of one per look. It looks about every 20 seconds and returns when the run completes, a job fails (unless `until_complete`), the user sends a message or the turn is cancelled, or after the same longest wait as `wait_worker`. A run that is not there yet is waited for 90 seconds; rate limits and passing errors are retried with backoff. The report holds the jobs, and for a failed one its failed steps, annotations and the end of its log. Workers have it too. For commands, `exec` may run up to 10 minutes (under 5 for Codex, Qoder and Kimi), so a test suite needs no polling.

**Control actions:**
- `redirect_worker(id, instruction, compact?)`: new instruction delivered at the next turn boundary; `compact` shortens the worker's session first (below).
- **Images added later.** When the user attaches images after a worker started (a message sent while it runs), the next `ask_worker` or `redirect_worker` carries the new ones, and only those: the worker keeps what it already has. One worker session takes at most 20 images and 20 million base64 characters (about 15 MB) in all. The result says how many went (`images_sent`) or why some stayed (`images_not_sent`): the limit, an unsupported file, a model without vision, or a paired computer on an older version. On a paired computer the images go ahead of the message in pieces, and the user is asked, with their number, before images first go to that computer in the chat; refusing sends the text alone.
- `stop_worker(id)`: stop it; files stay as they are and the snapshot is kept for the report.
- `resume_worker(id, instruction?, compact?)`: continue a worker that was cut off (below).

**What the user sees.** In T3 the chat records each worker launch, question, redirect, stop request and outcome. Each line shows the task, model, action, status and measured tokens (— until reported). The latest line updates while the worker runs. Earlier lines keep their recorded values. Open a line to read the brief, messages, tools and report in the worker’s own thread. Waiting and polling add no lines. The bridge does this only for a client that announces `quotient/workerSessions` in its ACP capabilities; others get the worker's rows in the main chat. A question to a finished worker opens a follow-up card. A resumed worker gets a new card too, which opens the same thread as before ([below](#resuming-a-cut-off-worker)). Codex reports tokens only at the end of a call and Qoder reports none, so their token counts can remain unknown.

**Automatic alerts** (pushed like usage notes): no progress for N minutes, the same command failing repeatedly, or the worker's tokens passing its share of the budget. The orchestrator hears about a stuck worker without having to ask.

A worker that could not use its tools ends as `provider_broken` ([05-routing.md](05-routing.md#broken-providers)).

## Resuming a cut-off worker

A worker outlives the prompt that started it. When it was cut off (the user stopped, the server restarted or crashed, quota, timeout, a provider error), the next prompt of that chat tells the orchestrator once: id, title, model, status, last progress and changed files. `resume_worker` continues the worker's own provider session, with the same model, account, title and effort, as a worker of the current prompt. Its first message says that it was cut off and must inspect the workspace before repeating anything, then gives the orchestrator's instruction and what the user has sent since. Nothing is resumed automatically.

In T3 the worker goes on in the thread it worked in last: its earlier steps stay, a line such as "Interrupted by a restart, resumed" marks the break, and the orchestrator's instruction and the new steps follow. The line names a reason only when it is certain (a restart or a usage limit). The chat gets a new card at the point of the resume, and the old card keeps its own outcome; both open that thread.

- A resume counts as a delegation and obeys the worker cap, budgets, quota blocks, blocked models and the current permission mode. Earlier approvals do not carry over.
- Refused: a worker of another chat or workspace, one still running, one that finished or escalated, a broken provider, no saved session or missing session files, a model or account that is gone, logged out or at its limit, and remote workers (the other computer cannot continue a cancelled task). The refusal carries the brief and last progress for a new worker.
- A worker stopped with `stop_worker` can be resumed but is not listed.
- Claude, Codex and Kimi were checked to resume a session after the CLI was killed mid tool call. Qoder uses its `--resume` and has not been checked that way.
- Records are kept for 30 days.

**Compacting a worker.** Every step of a worker rereads its whole context, so a worker with a large one is expensive to continue. With `compact: true`, `resume_worker` and `redirect_worker` first ask the worker's own session for a summary, without tools, and then go on in a new session that gets the brief, that summary, the images given to the worker in this prompt and the message. It works the same for every provider. The call counts as the worker's tokens.

- The orchestrator decides. It sees the size of the worker's last request (`contextTokens` in the worker status, `context_tokens` in the note about cut-off workers) when the provider reports each request; this is not the worker's token total, which counts every reread.
- A context known to be under 50,000 tokens is not compacted. When the summary fails, takes over five minutes or does not match the task, the worker goes on in its old session. `compaction` in the worker status says what happened.
- When the subscription reaches its limit during the summary, or before the new session answers, the old session stays the one to resume.
- Workers on a paired computer cannot be compacted from here.

## Review policy

- Read the summary + diff, not the full transcript (transcript available if needed).
- Deep review only when stakes justify it (security, architecture, sensitive code).

## Learning from workers

When a worker fails, escalates or surprises it, the orchestrator may record a short note about that model with `record_model_note` (global or for this project). Workers cannot. Notes wait for approval on the [model cheat sheet](14-model-cheat-sheet.md) before they reach any prompt.

## Reporting a bug in Quotient

Models often work around a tool that misbehaves without saying so. With `report_bug(summary, details, tool?)` the orchestrator, a directly used model or a worker reports a bug in Quotient itself: its tools, sandbox, workers or instructions, not the project they work on. The work goes on; nothing waits for the user.

- The summary appears as a notice in the chat, with the model that sent it.
- The full report is kept in the table `bug_reports` of `usage.db`, on this server only. Ask any chat "which Quotient bugs were reported?": the model reads them with `read_sql`.
- At most 5 per prompt, workers included; the same summary for the same tool counts once per prompt.
- Not offered to remote workers, model research and evaluations.

## Remote workers

With two paired computers (Settings → Devices; see [Devices](10-security.md#devices-paired-over-the-relay)), the orchestrator of one can run a worker on the other, with that machine's files and model accounts. The conversation stays where it is, so its prompt cache is untouched; only the brief goes out, and progress and the final report come back.

- `list_environments` shows each paired environment: whether it is online and accepts work, and its projects and models. `start_remote_worker` names the environment, a project (or none, for an empty workspace) and a model. Both tools exist only while the link is on and an environment is paired.
- The first one of a chat for each environment asks for approval, in every permission mode.
- The worker is then handled like a local one: `wait_worker`, `get_worker_status`, `ask_worker`, `redirect_worker`, `stop_worker`, the worker cap and the delegation budget. Its tokens count towards the turn's budget, but the calls are recorded only by the environment that made them.
- On the other machine it can only run sandboxed commands, edit files of its folder and report. Nothing there waits for an approval. Images attached to the message are sent along; the approval says how many. A computer running an older version gets the task without them.
- A lost connection does not fail the worker. After 10 minutes without contact it ends here with an error saying that the work may still be running there.

Pairing two computers under Devices pairs their cores automatically, once both have a Quotient core. Receiving work follows the device's **allowed** switch on the machine that does it; received tasks are listed under Devices and can be stopped there. Environments paired by hand in the core's own settings are left as they are, unless the core of a computer paired under Devices no longer has the pairing: then the two pair anew, and receiving work follows the switch.

## Research runs

**Research now** on the cheat sheet starts an untracked orchestrator turn in a scratch chat. It may only start workers on CLIs with web search, and those workers can only `propose_model_profile`, `report_progress` and `escalate`. Findings need an https source and arrive pending. The run cannot raise its budget; it stops when the budget runs out.

---

[← Routing policy](05-routing.md) · [Index](../README.md) · [Prompt rewriting →](07-prompt-rewriting.md)
