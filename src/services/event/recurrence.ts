import { TZDate } from '@date-fns/tz';
import type { RRule, RRuleSet } from 'rrule';
import { rrulestr } from 'rrule';
import type { CalendarEvent, EventOccurrence } from '../../database/types.ts';
import { logger } from '../../utils/logger.ts';

const recurrenceLogger = logger.child({ module: 'recurrence' });

/** Pad range by ±3h to catch occurrences that shift across boundaries after DST adjustment */
const DST_PAD_MS = 3 * 60 * 60_000;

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

  // Always expand in pure UTC — rrule's TZID output is system-timezone-dependent
  // (local time leaked into getUTC* accessors). We expand in UTC and adjust each
  // occurrence for DST ourselves using TZDate.
  const rruleString = `DTSTART:${formatRRuleDate(dtstart)}\n${rruleLine}`;
  const rule = rrulestr(rruleString);

  // For events with a timezone, extract the template's local time so each
  // occurrence keeps that wall-clock time on its own local date, whatever the UTC
  // offset is on that date. All-day dates stored as the local midnight in UTC need
  // this too (repeating the raw instant across a DST shift lands them on the
  // previous local evening); all-day dates stored as a UTC midnight (birthdays,
  // Google date-only events) stay plain UTC calendar dates.
  const adjustDst = !!template.timezone && (!template.all_day || dtstart.getTime() % 86_400_000 !== 0);
  let localH = 0;
  let localM = 0;
  let localS = 0;
  if (adjustDst) {
    const tz = new TZDate(dtstart, template.timezone);
    localH = tz.getHours();
    localM = tz.getMinutes();
    localS = tz.getSeconds();
  }
  const localNoon = (iso: string): TZDate => intendedLocalNoon(iso, template.timezone, localH, localM, localS);

  const durationMs = template.end_at ? new Date(template.end_at).getTime() - dtstart.getTime() : 0;

  // Match exceptions by their intended local calendar date when adjusting for DST —
  // handles both old exceptions (stored with the raw, DST-drifted UTC instant) and
  // new ones (stored with the adjusted instant).
  const exceptionMap = new Map<string, CalendarEvent>();
  for (const exc of exceptions) {
    if (exc.original_start_at) {
      const key = adjustDst
        ? localDateKey(localNoon(exc.original_start_at))
        : new Date(exc.original_start_at).toISOString();
      exceptionMap.set(key, exc);
    }
  }

  const rangeStart = new Date(rangeStartUtc);
  const rangeEnd = new Date(rangeEndUtc);

  // Pad range so occurrences that shift across the boundary after DST adjustment
  // aren't lost. Post-filter to the original range after conversion.
  const paddedStart = adjustDst ? new Date(rangeStart.getTime() - DST_PAD_MS) : rangeStart;
  const paddedEnd = adjustDst ? new Date(rangeEnd.getTime() + DST_PAD_MS) : rangeEnd;
  const dates = rule.between(paddedStart, paddedEnd, true);

  const occurrences: EventOccurrence[] = [];

  for (const date of dates) {
    const noon = adjustDst ? localNoon(date.toISOString()) : null;
    const occKey = noon ? localDateKey(noon) : date.toISOString();
    const utcDate = noon ? wallClockOnLocalDate(noon, template.timezone, localH, localM, localS) : date;
    if (utcDate.getTime() < rangeStart.getTime() || utcDate.getTime() > rangeEnd.getTime()) continue;

    const occStart = utcDate.toISOString();
    const exception =
      exceptionMap.get(occKey) ??
      (adjustDst && !template.all_day
        ? legacyShiftedException(template, rule, date, occStart, exceptionMap)
        : undefined);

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
      // An anchored all-day occurrence ends at the local midnight N calendar days later,
      // not N×24 h later (a day containing a DST shift lasts 23 or 25 h).
      const occEnd = !durationMs
        ? null
        : noon && template.all_day
          ? new Date(
              new TZDate(
                noon.getFullYear(),
                noon.getMonth(),
                noon.getDate() + Math.max(1, Math.round(durationMs / 86_400_000)),
                localH,
                localM,
                localS,
                0,
                template.timezone,
              ).getTime(),
            ).toISOString()
          : new Date(utcDate.getTime() + durationMs).toISOString();
      occurrences.push({
        event: template,
        occurrence_start: occStart,
        occurrence_end: occEnd,
        is_exception: false,
      });
    }
  }

  return occurrences.sort((a, b) => a.occurrence_start.localeCompare(b.occurrence_start));
}

/** Format a UTC Date for rrule DTSTART (e.g. `20260301T090000Z`) */
function formatRRuleDate(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

/**
 * Local noon of the calendar date an instant belongs to as an occurrence of a series
 * whose wall-clock time is h:m:s. rrule repeats the template's UTC instant, so after a
 * DST shift the raw instant sits up to an hour away from the intended local time — for
 * a midnight (all-day) or near-midnight template that is the previous or next local
 * day. Shifting the instant so the intended time maps to local noon makes the date
 * unambiguous for anything within ±11 h of the intended wall-clock time.
 */
function intendedLocalNoon(utcIso: string, timezone: string, h: number, m: number, s: number): TZDate {
  const sinceMidnightMs = ((h * 60 + m) * 60 + s) * 1000;
  return new TZDate(Date.parse(utcIso) - sinceMidnightMs + 12 * 3_600_000, timezone);
}

function localDateKey(date: TZDate): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * The UTC instant of wall-clock h:m:s on the local calendar date of `day`.
 *
 * Example: template at 12:30 Belgrade (11:30 UTC in CET).
 * On a summer occurrence, 12:30 Belgrade = 10:30 UTC (CEST).
 */
function wallClockOnLocalDate(day: TZDate, timezone: string, h: number, m: number, s: number): Date {
  return new Date(new TZDate(day.getFullYear(), day.getMonth(), day.getDate(), h, m, s, 0, timezone).getTime());
}

/**
 * Exceptions saved before 2026-10-07 for timed series in negative-offset zones
 * (America/*, Etc/GMT+N). The expansion then seeded the local date with midnight UTC,
 * which in those zones is the previous local day, so every occurrence it showed — and
 * every `original_start_at` saved when the user edited or cancelled one — sat exactly
 * one local day before the real occurrence. Such an exception still belongs to the
 * real occurrence, unless its key is itself an occurrence day of the series (a daily
 * series), where it stays on the day the user saw and picked.
 */
function legacyShiftedException(
  template: CalendarEvent,
  rule: RRule | RRuleSet,
  raw: Date,
  occStart: string,
  exceptionMap: Map<string, CalendarEvent>,
): CalendarEvent | undefined {
  // Reproduce the old placement: midnight UTC of the raw instant's local date, read in
  // the zone, then set to the occurrence's wall-clock time.
  const occTz = new TZDate(raw, template.timezone);
  const wallClock = new TZDate(occStart, template.timezone);
  const legacy = new TZDate(
    new Date(Date.UTC(occTz.getFullYear(), occTz.getMonth(), occTz.getDate())),
    template.timezone,
  );
  legacy.setHours(wallClock.getHours(), wallClock.getMinutes(), wallClock.getSeconds(), 0);
  if (legacy.getTime() === wallClock.getTime()) return undefined;
  const candidate = exceptionMap.get(localDateKey(legacy));
  if (!candidate) return undefined;
  const previousRaw = raw.getTime() - 24 * 3_600_000;
  const legacyDayIsOccurrence = rule.between(new Date(previousRaw - 1), new Date(previousRaw + 1), true).length > 0;
  return legacyDayIsOccurrence ? undefined : candidate;
}
