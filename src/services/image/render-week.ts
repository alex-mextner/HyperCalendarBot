import { TZDate } from '@date-fns/tz';
import type { EventOccurrence } from '../../database/types.ts';
import { allDayDates } from '../../utils/date.ts';
import type { ImageRenderJob } from '../../worker/image-render.queue.ts';
import { getTheme } from '../../worker/templates/themes.ts';
import type { DayWeather } from '../weather/types.ts';
import { mapWeeklyOverviewData } from './data-mapper.ts';

function addAllDayOccurrence(
  occurrencesByDay: Map<string, EventOccurrence[]>,
  occ: EventOccurrence,
  timezone: string,
): void {
  const { first, endExclusive } = allDayDates(occ.occurrence_start, occ.occurrence_end, timezone);
  for (const [day, dayList] of occurrencesByDay) {
    if (endExclusive ? day >= first && day < endExclusive : day === first) dayList.push(occ);
  }
}

function addTimedOccurrence(
  occurrencesByDay: Map<string, EventOccurrence[]>,
  occ: EventOccurrence,
  timezone: string,
): void {
  const startMs = Date.parse(occ.occurrence_start);
  const endMs = Date.parse(occ.occurrence_end ?? occ.occurrence_start);
  const first = new TZDate(startMs, timezone).toISOString().slice(0, 10);
  // A later end is exclusive; point events belong only to their start date.
  const last = new TZDate(Math.max(startMs, endMs - 1), timezone).toISOString().slice(0, 10);
  for (const [day, dayList] of occurrencesByDay) {
    if (day >= first && day <= last) dayList.push(occ);
  }
}

/** The render job for the picture, built from the agenda alone (no worker involved). */
export function weekImageJob(
  occurrences: EventOccurrence[],
  weekStartIso: string,
  timezone: string,
  locale: 'ru' | 'en',
  userId: number,
  weatherByDate?: { [date: string]: DayWeather },
  presentation?: { now: Date; highlightedEventIds?: ReadonlySet<number> },
): ImageRenderJob {
  const startD = new Date(`${weekStartIso}T12:00:00Z`);
  const occurrencesByDay = new Map<string, EventOccurrence[]>();
  for (let i = 0; i < 7; i++) {
    const d = new Date(startD.getTime() + i * 86400000);
    const dayKey = d.toISOString().slice(0, 10);
    occurrencesByDay.set(dayKey, []);
  }
  for (const occ of occurrences) {
    if (occ.event.all_day === 1) addAllDayOccurrence(occurrencesByDay, occ, timezone);
    else addTimedOccurrence(occurrencesByDay, occ, timezone);
  }

  const now = presentation?.now ?? new Date();
  const todayIso = new TZDate(now, timezone).toISOString().slice(0, 10);

  const data = mapWeeklyOverviewData({
    occurrencesByDay,
    weekStartIso,
    timezone,
    locale,
    theme: getTheme(),
    todayIso,
    now,
    highlightedEventIds: presentation?.highlightedEventIds,
    weatherByDate,
  });

  return { type: 'weekly-overview', data, userId };
}
