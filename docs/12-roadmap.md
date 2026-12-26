# Roadmap

[← Evaluation](11-evaluation.md) · [Index](../README.md) · [Open questions & decisions →](13-open-questions.md)

---

| Phase | Deliverable | Status |
|---|---|---|
| **0 — Spike** | Claude Code with shell disabled + MCP `exec` into a container + shared volume. Does it code as well? | **Partly done.** Native file hooks and MCP shell execution are implemented. The live Claude/Docker spike and coding-quality comparison are unverified here. |
| **1 — Fork** | Fork T3 Code into a new repo named **quotient**, described as "a fork of T3 Code" (unofficial); this design doc moves into its `docs/`. | **Done.** The repository contains the unofficial T3 source fork, its scope log and the design docs. |
| **1b — Map** | Map T3 Code (`apps/server` adapters, thread lifecycle); list which desktop/web UI features I actually use and strip the rest; `t3 serve` on the VM; desktop + phone connected to it | **Partly done.** The fork has a dedicated provider driver and documented source removals, and supports remote desktop and Android clients. A live VM-to-device pairing test is unverified here. |
| **2 — Sandboxes** | Spawner service + MCP tool; per-conversation containers; per-session Unix users | **Partly done.** Docker spawner, workspace boundaries, per-conversation containers and per-session Unix identities are implemented. Local tests cover the spawner protocol. The Docker workflow builds the test stack and runs commands in a real sandbox; it runs on GitHub. |
| **3 — Usage** | `usage.db`, logging per CLI, read-only SQL tool | **Done.** SQLite records CLI usage and the authenticated SQL tool enforces read-only queries. |
| **4 — Knowledge** | `models.md` from real tests, guides, provider-neutral orchestrator instructions + per-CLI rendering | **Partly done.** Provider-neutral instructions and per-provider guide rendering are implemented. Live model findings to replace provisional catalog assumptions are unverified. |
| **5 — Multi-CLI** | Adapter layer proven on Claude, then Codex; Gemini/Qoder only if I subscribe | **Partly done.** Adapters for Claude, Codex, Qoder and Kimi are present. Local and replay tests cover protocol behavior. Live model behavior and account isolation are unverified here. |
| **6 — Eval & tune** | Eval set, quota weights, thresholds, weekly updater with approval | **Partly done.** The evaluation runner saves results, quota thresholds are configurable, and guide research has a weekly due interval and operator review. Live quality, quota savings and tuned weights remain unverified. |
| **7 — Dashboard** | Optional usage page, visible in the desktop and phone apps | **Implemented.** The usage API supports the web, desktop and Android dashboards. Android shows cost, tokens, limits, totals, model and time breakdowns, and reported subscription credits. The Android screen has yet to be checked on a device. |
| **8 — Model cheat sheet** | Per-model card with adapter capabilities, researched strengths, approved notes, measured results ([plan](14-model-cheat-sheet.md)) | **Done.** The model page includes adapter capability declarations, research, note review and recorded-task metrics. Live provider capability claims and comparative quality remain unverified. |
| **9 — Prompting tab** | Versioned prompting guides, reviewed proposals, brief history and per-version results ([plan](15-prompting.md)) | **Done.** Versioned guides, reviewed proposals, brief history and per-version statistics are implemented. Live gains from changes to guides remain unverified. |
| **10 — Autonomy** | Mandatory task list, resume after usage limits per project, project memory, quota forecast with a reset, usage alerts on Android, overview of running chats, recap of an old chat, answers from an Android notification | **Partly done.** Implemented with local tests. The screens, the alerts and the answers have yet to be checked on a device. |
| **11 — Remote workers** | Pair environments through an encrypted link and run a worker on another one | **Partly done.** The core is implemented, images attached to the message included, with local tests against a fake relay. A live test on two real machines is still open. |

---

[← Evaluation](11-evaluation.md) · [Index](../README.md) · [Open questions & decisions →](13-open-questions.md)
