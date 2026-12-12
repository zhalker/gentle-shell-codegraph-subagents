# Startup sync contention
Objective: coordinate startup sync with independent CodeGraph writers; branch: fix/startup-sync-contention.
Delivery: ask-on-risk; forecast ~400 authored changed lines; test runner: npm test.

## Specs
- S1: “Esperar y verificar (recomendado)” “No lanzar otro sync mientras esté ocupado; verificar o reintentar después, y mostrar pendiente hasta confirmar el resultado.”
- S2: “Hazlo, pero los mensajes no cambian.”
- S3: “Esto ademas es retrocompatible con sistemas smb donde el watcher no funciona o esta siempre desactivado”
- S4: “si crees que aportan algo de valor, puedes corregirlos” (review advisories R3-busy-wait-consumes-timeout, R3-collision-text-coupling, R3-detailed-runner-untested).

## Tasks
- [x] T1 (S1-S3) Implement and test bounded startup sync coordination and unchanged messages; route: parent inline; risk: item 4 (concurrent writers); RED: missing startup-sync module; GREEN: 120/120 focused, 539/539 suite; commit: 7629159.
- [x] T2 (S1-S3) Independent verification, native assessment and review where due; route: verifier + parent; risk: item 4 (concurrency); review: approved and acknowledged for 7629159.
- [x] T3 (S4, S1-S2) Automated tests for the real detailed sync runner through a fake `codegraph` on PATH (collision then success, unrelated failure, timeout without retry, onSpawn) and a real-CLI test that fails if the installed CodeGraph stops printing the classified collision diagnostic; route: worker (context backstop), verified by parent; risk: none (tests only); commit: the `test: cover startup sync runner` commit.

## Log
- L1: “Hazlo, pero los mensajes no cambian.”
- Evidence: CodeGraph 1.6.4 daemon contention reproduced in isolated project. Quiet sync suppresses lock diagnostic. Existing coordinator and init lock are shared with compaction; avoid unintended changes and false success. Real incident historical cause not established.
- Evidence: RED `node --test test/startup-sync.test.ts` exited 1, missing module. GREEN focused 120/120 and suite 539/539 (86.7 s). Existing UI strings unchanged. ASSESS escalated item 4; native risk unassessable because intended untracked files require declaration; independent verifier required.
- Evidence: isolated real daemon with 800 modified files; startup runner spawned twice, returned true after 9.875 s, status --json reported 0 added/modified/removed and complete index; daemon stopped and temp removed. This is a timed controlled collision, not proof about past incident or SMB.
- Evidence: independent verifier mxjp0af6-7-rhg5 found S1-S3 met, 120/120 focused and 539/539 suite; real CLI collision, retry and PID adoption probes passed. No SMB mount available; compatibility established structurally, not by an SMB runtime test. CodeGraph diagnostic text is version-dependent.
- Evidence: native high-risk review of 4b0e27fd86960f2b37645b584de49931978de5bf..7629159 approved and acknowledged; lineage review-b52f0f84ec99d255, authority burned. Advisory findings: busy-wait consumes timeout; collision text coupling; detailed runner lacks dedicated automated tests. No blocking findings.
- L2: “si crees que aportan algo de valor, puedes corregirlos”
- Decision: R3-detailed-runner-untested and R3-collision-text-coupling get tests (T3). R3-busy-wait-consumes-timeout is kept as designed: a separate wait budget could exceed the 180 s sync lease age and let another package session take over the lease mid-run; an always-busy writer already ends in the pre-change failure outcome, only later, and the always-busy bound is tested.
- Evidence: worker mxk8zisu-8-9ooh wrote the T3 tests but returned without its report or verification results (partial). Parent verified: `node --test test/startup-sync.test.ts` 10/10, `npm test` 543/543, 0 skipped (real-CLI drift test ran against CodeGraph 1.6.4). Mutation check in a temp copy: replacing the collision constant in src/startup-sync.ts makes the T3 collision-retry test fail (1 fail). No source or UI message changed.
- Delivery: branch `fix/startup-sync-contention` pushed and PR #26 opened against `main` (zhalker/gentle-shell-codegraph-subagents), 339 authored changed lines, under the ~400 budget. `validate_pr.py --branch` and `--commits 4b0e27f` pass (C12).
- Native review of the whole branch range (lineage review-4c81b9a8507c16d7, tier high) could not complete: `review-resilience` hit the Claude provider five-hour quota (resets 16:00 Europe/Madrid). No reviewer produced a result and no authority was burned. Tony explicitly chose to publish without that review ("Publicar sin la revisión nativa") and will merge himself.
