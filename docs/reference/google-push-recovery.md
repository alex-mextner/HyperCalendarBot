# Google Calendar: terminal push failures and one-operation repair

A Google push has five automatic attempts, with one BullMQ job and a backoff that respects `Retry-After`. A final observed API failure records a `push_failed` receipt in SQLite `sync_log`; a still-current owner/participant copy enters `push_failed`. An old attempt compares its target payload, linked Google ID and etag inside an immediate SQLite transaction before changing current state. It never uses the second-precision `updated_at` as a generation.

The receipt carries the operation type, local identity and external calendar/event IDs, including a deletion whose local row has gone. It contains no event title or message body. Unresolved, non-superseded failure receipts are excluded from the regular 30-day sync-log cleanup. Redis retains up to 5,000 failed jobs, so the receipt also permits recovery after that job was pruned. After a successful explicit repair, the receipt is resolved and may be cleaned up normally. Notifications are attempted once for the unresolved operation, not once per retry; a failed notification is logged and is not a delivered-message guarantee.

## Inspect and retry one failure

Use the deployed revision containing this command. Locate the `sync_log.id` from the operator's database inspection; this command accepts a receipt ID, not a guessed event ID. It defaults to inspection and never calls Google directly:

```sh
bun scripts/retry-google-push.ts --receipt 123
bun scripts/retry-google-push.ts --receipt 123 --apply
```

The production equivalent runs the same command in `hypercal-bot`, where the configured database and Redis connection are available. `--database PATH` selects a different existing database; no missing database is created. Do not pair one environment's database with another environment's Redis.

The dry run identifies the action and whether it can retry the retained failed job or restore it from the durable receipt. Apply uses the installed BullMQ `Job.retry('failed', {resetAttemptsMade: true, resetAttemptsStarted: true})` for a matching failed job; otherwise it queues one recovery job with a stable ID derived from the receipt. Each explicit repair has five attempts. It refuses a running/waiting/completed matching job, an already resolved/superseded receipt, or a changed target. The worker checks the receipt again before the API call, restores `push_failed` to `pending_push`, and marks the receipt resolved only after the integration returns successfully. A repair that also fails returns to `push_failed` without another notice or another failure receipt. Cron never calls this repair path.

A distinct new edit can schedule its normal push. The repair command cannot apply an old payload over that newer target. There is no bulk automatic reset of failed pushes.

## Incoming changes while a local push is unsettled

For a bot-marked owner or participant copy, pending/failed local intent wins until its push settles. A marked copy with a different version is not accepted as an edit baseline. Existing participant links are marked pending synchronously before notifying participants or queuing their updates. Once linked copies are synced and their marker version matches, real Google edits continue to apply. Failed local pushes are also protected when the Google object predates the bot marker.

This is a conservative local-wins policy. Pull still advances its sync token; an edit seen in Google while the local operation is unsettled is not saved for a later three-way merge. A persisted last-pushed content baseline and a full operation journal remain separate work. The currently stored marker version is not claimed to be a complete revision protocol.

## Guarantees and rollback boundary

These receipts cover final failures actually observed by the running processor. They do not close the SQLite-to-Redis enqueue gap, a process crash/stall before the terminal catch, or every ambiguous external write outcome. `ensureCopy` still provides the existing marker-based adoption after an uncertain create; this change is not an exactly-once delivery claim. The outbox/durable-operation work remains tracked separately.

Persisted jobs keep BullMQ's built-in `exponential` backoff, including restored repair jobs. On a rate limit the current processor changes only its live `Job.opts.backoff` to a built-in fixed delay of `max(exponential, Retry-After)` and rethrows the ordinary error. The installed BullMQ `Job.moveToFailed` consumes that delay and one attempt, persists the due time, and does not write the live option override to Redis. A contract test exercises this method and reconstructs the next job from the unchanged serialized exponential options, without a custom strategy. This avoids a new queue-format incompatibility during the activator's automatic rollback; no queue migration or second release is required for this backoff change.

Rollback still restores the old implementation's behavior: its former rate-limit cloning and lack of terminal-receipt handling are not fixed by a new image's job format. In particular, an older cleanup implementation does not preserve unresolved failure receipts beyond its old 30-day retention. Preserve the normal SQLite/Redis evidence and return to a compatible fixed revision before relying on the new recovery guarantees. The ordinary app's manual pull-sync button does not retry these terminal pushes.
