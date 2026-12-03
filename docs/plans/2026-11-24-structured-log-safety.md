# Structured operational logs and shared retention compatibility

Refs #1040. Related #972 covers credential-safe error output. Boot retry behavior in that issue is separate acceptance and is not closed by this change.

## Contract

Pino output is JSON by default and respects LOG_LEVEL. Existing child loggers and numeric level/time are retained; service, environment, pid, hostname and optional BUILD_SHA identify the producer. Native structured errors retain type, message, stack and cause. A final stream hook sanitizes bindings, formatted messages, nested errors, credential fields and sensitive URL parameters after serialization. Operational body/prompt/message payload fields are hidden; request IDs, ordinary context, duration and token accounting remain.

The restricted AI diagnostic trace keeps its conversation and tool context, scrubs credentials before truncation and at the final write, creates private directories/files, and restricts an existing file before appending. Functional SQLite conversation history and middleware semantics are unchanged.

The host's single bot-log-retention service owns all deletion policy. The legacy helper validates the installed shared marker and reports that owner before processing old arguments. Its fallback only archives closed eligible rotations; open writers or unknown descriptor visibility are preserved. No count, size, low-disk or old alert flag can authorize pruning or a message. Existing verified gzip replacement is retained. Operator execution logs are private and avoid exception content.

## Work and evidence

- [x] Reproduce emitted-line leaks, truncated trace leaks, permissive trace modes and destructive legacy retention with synthetic regressions.
- [x] Implement the same sanitizer contract used by the other bots, preserving native Pino fields and child correlation.
- [x] Protect trace writes without changing application chat history.
- [x] Delegate legacy retention to the shared service and remove standalone pruning/alert code.
- [x] Verify bounded logger, sanitizer, trace, retention, gzip integrity and root-safety tests.
- [ ] Complete independent correctness, consistency and quality review.
- [ ] Run full hosted CI on the final head and ship through existing gates.
- [ ] Verify the deployed revision, aggregate log schema and shared retention ownership without exporting user messages or secrets.
