# Cancellation ends the active dialogue

## Evidence

Production revision 0850fd11 on 2026-11-23: a waiting request ended at 11:35 UTC. A Cancel tap started a fresh continuation at 12:45 UTC. Its first answer accepted cancellation, but validation retried the answer, called get_events and delivered an unrelated calendar listing. No calendar write occurred in that continuation. Raw logs remain outside the repository.

The existing invitation branch (#997) supplies request-abort fences and preservation of confirmed writes. This change builds on those fences.

## Work

- [x] Reproduce the Cancel button's unintended model continuation.
- [x] Route explicit cancellation before AI and validation; bind old buttons to their own question.
- [x] Abort owned active/queued work and silence late output and retry work.
- [x] Clear suspended dialogue state; process an explicit replacement task once.
- [x] Verify bounded regression files locally (coverage disabled only in task-local test config).
- [ ] Run full tests, coverage, typecheck, lint, knip and review through established CI/RunPod.
- [ ] Obtain independent correctness, consistency and security review; integrate and stage-test the exact final revision.

## Acceptance

Cancel, /cancel and standalone cancellation text stop the current dialogue without a model round. An old question cannot resume writes or cancel a newer task. Ordinary calendar requests containing the verb cancel retain their meaning. Confirmed writes stay recorded. Stage testing uses synthetic data and the stage bot only.


## Verification boundary

New regressions cover the exact Cancel callback, a dedicated language-independent marker, stale question/row ownership, abort-ignoring provider and validator, preservation of a committed event, replacement task context, durable retry/picker revocation, already-delivered invitation receipts, and queued image recovery. Pipeline fixtures explicitly include cancellation history. Local checks use one test file per invocation; the full candidate has not yet passed CI or independent code review.

Integration must wire the recurrence change's `cancelDeleteConfirmations(actorId, chatId)` into `CalendarBotAgent.cancelConversation` and retain its focused regression. The two patches modify separate callback hunks: cancellation owns ask_user handlers; recurrence owns the dlc exact occurrence identity.

The user-facing acknowledgement stops future work. It does not promise to undo committed events or messages. In-flight Telegram operations can finish remotely; confirmed records are preserved, and no subsequent send/retry is started.
