import { TZDate } from '@date-fns/tz';
import { rrulestr } from 'rrule';
import type { CalendarEvent, EventOccurrence } from '../../database/types.ts';
import { storedInstantMs } from '../../utils/date.ts';
import { logger } from '../../utils/logger.ts';
import { addOneDay, localMidnightInstant } from '../calendar/wall-clock.ts';

const recurrenceLogger = logger.child({ module: 'recurrence' });

/** Pad range by ±3h to catch occurrences that shift across boundaries after DST adjustment */
const DST_PAD_MS = 3 * 60 * 60_000;
const DAY_MS = 86_400_000;

export function expandRecurrence(
  template: CalendarEvent,
  exceptions: CalendarEvent[],
  rangeStartUtc: string,
  rangeEndUtc: string,
): EventOccurrence[] {
  if (!template.recurrence_rule) return [];

  const dtstart = new Date(template.start_at);
  if (Number.isNaN(dtstart.getTime())) {
    recurrenceLogger.warn(
      { eventId: template.id, startAt: template.start_at },
      'Skipping event with invalid start_at date',
    );
    return [];
  }
  const rruleLine =
    template.recurrence_rule.split('\n').find((line) => line.startsWith('RRULE:')) ?? template.recurrence_rule;

  const durationMs = template.end_at ? new Date(template.end_at).getTime() - dtstart.getTime() : 0;

  // An all-day template stored as a zone's local midnight (/add's offset-preserving rows, or a
  // local midnight converted to UTC) rather than a floating UTC midnight recurs on calendar days
  // in that zone: the rule is seeded with that local calendar day (as a UTC midnight, so the
  // implied BYMONTHDAY/BYMONTH are the local ones) and every occurrence starts at its own day's
  // local midnight, so DST never moves it onto a neighbouring day for date-prefix readers
  // (reminders, free slots, Google sync).
  const anchoredAllDay = !!template.all_day && !!template.timezone && dtstart.getTime() % DAY_MS !== 0;
  const anchorOffsetMs = anchoredAllDay ? -new TZDate(dtstart, template.timezone).getTimezoneOffset() * 60_000 : 0;
  // Seed date: UTC midnight of the template's local calendar day.
  const ruleStart = anchoredAllDay
    ? new Date(Math.floor((dtstart.getTime() + anchorOffsetMs) / DAY_MS) * DAY_MS)
    : dtstart;
  const spanDays = Math.max(1, Math.round(durationMs / DAY_MS));
  const adjustDst = !template.all_day && !!template.timezone;
  const byLocalDate = adjustDst || anchoredAllDay;

  // Always expand in pure UTC — rrule's TZID output is system-timezone-dependent
  // (local time leaked into getUTC* accessors). We expand in UTC and adjust each
  // occurrence for DST ourselves using TZDate.
  const rruleString = `DTSTART:${formatRRuleDate(ruleStart)}\n${rruleLine}`;
  const rule = rrulestr(rruleString);

  // For timed events with a timezone, extract the template's local time
  // so we can reconstruct the correct UTC for each occurrence's DST offset.
  let localH = 0;
  let localM = 0;
  let localS = 0;
  if (adjustDst) {
    const tz = new TZDate(dtstart, template.timezone);
    localH = tz.getHours();
    localM = tz.getMinutes();
    localS = tz.getSeconds();
  }

  // Match exceptions by local calendar date when adjusting for DST — handles both
  // old exceptions (stored with pre-DST UTC) and new ones (stored with post-DST UTC).
  const exceptionMap = new Map<string, CalendarEvent>();
  for (const exc of exceptions) {
    if (exc.original_start_at) {
      const key = anchoredAllDay
        ? anchoredAllDayExceptionKey(exc.original_start_at, template.timezone, anchorOffsetMs)
        : byLocalDate
          ? toLocalDateKey(exc.original_start_at, template.timezone)
          : new Date(exc.original_start_at).toISOString();
      exceptionMap.set(key, exc);
    }
  }

  const rangeStart = new Date(rangeStartUtc);
  const rangeEnd = new Date(rangeEndUtc);

  // Pad range so occurrences that shift across the boundary after DST/local-midnight adjustment
  // aren't lost. Post-filter to the original range after conversion.
  const padMs = adjustDst ? DST_PAD_MS : anchoredAllDay ? DAY_MS : 0;
  const paddedStart = new Date(rangeStart.getTime() - padMs);
  const paddedEnd = new Date(rangeEnd.getTime() + padMs);
  const dates = rule.between(paddedStart, paddedEnd, true);

  const occurrences: EventOccurrence[] = [];

  for (const date of dates) {
    let utcDate = date;
    let occStart: string;
    let anchoredEnd: string | null = null;
    if (anchoredAllDay) {
      // rrule yields UTC midnights of the intended local calendar days.
      const day = { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
      const start = localMidnightInstant(day, template.timezone);
      if (!start) continue; // the zone skipped this whole day (date-line move)
      occStart = start;
      utcDate = new Date(start);
      if (durationMs) {
        let endDay = day;
        for (let i = 0; i < spanDays; i++) endDay = addOneDay(endDay);
        anchoredEnd = localMidnightInstant(endDay, template.timezone);
      }
    } else {
      if (adjustDst) utcDate = adjustOccurrenceForDst(date, template.timezone, localH, localM, localS);
      occStart = utcDate.toISOString();
    }
    if (utcDate.getTime() < rangeStart.getTime() || utcDate.getTime() > rangeEnd.getTime()) continue;

    const occKey = byLocalDate ? toLocalDateKey(occStart, template.timezone) : occStart;
    const exception = exceptionMap.get(occKey);

    if (exception) {
      if (exception.is_cancelled) {
        continue;
      }
      const occEnd =
        exception.end_at ??
        (durationMs ? new Date(new Date(exception.start_at).getTime() + durationMs).toISOString() : null);
      occurrences.push({
        event: exception,
        occurrence_start: exception.start_at,
        occurrence_end: occEnd,
        is_exception: true,
      });
    } else {
      const occEnd = anchoredAllDay
        ? anchoredEnd
        : durationMs
          ? new Date(utcDate.getTime() + durationMs).toISOString()
          : null;
      occurrences.push({
        event: template,
        occurrence_start: occStart,
        occurrence_end: occEnd,
        is_exception: false,
      });
    }
  }

  return occurrences.sort((a, b) => storedInstantMs(a.occurrence_start) - storedInstantMs(b.occurrence_start));
}

/** Format a UTC Date for rrule DTSTART (e.g. `20260301T090000Z`) */
function formatRRuleDate(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

/**
 * Calendar-day key (YYYY-MM-DD) of an exception of a zone-anchored all-day series. Exceptions
 * made from local-midnight occurrences key by their local date. Older ones were made from the
 * previous pure-UTC expansion (template instant + whole days), which drifts an hour off local
 * midnight after a DST change; shifting those by the template's own offset recovers the
 * calendar day they stood for, so existing cancellations/edits keep matching.
 */
function anchoredAllDayExceptionKey(originalStartAt: string, timezone: string, anchorOffsetMs: number): string {
  const localKey = toLocalDateKey(originalStartAt, timezone);
  const [y, m, d] = localKey.split('-').map(Number) as [number, number, number];
  const dayStart = localMidnightInstant({ y, m, d }, timezone);
  if (dayStart && Date.parse(dayStart) === storedInstantMs(originalStartAt)) return localKey;
  return new Date(storedInstantMs(originalStartAt) + anchorOffsetMs).toISOString().slice(0, 10);
}

/**
 * Adjust an occurrence from template UTC time to the correct UTC time
 * for the event's local wall-clock time on that local calendar date.
 *
 * Example: template at 12:30 Belgrade (11:30 UTC in CET).
 * On a summer occurrence, 12:30 Belgrade = 10:30 UTC (CEST).
 * This function converts 11:30 UTC → 10:30 UTC.
 */
function adjustOccurrenceForDst(date: Date, timezone: string, h: number, m: number, s: number): Date {
  // Determine which local calendar date this UTC occurrence maps to
  const occTz = new TZDate(date, timezone);
  // Construct a TZDate at midnight UTC on that local date, then set the
  // event's intended local time — TZDate applies DST rules for this date.
  const local = new TZDate(new Date(Date.UTC(occTz.getFullYear(), occTz.getMonth(), occTz.getDate())), timezone);
  local.setHours(h, m, s, 0);
  return new Date(local.getTime());
}

/** Extract local calendar date string (YYYY-MM-DD) from a UTC ISO timestamp */
function toLocalDateKey(utcIso: string, timezone: string): string {
  const tz = new TZDate(new Date(utcIso), timezone);
  return `${tz.getFullYear()}-${String(tz.getMonth() + 1).padStart(2, '0')}-${String(tz.getDate()).padStart(2, '0')}`;
}
