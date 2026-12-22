# Security

[← Knowledge layer](09-knowledge.md) · [Index](../README.md) · [Evaluation →](11-evaluation.md)

---

| Risk | Mitigation |
|---|---|
| Executed code steals CLI credentials | Credentials only in orchestrator; sandboxes have none |
| Prompt-injected agent reads credentials via file tools | Per-session Unix user, path deny rules |
| Agent steals or misuses the GitHub sign-in | `gh` and authenticated git run in the core, never in a sandbox. Agents pass arguments to an allowlist that refuses local files, other hosts and token output; git never runs inside the agent-writable checkout. Changes to GitHub follow the chat's permission mode, and evaluations cannot reach GitHub |
| Agent plants a git hook or command in a repository T3 also uses | T3's git (`native/git.c`) can only start git, its own helpers and `gh`, enforced by Landlock, and refuses repository settings that redirect connections. Repository hooks and `git submodule` therefore do not run from T3. Accepted risk: git run by hand in a T3 terminal is plain git and does run hooks |
| A planted link redirects an attached file | Files the user attaches are saved in the project's `.quotient-attachments/`, which git ignores. The core creates each one by open directory, never follows links there and never overwrites. They stay until deleted by hand |
| LLM controls Docker | No socket in orchestrator; spawner exposes whitelisted actions only (images, CPU/RAM limits, no privileged) |
| A requested package is malicious or its install script misbehaves | The user approves every install, by exact Debian package name. It runs in a throwaway container with network access and limited root, but no workspace, credentials or Docker socket. The resulting image is only used by that project's sandboxes, which still have no network and run unprivileged. Accepted risk: during an install, that container can reach the host's network |
| Sandboxes reach each other | No sandbox network |
| Poisoned instruction updates | Updater proposes diffs, human approves |
| Agent leaks data through web tools (search queries, fetched URLs) | Accepted risk: CLI web tools are enabled because research and current docs need them. They run outside the sandbox. Don't put secrets in prompts; research findings and orchestrator notes stay pending until approved |
| Poisoned research findings | Every finding needs an https source, stays pending until approved, and only approved data reaches prompts |
| A guide edit or proposal weakens safety rules | Safety rules live in the read-only `knowledge/orchestrator/boundaries.md`, always sent after the guides. Research and the orchestrator can only propose model-guide changes, which stay pending until approved |
| Runaway loops burning quota | Per-prompt budget, ask above it |
| Quota bursts from fan-out | Parallelism off by default; when on, capped by `max_workers` and still bound by the per-prompt budget |
| ToS | Official CLIs only, on-demand use, no OAuth reuse in third-party proxies |

---

[← Knowledge layer](09-knowledge.md) · [Index](../README.md) · [Evaluation →](11-evaluation.md)
