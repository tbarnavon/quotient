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
- `read_changes`, `accept_changes`, `deny_changes`: review the work of a worker that had [its own copy](#workers-on-a-copy-of-the-project).
- `resume_worker(id, instruction?, compact?)`: continue a worker that was cut off (below).

**What the user sees.** In T3 the chat records each worker launch, question, redirect, stop request and outcome. Each line shows the task, model, action, status and measured tokens (— until reported). The latest line updates while the worker runs. Earlier lines keep their recorded values. Open a line to read the brief, messages, tools and report in the worker’s own thread. Waiting and polling add no lines. The bridge does this only for a client that announces `quotient/workerSessions` in its ACP capabilities; others get the worker's rows in the main chat. A question to a finished worker opens a follow-up card. A resumed worker gets a new card too, which opens the same thread as before ([below](#resuming-a-cut-off-worker)). Codex reports tokens only at the end of a call and Qoder reports none, so their token counts can remain unknown.

**Automatic alerts** (pushed like usage notes): no progress for N minutes, the same command failing repeatedly, or the worker's tokens passing its share of the budget. The orchestrator hears about a stuck worker without having to ask.

A worker that could not use its tools ends as `provider_broken` ([05-routing.md](05-routing.md#broken-providers)).

## Resuming a cut-off worker

A worker outlives the prompt that started it. When it was cut off (the user stopped, the server restarted or crashed, quota, timeout, a provider error), the next prompt of that chat tells the orchestrator once: id, title, model, status, last progress and changed files. `resume_worker` continues the worker's own provider session, with the same model, account, title and effort, as a worker of the current prompt. Its first message says that it was cut off and must inspect the workspace before repeating anything, then gives the orchestrator's instruction and what the user has sent since. Nothing is resumed automatically.

In T3 the worker goes on in the thread it worked in last: its earlier steps stay, a line such as "Interrupted by a restart, resumed" marks the break, and the orchestrator's instruction and the new steps follow. The line names a reason only when it is certain (a restart or a usage limit). The chat gets a new card at the point of the resume, and the old card keeps its own outcome; both open that thread.

- A resume counts as a delegation and obeys the worker cap, budgets, quota blocks, blocked models and the current permission mode. Earlier approvals do not carry over.
- Refused: a worker of another chat or workspace, one still running, one that finished or escalated, a broken provider, no saved session or missing session files, a model or account that is gone, logged out or at its limit, remote workers (the other computer cannot continue a cancelled task), and a worker whose own copy is no longer kept. The refusal carries the brief and last progress for a new worker.
- A worker stopped with `stop_worker` can be resumed but is not listed.
- A worker that had its own copy of the project goes on in that copy.
- Claude, Codex and Kimi were checked to resume a session after the CLI was killed mid tool call. Qoder uses its `--resume` and has not been checked that way.
- Records are kept for 30 days.

**Compacting a worker.** Every step of a worker rereads its whole context, so a worker with a large one is expensive to continue. With `compact: true`, `resume_worker` and `redirect_worker` first ask the worker's own session for a summary, without tools, and then go on in a new session that gets the brief, that summary, the images given to the worker in this prompt and the message. It works the same for every provider. The call counts as the worker's tokens.

- The orchestrator decides. It sees the size of the worker's last request (`contextTokens` in the worker status, `context_tokens` in the note about cut-off workers) when the provider reports each request; this is not the worker's token total, which counts every reread.
- A context known to be under 50,000 tokens is not compacted. When the summary fails, takes over five minutes or does not match the task, the worker goes on in its old session. `compaction` in the worker status says what happened.
- When the subscription reaches its limit during the summary, or before the new session answers, the old session stays the one to resume.
- Workers on a paired computer cannot be compacted from here.

## Workers on a copy of the project

Workers on this computer normally share the chat's folder, so two that edit at once can overwrite each other, and a worker on a paired computer works on files of that computer. With a copy, the worker gets the project as it is now in a fresh folder of its own, and its work comes back as a diff that the orchestrator accepts or denies.

- `start_worker(…, separate_copy: true)`: a copy on this computer.
- `start_remote_worker(…, copy_project: true)`, instead of `project`: a copy on the paired computer. `list_environments` shows `copies: true` where that works; an older version is refused clearly.

**What is copied:** the files as they are, with uncommitted and new ones. Left out are `.git`, everything git ignores and, in a folder without git, what its `.gitignore` files name, `.env` and `.env.*` (examples such as `.env.example` are copied) and dependency folders. Links that lead outside the project and names that do not work on every system (a colon, a backslash, control characters, Windows device names, names that differ only in case) are left out too, and the result says how many. The worker is told that it works in a copy without git history, what was left out and whether installed packages are there ([execution model](04-execution-model.md)).

**To a paired computer** the files go over the encrypted link in pieces. After a lost connection the upload goes on where it was. The other side keeps the files it received, so a later copy of the same project sends only what changed.

**Review.** `wait_worker` and `get_worker_status` say that there are changes, with the id, the number of files and lines.

- `read_changes()` lists the diffs of the chat; with `change_id` it gives the files with their line counts; with `page` or `path` the diff itself, 30,000 characters at a time.
- `accept_changes(change_id)` applies the whole diff or nothing. Edits made meanwhile to other parts of the same files are merged. If something does not fit, nothing is changed and the result names the files and lines that clash; it can be tried again once that is settled. In Supervised mode the user is asked first and sees the files. A file keeps its permissions; only its execute bit changes, if the worker changed it.
- **When applying is interrupted** by an error or a crash, everything written so far is taken back: at once, or at the next start, and prompts in that project wait up to 2 minutes for it. A file edited since then stays as it is, and its version from before is kept in a `.quotient-apply-…` folder in the project. If something cannot be put back, for instance on a full disk, its original stays in that folder too; Quotient tries again at every start and before the next acceptance there, which is refused until it works. The orchestrator is told in each prompt what is missing and where it is, until it is settled or the folder is deleted.
- `deny_changes(change_id, reason, send_to_worker?)` records the reason and can send it to the worker, which goes on in its copy while it still takes messages. The result says when it cannot.
- After a denial the next diff holds all of the worker's work so far; after an acceptance only what is new. A newer diff replaces an older undecided one. A diff cannot be accepted twice or after a denial.
- A worker that was stopped, failed or hit a limit offers its work too, marked `unfinished`. One cut off by a restart does so at the next start; on a paired computer its work is then lost.

Each diff is kept with its worker, time, decision, reason and clashes, and can be read, and if undecided accepted, in later prompts and after a restart. A later prompt is told once about undecided ones.

| Limit | Value |
|---|---|
| One copy | 50,000 files, 1 GiB, 200 MiB per file |
| Undecided diffs | 180 days |
| Decided diffs | 90 days; the patch itself only up to 64 MiB |
| Folder of a copy | 14 days after its last use |
| Stored files of copies | 10 GiB on this computer, 5 GiB for each paired one; at least 512 MiB of the disk stays free |
| Unfinished uploads | 4 per paired computer, dropped after 10 minutes without a piece |
| Merging in one file | 16 MiB; above that, and in binary files, two different edits clash |

Files needed by an undecided diff are not cleaned up early. The stored files are in `project-copies` in the state folder, and [backups](19-backup.md) leave them out: after a restore, an undecided diff can still be read but not accepted. When stored files cannot be read for a moment, nothing is cleaned up that time.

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

With two paired computers (Settings → Devices; see [Devices](10-security.md#devices-paired-over-the-relay)), the orchestrator of one can run a worker on the other, with that machine's files and model accounts. The conversation stays where it is, so its prompt cache is untouched; the brief goes out, and progress, approval requests and the final report come back.

- `list_environments` shows each paired environment: whether it is online and accepts work, and its projects and models. `start_remote_worker` names the environment, a model and a project there, or `copy_project: true` for [a copy of this chat's project](#workers-on-a-copy-of-the-project), or neither for an empty workspace. Both tools exist only while the link is on and an environment is paired.
- The first one of a chat for each environment asks for approval, in every permission mode. So does the first that sends a copy of the project, with the number and size of its files, also when a worker without one was approved before.
- The worker is then handled like a local one: `wait_worker`, `get_worker_status`, `ask_worker`, `redirect_worker`, `stop_worker`, the worker cap and the delegation budget. Its tokens count towards the turn's budget, but the calls are recorded only by the environment that made them.
- The worker's chat shows its messages, tool calls and command output as they happen, including follow-up work. Long inputs and outputs are shortened. After a long gap in the connection, the chat says how many steps it missed. If either computer is too old for this, the card still shows progress and the final report.
- Images attached to the message are sent along. The approval says how many. A computer too old to receive them gets the task without them.
- Allowing work from a computer also lets its user approve Debian installs and download-only access for that work's sandboxes. The worker asks in the chat that started it, in every permission mode. Both computers need a version that supports these requests. Other approvals, including budget increases, stay unavailable.
- A project on the other computer uses its own packages and allowed sites. Later copies of the same project from the same computer share theirs. An empty workspace keeps them for that task only.
- A computer runs at most 10 tasks of each paired computer at once. A worker that finds no place waits, says so, and starts by itself when one is free. Waiting does not count as being idle or out of contact; stopping the worker ends it. A copy that was already sent stays there meanwhile.
- A lost connection does not fail the worker. After 10 minutes without contact it ends here with an error saying that the work may still be running there.
- When a computer starts again after its turns were cut off, it tells the others to stop the tasks those turns were following, if less than 10 minutes have passed.

Pairing two computers under Devices pairs their cores automatically, once both have a Quotient core. Receiving work follows the device's **allowed** switch on the machine that does it; received tasks are listed under Devices and can be stopped there. Environments paired by hand in the core's own settings are left as they are, unless the core of a computer paired under Devices no longer has the pairing: then the two pair anew, and receiving work follows the switch.

## Research runs

**Research now** on the cheat sheet starts an untracked orchestrator turn in a scratch chat. It may only start workers on CLIs with web search, and those workers can only `propose_model_profile`, `report_progress` and `escalate`. Findings need an https source and arrive pending. The run cannot raise its budget; it stops when the budget runs out.

---

[← Routing policy](05-routing.md) · [Index](../README.md) · [Prompt rewriting →](07-prompt-rewriting.md)
