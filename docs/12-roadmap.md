# Roadmap

[← Evaluation](11-evaluation.md) · [Index](../README.md) · [Open questions & decisions →](13-open-questions.md)

---

| Phase | Deliverable |
|---|---|
| **0 — Spike** | Claude Code with shell disabled + MCP `exec` into a container + shared volume. Does it code as well? |
| **1 — Fork** | Fork T3 Code into a new repo named **quotient**, described as "a fork of T3 Code" (unofficial); this design doc moves into its `docs/`. |
| **1b — Map** | Map T3 Code (`apps/server` adapters, thread lifecycle); list which desktop/web UI features I actually use and strip the rest; `t3 serve` on the VM; desktop + phone connected to it |
| **2 — Sandboxes** | Spawner service + MCP tool; per-conversation containers; per-session Unix users |
| **3 — Usage** | `usage.db`, logging per CLI, read-only SQL tool |
| **4 — Knowledge** | `models.md` from real tests, guides, provider-neutral orchestrator instructions + per-CLI rendering |
| **5 — Multi-CLI** | Adapter layer proven on Claude, then Codex as soon as I have ChatGPT; Gemini/Qoder only if I subscribe |
| **6 — Eval & tune** | Eval set, quota weights, thresholds, weekly updater with approval |
| **7 — Dashboard** | Optional usage page, visible in the desktop and phone apps |
| **8 — Model cheat sheet** | Per-model card with adapter capabilities, researched strengths, approved notes, measured results ([plan](14-model-cheat-sheet.md)) |
| **9 — Prompting tab** | Versioned prompting guides, reviewed proposals, brief history and per-version results ([plan](15-prompting.md)) |

---

[← Evaluation](11-evaluation.md) · [Index](../README.md) · [Open questions & decisions →](13-open-questions.md)
