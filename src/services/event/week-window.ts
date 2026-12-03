import { TZDate } from '@date-fns/tz';
import { addDays, format, startOfDay, startOfWeek } from 'date-fns';
import type { EventOccurrence } from '../../database/types.ts';
import { allDayDates, localCalendarDate } from '../../utils/date.ts';

export interface WeekWindow {
  firstDate: string;
  start: string;
  end: string;
}

/** Monday midnight through the next Monday midnight on the recipient's wall clock. */
export function weekWindow(now: Date, timezone: string): WeekWindow {
  const start = startOfWeek(new TZDate(now.getTime(), timezone), { weekStartsOn: 1 });
  const end = addDays(start, 7);
  return {
    firstDate: format(start, 'yyyy-MM-dd'),
    start: new Date(start.getTime()).toISOString(),
    end: new Date(end.getTime()).toISOString(),
  };
}

/** Floating all-day dates occupy whole local days; timed values are instants. */
export function occurrenceOverlapsWindow(
  occurrence: EventOccurrence,
  start: string,
  end: string,
  timezone: string,
): boolean {
  let first = Date.parse(occurrence.occurrence_start);
  let last = occurrence.occurrence_end ? Date.parse(occurrence.occurrence_end) : first;
  if (occurrence.event.all_day === 1) {
    // Decode the saved date in its original timezone before placing it on the recipient calendar.
    const dates = allDayDates(occurrence.occurrence_start, occurrence.occurrence_end, occurrence.event.timezone);
    const localStart = startOfDay(localCalendarDate(dates.first, timezone));
    first = localStart.getTime();
    last = dates.endExclusive
      ? startOfDay(localCalendarDate(dates.endExclusive, timezone)).getTime()
      : addDays(localStart, 1).getTime();
  }
  const from = Date.parse(start);
  const until = Date.parse(end);
  return last > first ? first < until && last > from : first >= from && first < until;
}

/** Floating midnight values can sit on either side of the same local date's UTC bounds. */
export function floatingDateCandidates(window: WeekWindow): { start: string; end: string } {
  return {
    start: new Date(Date.parse(window.start) - 86_400_000).toISOString(),
    end: new Date(Date.parse(window.end) + 86_400_000).toISOString(),
  };
}
