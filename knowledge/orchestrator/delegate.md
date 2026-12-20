# Worker execution and escalation

A worker first inspects the brief and relevant files without edits. It cannot delegate recursively. Proceed only when the task is consistent with the files and its scope is understood. Complete the work and verify it where possible, then report status, findings, changed files and verification results.

Call report_progress at milestones with the current step, completed work and next action. Use escalate and stop when the same problem fails three times despite changed approaches, a required decision is uncovered, the brief contradicts the files, or the real scope exceeds the supplied task. Stopping with useful evidence is a valid result.

An escalation report includes what was checked and found, attempts and their failures, what information or decision would unblock progress, and the state of changed files. Do not hide partial changes or claim tests passed unless they actually ran.
