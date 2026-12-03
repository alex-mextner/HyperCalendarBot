# Calendar card details implementation plan

**Goal:** Show useful event information inside calendar cards according to available space, without another event list below day, week or month calendars.

**Architecture:** Existing fixed-width HTML renders use cards with bounded dimensions. A shared details component uses CSS size containers to select readable text or compact indicators from the actual space remaining after the title and time. Renderers consume authorized view data only.

**Tech stack:** Existing TypeScript, Bun and Playwright; no new dependencies.

**Spec:** The user's 3 December 2026 correction to the current-week preview request, together with docs/plans/2026-11-21-current-week-preview.md.

## Decisions and constraints

- Day, week and month calendars have no appended details section.
- Time and title remain primary. Space permits location, description and supplied invitation information to appear in the card; smaller spaces use meaningful indicators and status counts.
- Invitation summaries come from the existing authorized roster projection. Owner, attendee and group privacy stay unchanged; missing data remains unknown.
- Empty optional fields produce no placeholder or indicator. Descriptions and names remain escaped plain text.
- Keep Monday weeks, recipient timezones, muted past segments, new-event outlines and the completed pin/delivery changes.
- Use CSS size containers rather than a second browser fitting script; do not enlarge daily timeline events beyond their existing layout solely for metadata.
- Full suite and coverage run through existing PR CI or the already permitted RunPod route. Local test invocations contain one file only.

## Implementation and verification

- [ ] Add real mapper-to-template regressions for in-card description/location/status, no duplicate bottom list, empty fields, escaping and all-day cards. Observe the current behavior fail.
- [ ] Extend EventDisplayMetadata with optional authorized invitationSummary status/count entries. Add real SQLite regressions for owner/group/attendee scope, empty rosters and reprojection.
- [ ] Add optional description to AgendaEvent/MiniEvent and map it for all calendar views and the standalone event card.
- [ ] Implement event-details.ts with renderEventDetails, renderEventIndicators and eventDetailsCSS. Consume only prepared view data; never parse status prose into counts.
- [ ] Integrate the shared details component in daily, weekly and monthly cards. Preserve compact daily overlap cards and all-day cards.
- [ ] Remove the unused bottom-list renderer and update tests whose previous contract explicitly excluded descriptions.
- [ ] Run each focused regression/compatibility file individually. Validate exact source with typecheck/lint and disclose unchanged baseline findings.
- [ ] Render sparse and dense weeks, short and overlapping daily events, and monthly cells through the real renderer. Inspect visible text/indicators, overflow, privacy-safe fixture data and retained past/highlight states.
- [ ] Refresh the synthetic before/after artifacts and obtain a genuine visual verdict for the new layout. Complete native code review, existing exact-head PR CI, ordinary shipping and deployed revision/health verification.

## Review focus

Long titles and descriptions must stay within their cards; short wide events may use inline indicators. Narrow overlaps must retain identifiable titles without clipping indicator chips. Group and attendee summaries must not expose another invitee's name. Empty and absent roster data must remain distinguishable. Dense calendar days must keep their existing overflow behavior without reintroducing a separate event list.
