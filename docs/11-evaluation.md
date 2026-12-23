# Evaluation

[← Security](10-security.md) · [Index](../README.md) · [Roadmap →](12-roadmap.md)

---

`quotient evaluate --run --orchestrators IDS --worker ID --max-tokens N` runs live model calls on isolated workspaces. By default it runs the original 12 small cases in all three modes. In `standalone` the orchestrator works directly. In `delegated` it delegates the entire task once to the specified worker. In `orchestrated` it uses its normal routing.

Opt in to more work with comma-separated `--sizes small,medium,large`, select specific case IDs with `--cases IDS`, and limit runs with `--modes standalone,delegated,orchestrated`. When given together, case IDs and sizes are intersected. The authenticated `POST /evaluate` accepts the same selections as optional `cases`, `sizes` and `modes` arrays. Unknown and duplicate values are rejected. `--max-tokens` counts cache reads at a tenth, like turn budgets. `--timeout-ms` covers the whole evaluation, up to four hours. Each large run may take at least 45 minutes, and a run that times out does not stop the rest.

The 12 small cases each use a single implementation file and a visible test. The six medium cases use short, multi-file Node fixtures and hidden checks.

| ID | Task |
|---|---|
| `shipment-zones` | Add pickup shipping across the quote flow |
| `attendance-regressions` | Fix an attendance test suite with several root causes |
| `shared-catalog-formatter` | Extract shared traversal while preserving text and CSV output |
| `dispatch-codebase-answers` | Trace an unfamiliar dispatcher and write checkable JSON answers |
| `release-build-pipeline` | Fix a build and smoke-test loop that generates a catalog |
| `late-renewal-reminders` | Trace incorrect reminder timing back to the planner |

The three large cases run on separate copies of Workshop Desk, a dependency-free conference reservation and reporting application. Each workspace contains a task brief, local verification commands, and at least 25 implementation modules and 1,200 lines of implementation code. The evaluator grades the completed workspace with server-side checks.

| ID | Task |
|---|---|
| `desk-invoice-payments` | Add invoice pricing, ledger entries, receipts and filters across the booking API and CLI |
| `desk-boundary-regressions` | Fix six independent booking, check-in and reporting edge cases in a failing end-to-end workflow |
| `desk-session-id-migration` | Migrate structured records and stored data to `sessionId` while preserving CLI flags, CSV columns and booking behavior |

`quotient evaluation-results` and authenticated `GET /evaluation-results` read completed samples from `usage.db`, including samples saved before a run was cancelled or reached its budget. Results are grouped by size, mode, orchestrator, configured worker and routing fingerprint. Each group shows distinct run count, sample counts, pass rate among graded samples and mean duration across all samples. Mean measured tokens appear after three passing samples with fully measured usage. Token averages describe recorded tasks. A live evaluation is needed to compare model quality and subscription quota use.

---

[← Security](10-security.md) · [Index](../README.md) · [Roadmap →](12-roadmap.md)
