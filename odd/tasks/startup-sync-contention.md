# Startup sync contention
Objective: coordinate startup sync with independent CodeGraph writers; branch: fix/startup-sync-contention.
Delivery: ask-on-risk; forecast ~400 authored changed lines; test runner: npm test.

## Specs
- S1: “Esperar y verificar (recomendado)” “No lanzar otro sync mientras esté ocupado; verificar o reintentar después, y mostrar pendiente hasta confirmar el resultado.”
- S2: “Hazlo, pero los mensajes no cambian.”
- S3: “Esto ademas es retrocompatible con sistemas smb donde el watcher no funciona o esta siempre desactivado”

## Tasks
- [x] T1 (S1-S3) Implement and test bounded startup sync coordination and unchanged messages; route: parent inline; risk: item 4 (concurrent writers); RED: missing startup-sync module; GREEN: 120/120 focused, 539/539 suite; commit: this work-unit commit.
- [ ] T2 (S1-S3) Independent verification, native assessment and review where due; route: verifier + parent; risk: item 4 (concurrency); commit: pending.

## Log
- L1: “Hazlo, pero los mensajes no cambian.”
- Evidence: CodeGraph 1.6.4 daemon contention reproduced in isolated project. Quiet sync suppresses lock diagnostic. Existing coordinator and init lock are shared with compaction; avoid unintended changes and false success. Real incident historical cause not established.
- Evidence: RED `node --test test/startup-sync.test.ts` exited 1, missing module. GREEN focused 120/120 and suite 539/539 (86.7 s). Existing UI strings unchanged. ASSESS escalated item 4; native risk unassessable because intended untracked files require declaration; independent verifier required.
- Evidence: isolated real daemon with 800 modified files; startup runner spawned twice, returned true after 9.875 s, status --json reported 0 added/modified/removed and complete index; daemon stopped and temp removed. This is a timed controlled collision, not proof about past incident or SMB.
- Evidence: independent verifier mxjp0af6-7-rhg5 found S1-S3 met, 120/120 focused and 539/539 suite; real CLI collision, retry and PID adoption probes passed. No SMB mount available; compatibility established structurally, not by an SMB runtime test. CodeGraph diagnostic text is version-dependent.
