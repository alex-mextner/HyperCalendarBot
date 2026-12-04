# Pin the current week and show event details inside calendar cards

## What
After creating an event whose occurrence overlaps the recipient's current Monday–Sunday week, send and pin that weekly calendar instead of a creation-related day image. Keep ordinary event, day and month previews unpinned. Use the recipient calendar's timezone, make past days and ended events visibly paler, and outline newly created events. Preserve audience visibility, forum topics and unrelated pins.

Day, week and month renders show descriptions, locations and authorized invitation details inside their event cards. Use readable text when space permits and whole compact icons or status indicators when it does not; keep the title and time visible. Do not append an event list below the calendar. A recipient who can see only their own attendance status must not see it labeled as a complete attendee count.

## Acceptance criteria
- A real creation overlapping the recipient local Monday-through-Sunday week sends one current-week image with all newly created visible events outlined; timezone, DST, all-day exclusive ends, long events and recurring occurrences are covered.
- Creation-related day previews are coalesced; ordinary day, month and outside-week previews remain unpinned and unrelated explicit calendar reads still work.
- Duplicate-create receipts and delivery retries do not duplicate the weekly picture. Only the known prior bot weekly pin is replaced after successful send and pin; failure and out-of-order completion preserve the correct pin.
- Past days and ended event segments fade readably while ongoing events remain active and newly created past events retain a visible outline, demonstrated by synthetic before and after images from the production renderer.
- Required CI, independent review and normal gh ship pass; the exact release revision is verified healthy on production.
- Day, week and month images contain no appended event lists. Available authorized details appear inside their event cards as text or compact indicators according to space. Titles and times fit their cards, and visible icons and counts are not partially clipped.
- Complete weekly views visibly distinguish pale day columns and event cards from active cards, while keeping text readable. Outlined examples are visible in both pale and active states. The full images remain unclipped.
- Complete day, week and month views show event details inside the corresponding cards and no appended event list. Spacious cards display readable detail text; compact cards display whole icons and any counts that fit. Titles and times stay inside cards. In the day example ‘Полчаса: проверить материалы’, the status is an unnumbered check mark without a participant-total badge.
