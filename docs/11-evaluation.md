# Evaluation

[← Security](10-security.md) · [Index](../README.md) · [Roadmap →](12-roadmap.md)

---

- **Eval set:** 10–20 typical prompts.
- Run each with **the orchestrator model alone** vs. **orchestrated** (incl. full delegation to cheaper models).
- Run the same set with **different orchestrator models** to compare routing quality.
- Compare **quota used per subscription** (including orchestrator overhead) and **result quality**. The headline metric: how much work I get done before any subscription hits its limit.
- Task types where delegation wins at equal quality become default delegations in `models.md`; per-model results show on the [model cheat sheet](14-model-cheat-sheet.md).
- Track escalation rates per model to tune the "3 failures" threshold.

---

[← Security](10-security.md) · [Index](../README.md) · [Roadmap →](12-roadmap.md)
