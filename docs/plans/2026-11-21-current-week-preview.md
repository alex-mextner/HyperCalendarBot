# Current week preview after event creation

Issue: [#1026](https://github.com/alex-mextner/HyperCalendarBot/issues/1026).

## Goal

After a creation batch, send the current Monday–Sunday week to the same recipient when a newly created visible occurrence overlaps that recipient's current week. Pin that weekly picture. Keep ordinary event/day/month previews unpinned. Fade past days and ended event segments readably, and outline newly created occurrences.

## Design

Capture the clock once per batch. The week is local Monday midnight through next Monday midnight. Timed overlap uses start < weekEnd and end > weekStart; zero or missing duration uses the start. Missing-end display and ended-state styling retain the existing 60-minute fallback without creating another day segment; explicit zero duration remains a point. All-day dates retain floating-date and exclusive-end conventions. Expand actual recurring occurrences and exceptions. Preserve existing recipient/calendar visibility and group scope without adding recipients. Private group previews use recipient-visible queries; actual negative chat IDs enforce group privacy even if optional context flags are absent. Separate owner calendars remain separate pictures, and only the target containing the newest eligible creation is pinned.

Queue one preview per affected calendar after an agent or intent batch finishes, including a turn whose later step failed after a real create. Reuse the entry in the add-event wizard and caller-initiated import batches. The wizard starts its one preview after the receipt attempt and does not wait for a slow picture note. Coalesce creation-related day/week renders within the current week; preserve explicit outside-week day reads even when a new event crosses the boundary. Duplicate-create receipts do not replay creation previews. Pass the captured batch clock into every initial read and rebuild, and queue the selected pin target before other calendars under the existing per-chat capacity limit.

Keep asynchronous rendering, durable delivery claims and unknown-upload behavior. Persist weekly-pin intent. Track only the bot-owned weekly message, pin the successful replacement first, then remove exactly the previous weekly pin. Keep the originating forum topic in every immediate and recovered picture. Serialize pin changes per chat/topic. Order deliveries separately within each calendar/week/language slot, and reject stale targets before replacing queued work; a newer pin target must not suppress another calendar's picture. Journal the candidate before the pin call; atomically promote a successful candidate and retain exact failed cleanup IDs across crashes. Protect an acknowledged pin while durable promotion is retried. Failure preserves the old confirmed pin; a late older upload does not replace it after a newer accepted generation fails. Unrelated pins remain untouched. The pin call's typed 400 CHAT_NOT_MODIFIED response acknowledges the requested existing state and follows the same promotion path; other errors keep their existing refusal or uncertainty handling. Preserve the once-only group pin-rights hint in the originating topic.

## Ordered work

- [x] Reproduce ordinary-preview pinning with a failing production-path test.
- [x] Add timezone, overlap and recurrence regressions and the batch preview path.
- [x] Add durable pin ownership, restart, failure and out-of-order regressions.
- [x] Implement temporal styling and outlines; render synthetic before/after production-renderer proof.
- [ ] Run bounded focused tests; full tests, lint and typecheck through established CI or RunPod.
- [ ] Complete native independent review, fix findings, record issue/PR acceptance, ship normally and verify production revision/health.
- [ ] Clean owned scratch/worktrees after shipping and preserve useful evidence.

## Baseline

Production and main report 0850fd11830f3caa6d5759a61186618b9197eab3. The container was running and healthy on 2026-11-21. AI image delivery pins every kind; /today, /month and agenda callbacks also pin. No durable weekly-pin lifecycle exists. Private logs remain outside git.

## Focused verification

Regression tests cover local Monday/Sunday boundaries, DST, floating all-day dates, multi-day and recurring occurrence overlap, missing ends, same-batch coalescing, duplicate creates, group visibility, topic delivery/recovery, out-of-order generations, pin refusal, repeated unpin failure and the crash after Telegram applied a pin but before its response. Wizard-state/action-log and final-history failures still queue the preview of a known successful write. Each local focused file runs separately with coverage disabled.

[Production-renderer evidence](../reviews/GH-1026/README.md) contains synthetic before/after screenshots, inputs, source digests and a reproduction harness. Full precommit checks and native review remain required before committing, followed by exact-head PR CI and normal shipping.
