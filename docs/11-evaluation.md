# Evaluation

[← Security](10-security.md) · [Index](../README.md) · [Roadmap →](12-roadmap.md)

---

`quotient evaluate --run --orchestrators IDS --worker ID --max-tokens N` runs live model calls on isolated workspaces. By default it runs the original 12 small cases in all three modes. In `standalone` the orchestrator works directly. In `delegated` it delegates the entire task once to the specified worker. In `orchestrated` it uses its normal routing.

Opt in to more work with comma-separated `--sizes small,medium,large`, select specific case IDs with `--cases IDS`, and limit runs with `--modes standalone,delegated,orchestrated`. When given together, case IDs and sizes are intersected. The authenticated `POST /evaluate` accepts the same selections as optional `cases`, `sizes` and `modes` arrays. Unknown and duplicate values are rejected. `--max-tokens` counts cache reads at a tenth, like turn budgets. `--timeout-ms` covers the whole evaluation, up to four hours. Each large run may take at least 45 minutes, and a run that times out does not stop the rest.

The 12 small cases each use a single implementation file and a visible test. The seven medium cases use short, multi-file Node fixtures and hidden checks.

| ID | Task |
|---|---|
| `shipment-zones` | Add pickup shipping across the quote flow |
| `attendance-regressions` | Fix an attendance test suite with several root causes |
| `shared-catalog-formatter` | Extract shared traversal while preserving text and CSV output |
| `dispatch-codebase-answers` | Trace an unfamiliar dispatcher and write checkable JSON answers |
| `release-build-pipeline` | Fix a build and smoke-test loop that generates a catalog |
| `late-renewal-reminders` | Trace incorrect reminder timing back to the planner |
| `parking-fee-follow-up` | Fix a parking fee, then change it over further messages in the same chat |

The three large cases run on separate copies of Workshop Desk, a dependency-free conference reservation and reporting application. Each workspace contains a task brief, local verification commands, and at least 25 implementation modules and 1,200 lines of implementation code. The evaluator grades the completed workspace with server-side checks.

| ID | Task |
|---|---|
| `desk-invoice-payments` | Add invoice pricing, ledger entries, receipts and filters across the booking API and CLI |
| `desk-boundary-regressions` | Fix six independent booking, check-in and reporting edge cases in a failing end-to-end workflow |
| `desk-session-id-migration` | Migrate structured records and stored data to `sessionId` while preserving CLI flags, CSV columns and booking behavior |

`quotient evaluation-results` and authenticated `GET /evaluation-results` read completed samples from `usage.db`, including samples saved before a run was cancelled or reached its budget. Results are grouped by size, mode, orchestrator, configured worker and routing fingerprint. Each group shows distinct run count, sample counts, pass rate among graded samples and mean duration across all samples. Mean measured tokens appear after three passing samples with fully measured usage. Token averages describe recorded tasks. A live evaluation is needed to compare model quality and subscription quota use.

The cheat sheet shows the pass rate among graded samples, mean elapsed time and mean working-model tokens, with a breakdown when multiple case sizes are present. Full-delegation runs count for the worker. Standalone runs and normal-routing runs that completed the task directly count for the orchestrator. Normal-routing runs with workers have a joint grade. The token average requires three passing, fully measured samples.

For routing calibration, Quotient records each role's own budget tokens, including cache reads at a tenth. A model's cost per solved case is the sum of its measured attempt costs, including failed attempts, divided by its successful attempts for that case. The calibration requires at least two models with at least three shared cases solved with fully measured usage. On those shared cases, Quotient multiplies each configured relative cost by the model's mean cost per solved case divided by the compared models' mean. When there is more than one eligible comparison, routing uses the one with the most shared cases, then the most models. Older rows lack role-specific budget measurements and stay unmeasured for calibration.

## Comparing a token feature

`--compare-feature NAME` runs every selected case with one [token feature](20-token-optimisation/README.md#features-with-a-switch) on and off, in alternating order. `--repeats N` (1 to 10) runs each case several times. `POST /evaluate` accepts the same as `compare_feature` and `repeats`.

```
quotient evaluate --run --orchestrators ID --worker ID --modes standalone \
  --compare-feature repeat_reads --cases parking-fee-follow-up --repeats 3 --max-tokens 2000000
```

The report gives cost per finished task, model calls, tool calls, each kind of token and duration for both sides. Cost is in fresh-input token equivalents at list-price ratios. Only pairs with both runs complete and fully measured count, and fewer than three pairs are reported as too few. Results go to the table `comparison_samples`, apart from the samples routing uses.

- `parking-fee-follow-up` sends several messages in one chat. `repeat_reads`, `task_compaction` and `instructions_once` need that. It is probably too small to trigger `task_compaction`.
- `task_tools` has no effect here, because evaluation turns never offer those tools.
- No comparison has been run yet.

## Costs in routing

Explicit costs in the configured model list take precedence. Quotient snapshots evaluation factors when a chat first uses the routing catalog, and the evaluation fingerprint continues to use the configured catalog. Ordinary chat averages remain task evidence. Both configured and measured costs are provisional. No pilot has been run, so no model has an evaluated cost yet. Without one, finished tasks may refine the estimate ([05-routing.md](05-routing.md#measured-costs-from-finished-tasks)).

---

[← Security](10-security.md) · [Index](../README.md) · [Roadmap →](12-roadmap.md)
