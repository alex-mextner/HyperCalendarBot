import { TZDate } from '@date-fns/tz';
import type { CalendarEvent, EventOccurrence } from '../../database/types.ts';
import { logger } from '../../utils/logger.ts';
import { classifyExceptionIdentities } from './occurrence-identity.ts';
import { expandOccurrenceTimes } from './recurrence-times.ts';

const recurrenceLogger = logger.child({ module: 'recurrence' });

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
  // For timed events with a timezone, extract the template's local time
  // so we can reconstruct the correct UTC for each occurrence's DST offset.
  const adjustDst = !template.all_day && !!template.timezone;

  const durationMs = template.end_at ? new Date(template.end_at).getTime() - dtstart.getTime() : 0;
  const exceptionMap = buildExceptionMap(template, exceptions, adjustDst, template.timezone);

  const utcDates = expandOccurrenceTimes(template, rangeStartUtc, rangeEndUtc);

  const occurrences: EventOccurrence[] = [];
  for (const utcDate of utcDates) {
    const occStart = utcDate.toISOString();
    const occKey = adjustDst ? toLocalDateKey(occStart, template.timezone) : occStart;
    const occurrence = buildOccurrence(template, exceptionMap.get(occKey), utcDate, durationMs);
    if (occurrence) occurrences.push(occurrence);
  }

  // A move can enter the requested window from an original instant outside it.
  const seen = new Set(occurrences.filter((occ) => occ.is_exception).map((occ) => occ.event.id));
  for (const exception of exceptions) {
    if (exception.is_cancelled || seen.has(exception.id)) continue;
    occurrences.push({
      event: exception,
      occurrence_start: exception.start_at,
      occurrence_end: exception.end_at,
      is_exception: true,
    });
  }
  const from = Date.parse(rangeStartUtc);
  const to = Date.parse(rangeEndUtc);
  return occurrences
    .filter((occ) => Date.parse(occ.occurrence_start) >= from && Date.parse(occ.occurrence_start) <= to)
    .sort((a, b) => a.occurrence_start.localeCompare(b.occurrence_start));
}

/**
 * Match exceptions by local calendar date when adjusting for DST — handles both
 * old exceptions (stored with pre-DST UTC) and new ones (stored with post-DST UTC).
 */
function buildExceptionMap(
  template: CalendarEvent,
  exceptions: CalendarEvent[],
  adjustDst: boolean,
  timezone: string,
): Map<string, CalendarEvent> {
  const exceptionMap = new Map<string, CalendarEvent>();
  const canonicalById = new Map<number, string>();
  for (const identity of classifyExceptionIdentities(template, exceptions)) {
    if (identity.canonical) canonicalById.set(identity.event.id, identity.canonical);
  }
  for (const exc of exceptions) {
    const original = canonicalById.get(exc.id) ?? exc.original_start_at;
    if (!original) continue;
    const key = adjustDst ? toLocalDateKey(original, timezone) : new Date(original).toISOString();
    exceptionMap.set(key, exc);
  }
  return exceptionMap;
}

/** Build the occurrence for one expanded date; null when the matching exception cancels it */
function buildOccurrence(
  template: CalendarEvent,
  exception: CalendarEvent | undefined,
  utcDate: Date,
  durationMs: number,
): EventOccurrence | null {
  if (!exception) {
    return {
      event: template,
      occurrence_start: utcDate.toISOString(),
      occurrence_end: durationMs ? new Date(utcDate.getTime() + durationMs).toISOString() : null,
      is_exception: false,
    };
  }
  if (exception.is_cancelled) return null;
  const occEnd =
    exception.end_at ??
    (durationMs ? new Date(new Date(exception.start_at).getTime() + durationMs).toISOString() : null);
  return {
    event: exception,
    occurrence_start: exception.start_at,
    occurrence_end: occEnd,
    is_exception: true,
  };
}

/** Extract local calendar date string (YYYY-MM-DD) from a UTC ISO timestamp */
function toLocalDateKey(utcIso: string, timezone: string): string {
  const tz = new TZDate(new Date(utcIso), timezone);
  return `${tz.getFullYear()}-${String(tz.getMonth() + 1).padStart(2, '0')}-${String(tz.getDate()).padStart(2, '0')}`;
}
