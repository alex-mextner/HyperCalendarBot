# Single occurrence changes (#1035)

## Evidence and contract

Production revision `0850fd11` exposed whole-event mutation to the agent but no single-occurrence identity. The reported move conversation made no calendar write. A previously created one-off and a manually moved Google instance were distinct records; synchronization imported the instance without its parent and original start. Private calendar evidence and repair receipts stay outside this repository.

A recurrence is addressed by the series ID and its original start instant. Its displayed start may change repeatedly. Authoritative Google originals remain immutable; a legacy local encoding may be normalized only when one current slot and one existing child are proved unambiguously. An occurrence edit never rewrites or deletes the master, and a retry reuses one exception. A whole-series update requires explicit `recurrence_scope: "series"`. A single cancellation has its own bot-rendered exact-date confirmation; that approval cannot authorize deleting the series.

## Ordered implementation and release plan

1. [x] Add real SQLite regression cases for one move, retry, cancellation, exact identity, authorization, conflict refusal, and unchanged surrounding occurrences.
2. [x] Push to the existing native Google instance, with its fetched ETag, and import manual moves/tombstones as linked exceptions. Never insert an occurrence as a standalone Google event.
3. [x] Expose `series_id` and `occurrence_start_at` in read output and update/delete schemas. Carry the full cancellation target on the server; the Telegram callback remains a short token.
4. [x] Include moved exceptions in queries of their new day, repair already detached imports during full reconciliation, and replace only the affected occurrence's reminders. Preserve duration, verified place, and explicit event privacy.
5. [ ] Resolve the proven pre-DST and previous-local-day legacy encodings through one identity policy, preserving the existing child ID. Apply identity migration `073` before reminder repair `074`; leave native, already-valid or ambiguous identities untouched.
6. [ ] Treat a missing or nonrecurring Google parent as an unmatched occurrence without swallowing transport/database failures. Repair only proven obsolete unsent reminders, preserving sent/queued evidence and another occurrence's reminders.
7. [ ] Report same-series target conflicts accurately without silently merging or removing occurrences.
8. [ ] Run independent code/security reviews and the established complete CI/RunPod gates on the combined candidate before committing. Earlier passing snapshots do not certify these follow-ups.
9. [ ] Run Stage build and Stage QA on that exact head. Create a synthetic Mon/Wed 11:30 series, move only Wednesday to Thursday, query both days and next week, retry, move the same occurrence again, and cancel one date through its native confirmation.
10. [ ] After the normal production release and a private backup, enqueue the existing scoped `reconcile-sync` job for the affected owner's calendar. A delta alone may not revisit an exception already consumed by the old code. Verify the same local imported row becomes a child of the master with the original Wednesday instant, the bot shows Wednesday empty/Thursday once, and next week's Mon/Wed remain intact. No ad-hoc SQL repair.

## Regression evidence and limits

`test/regressions/single-occurrence-edit.test.ts` covers the real handlers, schema, repository, recurrence expansion, reminder materializer, and a recording Google boundary. Cases include moved-day-only queries, equivalent offset retries, repeated moves/back-to-original, existing cancellation, minimal Google tombstones, inherited bot markers, full re-read/token-410 repair, unknown remote update completion, an unsynced parent, DST, wrong owner, revoked deletion grants, and group/participant scope refusal.

Stage deliberately has no production Google credentials. It proves the local conversational and callback behavior; Google transport assertions come from the recording boundary and reviewed production metadata. New single-occurrence edits of group events or events with participants fail before a write; existing explicit whole-series and ordinary event operations remain available. The planned identity repair is narrowly limited to proved legacy local encodings; it does not rewrite RRULEs or infer an identity from a matching calendar date alone.

## External API basis

Google's [recurring events guide](https://developers.google.com/workspace/calendar/api/guides/recurringevents) defines instances/exceptions and editing an instance by its own event ID. The [event resource](https://developers.google.com/workspace/calendar/api/v3/reference/events) defines immutable `originalStartTime` and minimal cancelled-exception tombstones. The [instances endpoint](https://developers.google.com/workspace/calendar/api/v3/reference/events/instances) supports querying the original start even after rescheduling. [Conditional modification](https://developers.google.com/workspace/calendar/api/guides/version-resources) uses `If-Match` to reject a write if the fetched version changed. These contracts were checked against the official documentation on 2026-11-23.
