# Architecture reliability revision — 4 December 2026

Parent: [GH-218](https://github.com/alex-mextner/HyperCalendarBot/issues/218).
Execution slice: [GH-1052](https://github.com/alex-mextner/HyperCalendarBot/issues/1052).
Baseline: `ea49f9781a859f9d19e816261ae024750562aab6`, current main and the independently inspected production receipt/image on 4 December (Belgrade).
The September review used `d9e5220`; its findings are revalidated below rather than assumed current.

## Delivery plan

The unit of acceptance is the user operation and its observed effects. Work stays in the modular monolith. Preserve unrelated active/dirty worktrees and existing PRs; implementation remains in ChatGPT.

1. **Calendar integrity:** apply edits of linked bot-created Google copies without importing unrelated marked copies; handle the primary-calendar alias, etags and participant proposals. Rebuild owner reminders for Google time/recurrence edits even when there are no active participants; remove obsolete occurrences and preserve cancellation exceptions. Reuse [GH-224](https://github.com/alex-mextner/HyperCalendarBot/issues/224) and [GH-619](https://github.com/alex-mextner/HyperCalendarBot/issues/619).
2. **Session reliability:** decode each live Python authorization frame independently from process exit status. Prove wrong-password retries using the real Python protocol. Reserve authorization-run ownership before starting Python; preserve newer live login attempts when old starts, cancelled requests or handles finish. Reuse [GH-233](https://github.com/alex-mextner/HyperCalendarBot/issues/233); keep the separate wizard/logging changes in PR #660 and the saved w11/s233 worktree.
3. **Bounded retries:** stop cloning Google jobs from the worker failure event. Keep the original attempts budget, exponential delay and Retry-After support.
4. **Answers after questions:** carry bounded, correctly paired prior-turn question/write evidence to response validation; preserve actual callback history-row IDs and group context. Old receipts do not become current writes or authorize a replay. Reuse [GH-1023](https://github.com/alex-mextner/HyperCalendarBot/issues/1023). Existing picker/receipt PRs #997, #1016 and #1002 remain separately owned.
5. **Quota notices:** preserve the existing durable one-notice-per-incident circuit; use one timezone contract for reset scheduling, retain provider offsets, and show the actual earliest retry time in the first notice. An unzoned timestamp is a quoted hint, not an invented UTC deadline. Reuse [GH-816](https://github.com/alex-mextner/HyperCalendarBot/issues/816).
6. **Operational evidence:** Keep non-test commit checks on the test server. Full suites run only in established CI or an authorized RunPod workflow; the committed manual fallback refuses merge without running tests. Use `HYPERCAL_HOSTED_ONLY=1` for every agent ship, on workstations and servers, so a missing hosted workflow cannot start manual post-merge verification/build/deploy. Preserve the damaged Docker log before rollout, inspect retained current records, and verify logging from the replacement container. Reuse the log audit [GH-241](https://github.com/alex-mextner/HyperCalendarBot/issues/241).
7. **Acceptance:** independent review of the actual diff; full suite in established CI or an authorized RunPod workflow; typecheck/lint and exact-head CI and Stage QA; normal `HYPERCAL_HOSTED_ONLY=1 gh ship <PR> --task '#<issue>' --dry-run` then `HYPERCAL_HOSTED_ONLY=1 gh ship <PR> --task '#<issue>'`, with the PR number first and after checking the committed pre-merge refusal in the checkout from which ship is invoked; verify deployed SHA/image, readiness, log availability and applicable live behavior. Report each status separately.

## Revalidated architecture findings

| Boundary | Baseline evidence | Decision |
| --- | --- | --- |
| Sender identity | Administrative sending fallback removed by #745; service tier restored without sends by #754. Bot API still precedes the inviter session. | Preserve the separation. Mandatory personal-sender policy and ambiguous delivery require explicit operation semantics; see remaining work. |
| Stored session replacement | `expireIfCurrent(userId, encryptedSession)` checks current ciphertext plus active status; #237 merged. | The original stale-expiry race is fixed without requiring a new generation column. Live authorization-handle cleanup is a distinct race. |
| Interactive login | `sendAndRead()` passes a live response to the exit-code parser with zero. Python deliberately stays alive after `PASSWORD_INVALID`. | Separate frame parsing and process completion, with a cross-language regression. |
| Google incremental pages | #846 follows all page tokens and only commits the final sync token after success. | Preserve this behavior. #223's old description is stale; #844 retains live-acceptance work. |
| Marked Google updates | Incremental and initial pulls discard nondeleted bot-marked copies. | Route a copy only through its persisted owner/participant link and calendar; never trust a marker alone. |
| Personal and recurring reminders | Notifier exits on zero active participants before owner reminder rescheduling; recurrence changes do not rebuild the rolling occurrences. | Rebuild ordinary/occurrence reminders independently from participant notification; keep cancellation exceptions and avoid base-event duplicates. |
| Participant deletion | #518 snapshots calendar/event IDs before awaits and places them in deletion jobs. | Original missing-ID-after-delete defect is fixed. Preserve snapshot regressions. |
| Google create recovery | #879 adopts an existing marked copy after a lost insert response and stores link plus receipt together. | This covers lost acknowledgements; it is not a general multi-process exactly-once guarantee. |
| Queue retries | Five automatic attempts coexist with new jobs created after each 429. | One job, one finite attempt budget; apply Retry-After to the current BullMQ attempt while keeping persisted built-in exponential options compatible with rollback. Persist observed terminal push failures and external identifiers; permit one explicit bounded repair only while the target still matches the saved receipt. |
| Transaction boundary | Event creation plus reminder materialization is atomic; update/delete effects and in-memory domain events are not a durable outbox. | Remaining architectural work is tracked under #274. |
| AI operation deduplication | Per-chat serialization, transactional create guards and in-memory tool receipts exist. | They do not replace a durable operation/result record across restart. |
| Release identity | Current deploy archives the SHA image, checks artifact/image digests and records the activated revision. | The old latest-tag finding is obsolete. Keep exact-artifact verification; activation improvements belong to #1034. |
| Heavy work | User-facing image calls enqueue without waiting; this avoids request-path blocking. | Queueing and separate resource isolation are distinct. Measure worker/process pressure before changing deployment layout. |

## Log evidence and limits

The production image and receipt both identified the baseline above. The container was started on 1 December. A direct inspection of its JSON log file found one corrupt record with NUL bytes; other records, including recent December requests, remained readable. A forward `docker logs` read stopped at the corrupt record while returning success. A sufficiently short tail started after the damage and returned current data. This is a confirmed observability defect; the cause of the corrupt write is not established by that fact.

Retain the original bytes with owner-only permissions outside git, with size/hash and the damaged record offset. Do not rewrite a Docker-managed file while its daemon owns it. Normal verified container replacement starts a fresh log; validate the new read path afterward. Raw provider/calendar/chat logs never enter git, issues or PRs.

The historical `ask_user` callback parser that persisted `19:00` as `00`, together with repeated hard-quota alerts, was fixed by [PR #277](https://github.com/alex-mextner/HyperCalendarBot/pull/277); #330 added durable per-account incident circuits. A separate retained 21 November continuation proves #1023: a successful write and question occurred in the preceding turn, but validation of the answer lacked that evidence. A later successful continuation does not disprove the failing path.

## Remaining programme and integration boundaries

| Work | Impact and next acceptance | Existing owner |
| --- | --- | --- |
| Transactional outbox and durable operation result | Crash after the SQLite write but before queue insertion can lose synchronization/notification. Persist the obligation in the same transaction; restart at every boundary and prove replay has one result. | [GH-274](https://github.com/alex-mextner/HyperCalendarBot/issues/274); coordinate the operation registry with [PR #691](https://github.com/alex-mextner/HyperCalendarBot/pull/691). |
| Sender policy and unknown delivery | A required personal sender must not silently become another sender. A transport timeout after acceptance is unknown, not permission to send again. Add a typed delivery outcome and carry it into user confirmations. | [PR #997](https://github.com/alex-mextner/HyperCalendarBot/pull/997), [PR #994](https://github.com/alex-mextner/HyperCalendarBot/pull/994), GH-274. |
| Session operations across reconnect | Preserve saved stale-handle work; serialize account operations and avoid stale success/failure overwriting a newer login. Finalization still awaits process exit without its auth deadline, and later persistence is outside the live bridge reservation. | GH-233, PR #997 and preserved w11/s233 changes. |
| In-flight Google versions | A local edit while an older create/push is in flight must remain pending until that exact version reaches Google. A link or origin marker alone is not a versioned acknowledgement. | [GH-692](https://github.com/alex-mextner/HyperCalendarBot/issues/692); coordinate with GH-274. |
| Existing answer improvements | Receipt fallback after rejected prose, bounded validator evidence and picker provenance must merge without losing each other's semantics. | [PR #1002](https://github.com/alex-mextner/HyperCalendarBot/pull/1002), [PR #1016](https://github.com/alex-mextner/HyperCalendarBot/pull/1016), PR #997. |
| Release recovery | Bounded activation, exact evidence retention and rollback acceptance must remain independently verified. | [PR #1034](https://github.com/alex-mextner/HyperCalendarBot/pull/1034). |
| Resource isolation | Asynchronous rendering alone does not isolate CPU/RAM. Establish measured request latency and resource pressure, then separate the worker process if justified. | GH-218. |

Historical question evidence is accepted only from the immediately preceding completed `ask_user` turn, within the same actor/chat and before the current answer's arrival. It stays separate from the current execution ledger. If the full 4,000-character block is too large, only whole successful known read-only receipts may be omitted, with an explicit notice. Writes, failures, unknown calls and the final question remain complete and ordered; if that mandatory evidence still exceeds the cap, the historical block is withheld. Retained writes are never proof of the current calendar state.

A proven completed preceding write prevents tool-capable corrective retries after rejected or unavailable validation, including when the historical block was withheld. The normal tool loop for a new request is unchanged. This prevents replay for prose repair; it is not general cross-turn idempotency.

Rejected unauthorized button taps no longer append a conversational turn. A genuine intervening group message still breaks the evidence boundary: the question's Telegram message ID is not durably paired with its `ask_user` receipt. Recovering evidence across that interleaving requires the separate dialogue/operation work, while preserving the actor and arrival checks.

Terminal Google push receipts preserve observed failures and support explicit repair, including after Redis removes the failed job. They do not close the SQLite-to-Redis enqueue gap or a crash/stall before the terminal failure handler. Pending or failed local intent uses a conservative local-wins pull policy: the sync token still advances, and a conflicting Google edit is not retained for a later three-way merge. A complete revision baseline and durable operation journal remain separate work. The [operator recovery guide](../reference/google-push-recovery.md) records the exact recovery and compatibility contract.

Unzoned quota reset hints cannot establish an exact reset instant, so they still use bounded retry backoff pending provider-specific evidence.

The follow-up work above is not declared complete by this patch. Do not close the architecture epic or the durable-operations issue merely because the local regressions pass.

## Verification record

All behavioral fixes started with anonymized failing regressions and received independent review. The Python protocol tests execute the production script with only the network client replaced; Google and continuation tests exercise real services and SQLite.

The server runs below are retained historical evidence, not permission to repeat manual full suites. Prospective verification follows the owner's 13 November policy: full suites, coverage, adversarial and mutation tests run only in established CI or an authorized RunPod workflow. Static typecheck and lint may still use the test server.

The first integrated server run on Bun 1.4.3 completed 9,678 tests across 569 files: 9,657 passed, 16 skipped and five failed. This was a diagnostic run, not a release approval. Two installer fixtures hid the server's actual Git path; fixture-only repairs retain real Git and all provenance/refusal assertions. Three browser checks lacked the already provisioned Chromium libraries; using the staging browser's libraries/fonts in the child environment runs all six browser-pool scenarios with zero skips. A new auth fixture's stream generic needed an explicit ArrayBuffer type for TypeScript. Full lint already passed.

Independent review also found stale recurrence reminders in the newly enabled linked-copy path. Added regressions prove removal/change of RRULE, time moves, cancelled occurrences and subsequent rolling materialization. This defect is fixed in the reviewed final delta. A further real-service regression found that rebuilding an all-day series could lose today's future reminder. Rebuild boundaries and materialization now use the existing calendar-date helpers for date-only, floating UTC midnight and local-midnight timestamps. The focused tests cover western and eastern timezones, both DST transitions, cancelled and overdue reminders, and unchanged timed-event behavior; this does not introduce a storage migration.

The existing high/critical dependency gate independently reproduced the new cross-spawn advisory. A minimal override/lock update from 7.0.6 to 7.1.2 passes frozen install, actual-transitive-chain compatibility checks and `bun audit --audit-level=high`. Four existing moderate advisories are tracked in [GH-1053](https://github.com/alex-mextner/HyperCalendarBot/issues/1053) and remain outside that gate and patch; the severity threshold and advisory exclusions were not changed. See the [maintainer advisory](https://github.com/moxystudio/node-cross-spawn/security/advisories/GHSA-ghv9-86vm-4v8m) and [7.1.2 compatibility release](https://github.com/moxystudio/node-cross-spawn/releases/tag/v7.1.2).

Final static review also identified a participant-master status check against a projection that did not contain `sync_status`. A dedicated bounded repository query now supplies that state, with real SQLite regressions for pending and failed master updates. The shared event projection remains unchanged. Retry compatibility is verified against the installed BullMQ `Job.moveToFailed` and script encoder: four delayed attempts, terminal failure on the fifth, and reconstruction from unchanged serialized exponential options. Redis command execution is substituted in that contract test; it is not a live Redis end-to-end claim.

The second complete server run passed lint and typecheck and finished with 9,670 passed, 16 skipped and one failed test. The failure was an artificial callback message-ID collision across fixtures; a unique existing ID allocator fixes it without resetting the real duplicate-answer guard. All 16 disclosed skips are Docker/Compose password-transport cases on the test host without Docker. The hosted checks must retain their normal coverage.

Knip reports the same 32 findings as the clean baseline, already tracked in [GH-564](https://github.com/alex-mextner/HyperCalendarBot/issues/564#issuecomment-7065174447). This is a disclosed existing cleanup result, not a claim of a clean Knip run.

A read-only live release probe independently found Cloudflare error 1010 for Python's default user agent. A descriptive `HyperCalendarBot-release-probe/1.0` identity restores the existing public check without changing the URL, weakening response acceptance or changing Cloudflare settings. The actual public health/readiness, receipt SHA and running image matched on the baseline. The wrapper regression proves forbidden public routes still fail closed.

Hosted acceptance exposed a separate runner-image drift: the first PR CI attempt stopped during a slow Ubuntu-mirror download before any tests ran; the second reached Playwright, where the locked 1.59.1 version rejected Ubuntu 26.04 supplied by `ubuntu-latest`. Both PR and production test jobs now pin Ubuntu 24.04 and use the same bounded media/browser provisioning, including a real ffmpeg check and the complete test/lint/typecheck sequence. These failed attempts remain part of the evidence; a new commit must pass its own checks. The [failed run](https://github.com/alex-mextner/HyperCalendarBot/actions/runs/47242804394) records both causes.

Release acceptance requires the [execution issue](https://github.com/alex-mextner/HyperCalendarBot/issues/1052) and its linked PR to record the final source revision, complete test result from established CI or an authorized RunPod workflow, exact-head hosted CI/Stage QA and matching deployed SHA/image/receipt. Earlier runs and focused regressions establish behavior for their own source snapshots; the final release records establish deployment acceptance.


## Deferred provider semantics — 4 December 2026

The administrator-notice slice does not complete the provider classification and recovery programme. The following existing tasks retain the remaining work; their links do not mark acceptance complete:

- [GH-1063](https://github.com/alex-mextner/HyperCalendarBot/issues/1063) tracks precise structured quota/auth classification, attributable credential identity on legacy aggregate failures, provider reset/header normalization and the remaining per-provider/model circuit fence. A late answer from attempt A must not clear a newer restriction from attempt B. The new chain-readiness fence is a separate boundary and does not establish that circuit guarantee.
- [GH-816](https://github.com/alex-mextner/HyperCalendarBot/issues/816) retains authoritative reset timing and explicitly bounded uncertainty when a provider supplies no timezone or exact reset contract. Preserve provider-stated zones and distinguish the next allowed probe from actual quota restoration; do not infer billing-plan identity solely from an endpoint or turn an unzoned hint into an exact UTC deadline.

The current chain-order correction additionally retains observed failure ordering within the running process when SQLite cannot allocate or settle a round. It does not make a failed write durable, coordinate independent processes during a storage outage, or implement editing an administrator notice already sent with a historical unknown outcome. Those limits remain separate from the successful provider response returned to the caller and from Telegram acknowledgement uncertainty.
