# CLI failure diagnostics
Objective: surface a short, sanitized CodeGraph CLI error when automatic indexing fails; branch: feat/cli-failure-diagnostics.
Delivery: ask-on-risk; forecast ~300 authored changed lines; test runner: npm test.

## Specs
- S1: “When automatic indexing fails, show the operation and a short, sanitized CLI error, for example `codegraph index failed: database is locked`.”
- S2: “Keep the generic warning if the CLI supplied no useful diagnostic and distinguish a timeout or spawn failure when known.”
- S3: “A test can use a stub CLI that emits a lock error on stderr and exits nonzero; no SMB share is needed to verify the notification.”
- S4: “Keep the rebuild policy unchanged.”
- S5: “Clarify the README sentence that says an index without a version record is only synced: the CLI's `index.reindexRecommended` can still independently trigger a rebuild when that check is enabled.”
- S6 (scope): the detailed failure is reported for the operations that build the index (`init`, `reindex`); the sync path keeps its existing messages and its coordinate-and-retry behaviour.

## Tasks
- [x] T1 (S1-S4, S6) Detailed CLI run outcome, failure sanitizing and the failure message; route: worker + parent correction; risk: none (no data, security or shared-contract change outside the package); commit: the `feat: show the codegraph CLI error when indexing fails` commit.
- [x] T2 (S5) README clarification about an unmarked index and `index.reindexRecommended`; route: parent; risk: none; commit: same commit.

## Log
- L1: “bueno, ramas fusionaas con main se eliminan, despues de eso si rama nueva e implementa” (issue https://github.com/zhalker/gentle-shell-codegraph-subagents/issues/25).
- Evidence: PR #26 merged as 3e1b05c and closed nothing for #25: messages stayed generic by design, and README was not clarified. Issue #25 remains open.
- Evidence: RED for the new module, then GREEN 10/10; focused trio 92/92; `npm test` 553/553 after the fix below.
- Evidence (regression found and fixed): the worker's first version piped `stderr` and settled a run only on the child's `close`. On Windows a killed shell can leave the reader end open, so a timed-out run never settled unless the 10 s grace timer fired; with `mock.timers` enabled the grace timer never fires and `T2: a long configured timeout...` hung at its 60 s limit, which in turn made `S12 real: init builds .codegraph` fail at 120 s. Baseline check on 3e1b05c in a scratch copy: 543/543, so the failures were the change's own. Fix: a timed-out run settles on the child's `exit` as well as on `close`, while ordinary runs still settle on `close` so the full stderr tail is kept. `S18` (the killed process must not outlive the result) still passes. Suite after the fix: 553/553, twice.
- Evidence: parent replaced the worker's tautological e2e assertion (a string compared against its own literal) with a tested pure `failureWarning(operation, cwd, outcome)`, which now composes the warning; the extension only maps the action to `index`/`init`/`sync` and calls it.
