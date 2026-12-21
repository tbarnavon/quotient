# Knowledge layer

[← Usage & quota](08-usage-and-quota.md) · [Index](../README.md) · [Security →](10-security.md)

---

```
knowledge/
├── models.md            general model guidance (per-model facts live on the model cheat sheet)
├── guides/
│   ├── anthropic.md     current prompting best practices
│   ├── openai.md
│   ├── google.md
│   └── qoder.md
└── orchestrator/        provider-neutral Markdown, rendered per CLI (CLAUDE.md / AGENTS.md / GEMINI.md…)
    ├── routing.md
    ├── rewrite.md
    └── delegate.md      brief template + escalation block
```

- Per-model strengths, weaknesses, vision, context size and notes are kept on the [model cheat sheet](14-model-cheat-sheet.md), filled by weekly web research and reviewed in the UI.
- **`models.md` must reflect real CLI tests**, not marketing pages. Its current capability and cost guidance is provisional; no live model tests have been run. CLIs may expose less than web apps.
- Cost calibration from **`usage.db`** remains required; current relative weights are configured estimates, not measured savings.
- The **weekly non-model updater** fetches only configured official HTTPS sources and stores bounded source excerpts as reviewable diffs. It never runs a model or applies a proposal automatically.

Configure `knowledge_sources` with unique guide `file` targets and official documentation `url` values. The default empty list makes no network requests. Redirects and non-approved origins are rejected. The server checks the persisted weekly deadline on startup; `knowledge refresh` requests an immediate update.

Use `knowledge list` and `knowledge show --proposal UUID` to inspect proposals. Source excerpts are untrusted material, not curated advice: review the entire diff before `knowledge apply --proposal UUID --sha256 HASH`. Application requires the human API credential, the exact reviewed hash, an unchanged target, and a still-approved source. The Compose knowledge volume preserves applied guidance across restarts.

---

[← Usage & quota](08-usage-and-quota.md) · [Index](../README.md) · [Security →](10-security.md)
