# Regression acceptance: occurrence moves, cancellation and username invitations

Task: [GH-1005](https://github.com/alex-mextner/HyperCalendarBot/issues/1005), with the recurrence repair tracked in [GH-1035](https://github.com/alex-mextner/HyperCalendarBot/issues/1035). Candidate: [PR #997](https://github.com/alex-mextner/HyperCalendarBot/pull/997).

## Review follow-ups and readiness — November 24

The November 23 incident baseline was `0850fd11`. Production now runs the infrastructure prerequisite at `ea49f978`; the application changes in this plan are not deployed. An earlier integrated application snapshot passed the pinned full suite and Knip, but independent review found further runtime defects. Those results do not certify this combined candidate.

The combined implementation includes these ordered follow-ups:

1. Resolve proven legacy local occurrence identities before repairing their reminders. Migration `073` must precede reminder repair `074`. Reuse one existing child; preserve current-valid daily identities and authoritative Google originals. Conflicting children, uncertain native provenance and ambiguous slots remain unchanged and require explicit repair.
2. Repair only obsolete, provably owned unsent reminders. Preserve sent history, already queued work and reminders belonging to another occurrence or event. A missing or nonrecurring Google parent must not block unrelated pull results; transient transport or database failures must still retain the previous sync token.
3. Close cancellation at the queued-run entry and route the effective replacement text before slash/group dispatch. Cancellation may finalize an acknowledgement that already exists with Cancelled status and durable facts; it must not create a fallback message or resume the old continuation. Inactive button taps remain audit evidence without resuming the old dialogue.
4. Keep personal bridge commands available when optional file-log initialization fails with an expected I/O error. Use sanitized stderr without repairing or adopting an unsafe log path; preserve authentication, JSON output and owned-resource cleanup.
5. Distinguish a target occupied by another occurrence of the same series from an unrelated event. Do not silently merge, suppress or delete either occurrence to resolve the conflict.

The logging, cancellation and recurrence follow-ups are now integrated. Each runtime follow-up passed its scoped pinned validation; those separate results do not certify the combined tree. The combined tree still requires fresh full tests, coverage, typecheck, lint, Knip, independent native reviews and exact-head CI/Stage QA. Operator stage checks, production release and live acceptance remain pending.

## Fixtures and evidence

Use synthetic people and events. The deterministic recurrence fixture is a Monday/Wednesday lesson at 11:30 in Europe/Belgrade, with the clock before the November 23, 2026 lesson. Its Wednesday occurrence starts at `2026-11-25T10:30:00.000Z`; moving it to Thursday changes its displayed start to `2026-11-26T10:30:00.000Z` while keeping the original Wednesday instant as its identity.

For the planned stage run, start the synthetic Mon/Wed series on Wednesday, November 25, 2026; verify the move to Thursday 26, repeat it, move the same child to Friday 27 and cancel that occurrence, preserving November 30 and December 2. Use a unique series name and a fresh stage database for each installed Opus/GLM profile. Record the actual provider/model from each run; code-review model usage is separate evidence. Stage has a fresh isolated encryption key, but no personal Telegram session or production Google/MTProto credentials.

A passing local handler test, a complete CI run, actual stage interaction and authenticated Telegram delivery establish different facts. Record the candidate commit and the evidence used for each applicable row below. Do not infer a live transport result from a simulated transport or an active session database row.

## One occurrence of a recurring event

Primary regression suites: `test/regressions/single-occurrence-edit.test.ts`, `test/regressions/google-occurrence-upgrade.test.ts` and `test/regressions/legacy-occurrence-identity.test.ts`. The new legacy cases are real service/repository reproductions; a RED result is not acceptance.

| Scenario | Expected observable result |
|---|---|
| Ask to move only this Wednesday to Thursday at 11:30. | The tool addresses the series together with `occurrence_start_at`. One exception keeps Wednesday's original instant and displays Thursday's start. The series anchor and recurrence rule remain unchanged. An explicit request for one occurrence does not require another scope question. |
| Read Wednesday, Thursday and the following Monday/Wednesday separately. | Wednesday no longer contains the moved lesson; Thursday contains it once. The following week's two lessons retain their original times. Day, week and group views agree. |
| Repeat the same move, then move the same occurrence again to Friday. | Repetition creates no second exception or duplicate reminder. The second move updates the same occurrence; its original identity remains Wednesday, even when the request refers to its current Thursday date. |
| A separate event already occupies the proposed target. | The conflict is surfaced. No near-match or unrelated standalone event is silently removed. |
| Cancel one occurrence through its native confirmation. | Only the selected original occurrence is suppressed. The master and subsequent occurrences survive. A moved child identifier cannot accidentally delete the series. |
| Read or edit an occurrence across a UTC day boundary or daylight-saving transition. | The occurrence's exact expanded original instant is retained. Local dates do not become the preceding or following UTC date by accident. |
| Sync a move in either direction with a recording Google API. | A linked recurrence instance is updated or linked as an exception. No standalone duplicate is inserted. A repeated pull or full reconciliation preserves that identity, including an inherited bot marker. |
| Materialize reminders after a move or cancellation. | The old occurrence reminder is removed; the new reminder belongs to the exception. Repeated edits do not produce additional jobs. |
| A Google push finishes after a newer local move or cancellation. | Its older acknowledgement cannot mark the newer value as synced. The newer operation remains pending and the next push applies it. |
| Change an exception between a timed event and an all-day event. | Native Google occurrence lookup uses the parent's original date type and instant, while the patch uses the exception's new type. |
| Cancel the series' first occurrence, then update the series. | Updating the master does not recreate reminders for the cancelled first occurrence. |

Stage exercises the first three rows and the native cancellation confirmation through actual bot messages, with read-only database inspection for the original occurrence identity. Google synchronization and precisely timed reminder races use synthetic recording transports in the automated suite.

## Cancel and start a new task

Primary regression suites: `test/services/ai/agent-user-cancel.test.ts`, `test/bot/handlers/ai-button-answers.test.ts`, `test/bot/middleware/scene-command-escape.test.ts`, `test/bot/middleware/chat-logging.test.ts`, `test/bot/handlers/picker-invitation.test.ts` and `test/services/image/image-delivery-durable.test.ts`.

| Scenario | Expected observable result |
|---|---|
| Ask an incomplete synthetic scheduling question, then tap the appended Cancel button. | The existing question is completed and its keyboard removed. The tap starts no model request, validator retry or calendar tool. |
| Repeat the tap, or replay a stale question callback after a restart. | The old question remains completed. No second continuation or write starts. |
| Start a newer task, then tap an older question's Cancel button. | The newer task is not aborted or replaced. Cancellation is bound to its original dialogue. |
| Cancel, then send `/cal Какая у меня таймзона?`. | The replacement task runs once and does not wait behind a cancelled continuation. Prior question state does not enter its instructions as an unfinished task. |
| Cancel during model streaming, validation or a queued optional delivery. | Later tools and optional output stop at the cancellation boundary. Deferred work does not resume after a restart. |
| Cancel while a write is already in progress. | Any completed write keeps its truthful receipt. Unstarted writes stop; an ambiguous completion is not silently replayed or reported as rolled back. |
| Cancel a pending recipient picker or approval, then submit an old contact share. | The cancelled invitation flow does not resume. A fresh, independently requested invitation remains possible. |
| A deletion confirmation has claimed its token but is awaiting Telegram acknowledgement when Cancel arrives. | No later approval grant, deletion or model continuation is created for that cancelled dialogue. |
| A group request opens its contact picker in the requester's private chat, then the group dialogue is cancelled. | A later contact share stays bound to the original group cancellation boundary, including after a restart. Unrelated dialogues retain their own authorization. |
| A non-requester taps a group button, or editing/acknowledging the question fails. | Ownership checks remain in force. The failure does not dispatch the Cancel label as a new AI request. |

For stage, save the question screenshot, the real inline-button click result, the completed question and the replacement task reply. Check stage logs between the tap and the next message for the deterministic cancellation record and the absence of a new model/validator/tool run.

The installed QA CLI accepts only one line per sent message. The stage fixture verifies the actual Cancel button followed by a fresh calendar request. The exact multiline text that cancels an old task and supplies a replacement is covered by the handler-level regression fixtures. A one-line replacement message does not exercise that text-control syntax.

## Explicit username invitation with the service tier disabled

Primary suites: `test/regressions/direct-username-invitation.test.ts`, `test/regressions/connected-user-username.test.ts`, `test/regressions/personal-username-python.test.ts` and the Python recipient-identity/transport suites.

| Scenario | Expected observable result |
|---|---|
| The inviter has an active own session; an explicit username unknown to the bot goes directly to `send_invitation`, without `find_user`. | The inviter's session resolves the current recipient. An unrelated newer session is never selected. The verified contact is saved for the inviter and the direct invitation needs no picker or reconnect. |
| Repeat the same invitation after delivery. | One invitation, one acknowledged transport send and one successful audit entry remain. Temporary session files are removed. |
| A username is invented by the model or appears only in untrusted context. | The explicit-recipient boundary prevents an arbitrary lookup through the user's account. |
| A cached username points elsewhere, or the recipient becomes deleted/reassigned. | Current identity evidence and the numeric recipient guard govern the send. Stale metadata cannot redirect delivery. |
| Telegram returns no matching username, a temporary failure or confirmed unusable authentication. | These are distinct outcomes. A temporary failure preserves the credential and does not claim the person is absent. Only missing or confirmed unusable authentication offers reconnection. |
| Cancellation races with lookup, or delivery succeeds before bookkeeping/cleanup fails. | A cancelled lookup cannot lead to a later contact or invitation write. A confirmed send stays delivered and is not repeated by a fallback. |

The direct-invitation fixture executes the actual handler, resolver, session bridge, repositories, sender and audit path, with only the external Python process boundary simulated. The Python suites exercise the protocol implementation against recording clients.

Stage may verify missing-connection behavior through the configured bot UI. It has no provisioned personal MTProto session, so it cannot establish personal-account delivery. A live authenticated lookup must use the existing intended owner's supported deployed session path, return only a sanitized result classification, and send no invitation or message. An active database row alone is not authentication proof.

## Release evidence

Run the complete suite and coverage on the pinned Bun 1.4.2 CI/RunPod environment, followed by the required independent role reviews of the exact candidate. The ordinary exact-head Stage QA status remains mandatory.

Supplemental operator stage checks use the unchanged installed wrapper, browser lock and stage identity guards, and end with teardown on completion, timeout or failure. Their screenshots and interaction receipts supplement the official stage result; they do not replace it.
