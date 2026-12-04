# Current week preview after event creation

Issue: [#1026](https://github.com/alex-mextner/HyperCalendarBot/issues/1026).

## Goal

After a creation batch, send the current Monday–Sunday week to the same recipient when a newly created visible occurrence overlaps that recipient's current week. Pin that weekly picture. Keep ordinary event/day/month previews unpinned. Fade past days and ended event segments readably, and outline newly created occurrences. Show descriptions, locations and authorized invitation information inside each event card when there is room; use complete compact indicators when space is limited. Keep titles and times readable. Do not append event lists below day, week or month images. Self-only invitation data describes that person’s status, never a complete roster count.

## Design

Capture the clock once per batch. The week is local Monday midnight through next Monday midnight. Timed overlap uses start < weekEnd and end > weekStart; zero or missing duration uses the start. Missing-end display and ended-state styling retain the existing 60-minute fallback without creating another day segment; explicit zero duration remains a point. All-day dates retain floating-date and exclusive-end conventions. Expand actual recurring occurrences and exceptions. Preserve existing recipient/calendar visibility and group scope without adding recipients. Personal-calendar images sent into group chats preserve the established title/location-only disclosure envelope; descriptions and invitation rosters remain private. Private group previews use recipient-visible queries; actual negative chat IDs enforce group privacy even if optional context flags are absent. Separate owner calendars remain separate pictures, and only the target containing the newest eligible creation is pinned.

Availability handling preserves the existing recurrence-origin guard, ordinary weekly image queries, direct event-by-ID reads and sharing authorization. A readable moved start with a missing or unparseable origin contributes its normal busy interval after existing visibility and membership checks. The newest row for an identical nonempty malformed origin supersedes older edits, including cancellation tombstones; missing keys remain independent. An unreadable moved start produces a typed unavailable result only when the query overlaps the recipient's readable membership window. The command and AI tool name the checked date and calendar, explain the uncertainty in the recipient's language, and suggest checking stored event dates with the bot administrator. They return no slot data or stored event text. This expected condition sends no intent-failure alert: a run with no mutation evidence may fall through to AI, while applied or uncertain mutations stop with the existing evidence response. A series lifetime cannot locate an unplaceable moved exception. Unreadable membership bounds deny access. Busy placeholders omit titles, descriptions and locations; parseable retired or stale origins remain excluded.

When a rebuild produces identical pixels, adopt its freshly validated upload snapshot and recovery policy without another render. Keep exact occurrence-key checks and the conservative refusal when no safe rebuild budget remains.

Queue one preview per affected calendar after an agent or intent batch finishes, including a turn whose later step failed after a real create. Reuse the entry in the add-event wizard and caller-initiated import batches. The wizard starts its one preview after the receipt attempt and does not wait for a slow picture note. Coalesce creation-related day/week renders within the current week; preserve explicit outside-week day reads even when a new event crosses the boundary. Duplicate-create receipts do not replay creation previews. Pass the captured batch clock into every initial read and rebuild, and queue the selected pin target before other calendars under the existing per-chat capacity limit.

Keep asynchronous rendering, durable delivery claims and unknown-upload behavior. Persist weekly-pin intent. Record topic-aware successful delivery explicitly, so a legacy writer cannot promote a General-topic message as a recovered topic pin. Track only the bot-owned weekly message, pin the successful replacement first, then remove exactly the previous weekly pin. Keep the originating forum topic in every immediate and recovered picture. Serialize pin changes per chat/topic. Order deliveries separately within each calendar/week/language slot, and reject stale targets before replacing queued work; a newer pin target must not suppress another calendar's picture. Journal the candidate before the pin call; atomically promote a successful candidate and retain exact failed cleanup IDs across crashes. Protect an acknowledged pin while durable promotion is retried. Failure preserves the old confirmed pin; a late older upload does not replace it after a newer accepted generation fails. Unrelated pins remain untouched. The pin call's typed 400 CHAT_NOT_MODIFIED response acknowledges the requested existing state and follows the same promotion path; other errors keep their existing refusal or uncertainty handling. Preserve the once-only group pin-rights hint in the originating topic.

## Ordered work

- [x] Reproduce ordinary-preview pinning with a failing production-path test.
- [x] Protect personal descriptions at group destinations; preserve strict weekly recurrence eligibility and report unreadable availability explicitly.
- [x] Add timezone, overlap and recurrence regressions and the batch preview path.
- [x] Add durable pin ownership, restart, failure and out-of-order regressions.
- [x] Implement temporal styling and outlines; render synthetic before/after production-renderer proof.
- [x] Remove appended event lists; fit text and complete indicators inside day, week and month cards, with a real production-renderer layout check.
- [ ] Run bounded focused tests; full tests and coverage only through established CI or RunPod under the owner's November 13 policy. Typecheck and lint may also use native server-run as non-test static checks.
- [ ] Complete native independent review, fix findings, record issue/PR acceptance, ship normally and verify production revision/health. The opt-in hosted-deployment-only path retains all shared gates and requires real exact-head hosted CI; it prevents unauthorized local fallback work.
- [ ] Clean owned scratch/worktrees after shipping and preserve useful evidence.

## Deferred findings

These separate findings retain their own scope and acceptance. Source-only findings are not claimed as production incidents, and unmeasured costs are not performance measurements.

| Priority and tracking | Impact and next action |
|---|---|
| Data integrity — [#1050](https://github.com/alex-mextner/HyperCalendarBot/issues/1050) | Existing recurrence edits can persist malformed origins. Validate before persistence; the reader guard prevents week/availability failures without claiming to repair the writer. |
| Privacy — [#1046](https://github.com/alex-mextner/HyperCalendarBot/issues/1046) | Existing shared-event links do not revalidate current visibility. Define revocation and free/busy behavior and test the consumption path. |
| Data integrity — [#1047](https://github.com/alex-mextner/HyperCalendarBot/issues/1047) | Partial ICS persistence or a receipt failure can be described as a failed file read. Separate committed writes from reporting, handle failure-notification errors without leaving the scene stuck, and define safe retries. |
| Reliability — [#964](https://github.com/alex-mextner/HyperCalendarBot/issues/964) | Existing group/recurrence mutation paths omit image invalidation signals. Add the signals and verify pending-picture rebuilds. |
| Reliability — [#1028](https://github.com/alex-mextner/HyperCalendarBot/issues/1028) | Never-settling transport promises can stall pin cleanup. Bound transport outcomes while preserving uncertainty and ownership. |
| Reliability — [#1030](https://github.com/alex-mextner/HyperCalendarBot/issues/1030) | Refused-pin recovery can cross a week boundary. Revalidate current-week freshness before recovery pins. |
| Reliability — [#1032](https://github.com/alex-mextner/HyperCalendarBot/issues/1032) | Preview admission can be busy. Keep capacity and user feedback consistent with the actual outcome. |
| Recovery policy — [#1049](https://github.com/alex-mextner/HyperCalendarBot/issues/1049) | A failed newest admitted generation preserves the prior confirmed pin and rejects older promotion. Decide and test recovery without removing the generation guard. |
| Existing query behavior — [#570](https://github.com/alex-mextner/HyperCalendarBot/issues/570) | Ordinary start-based daily queries omit overnight continuations. Address the shared daily-query contract separately; creation-week queries already use overlap. |
| Performance — [#1048](https://github.com/alex-mextner/HyperCalendarBot/issues/1048) | Recurrence-origin checks repeat rule expansion for moved exceptions. Measure synthetic workloads before choosing a bounded prefilter or reuse strategy. |
| Performance — [#1033](https://github.com/alex-mextner/HyperCalendarBot/issues/1033) | Large import batches repeat bookkeeping. Measure and reduce ID/ledger work without replaying committed writes. |
| Existing tooling — [#564](https://github.com/alex-mextner/HyperCalendarBot/issues/564) | Knip reports remain nonzero on pristine main as well as this change. Preserve complete baseline comparisons and resolve the analyzer backlog separately. |
| Product policy — [#1051](https://github.com/alex-mextner/HyperCalendarBot/issues/1051) | Missing group timezone produces a truthful setup hint per creation batch. Decide its cadence without substituting the creator's timezone or inventing a once-only promise. |
| Separate rendering scope — [#1029](https://github.com/alex-mextner/HyperCalendarBot/issues/1029) | Reassess repeated detail text for multi-day occurrences inside weekly cards. Removing the appended list does not by itself prove occurrence-level deduplication; retain its separate acceptance. |

## Baseline

Historical baseline observed on 2026-11-21: production and main reported 0850fd11830f3caa6d5759a61186618b9197eab3, and the container was running and healthy at that time. AI image delivery pinned every kind; /today, /month and agenda callbacks also pinned. No durable weekly-pin lifecycle existed. This is not a current health or revision claim. Private logs remain outside git.

## Focused verification

Regression tests cover local Monday/Sunday boundaries, DST, floating all-day dates, multi-day and recurring occurrence overlap, missing ends, same-batch coalescing, duplicate creates, group visibility, topic delivery/recovery, out-of-order generations, pin refusal, repeated unpin failure and the crash after Telegram applied a pin but before its response. Wizard-state/action-log and final-history failures still queue the preview of a known successful write. Additional regressions cover old-writer rollback promotion, equivalent timestamp snapshots with identical pixels, private descriptions at group destinations, malformed stored recurrence origins, and real transport spies for unpinned day/month commands. Each local focused file runs separately with coverage disabled.

[Production-renderer evidence](../reviews/GH-1026/README.md) contains synthetic before/after screenshots, inputs, source digests and a reproduction harness. Full precommit checks and native review remain required before committing, followed by exact-head PR CI and normal shipping.
