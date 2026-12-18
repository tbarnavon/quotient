# Knowledge layer

[← Usage & quota](08-usage-and-quota.md) · [Index](../README.md) · [Security →](10-security.md)

---

```
knowledge/
├── models.md            capabilities, context size, relative cost weight, quota window, strengths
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

- **`models.md` is built from real CLI tests**, not marketing pages — CLIs expose less than the web apps (image gen, deep research, etc. may be missing).
- Cost weights are **updated from `usage.db`**.
- **Weekly updater** re-reads official prompting docs and **proposes a diff; I approve** before it applies.

---

[← Usage & quota](08-usage-and-quota.md) · [Index](../README.md) · [Security →](10-security.md)
