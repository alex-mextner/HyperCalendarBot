import type { CalendarEvent, EventOccurrence } from '../../database/types.ts';
import { eventTimestampSchema } from '../../utils/event-timestamps.ts';
import { expandOccurrenceTimes, hasIntradaySelectors, historicalOccurrenceSlots } from './recurrence-times.ts';

interface ExceptionIdentity {
  event: CalendarEvent;
  canonical: string | null;
  candidates: string[];
  legacy: boolean;
  reason: string | null;
}

export interface ResolvedOccurrenceIdentity {
  occurrence: EventOccurrence;
  originalStartAt: string;
  canonicalStartAt: string;
  legacy: boolean;
}

function blocked(event: CalendarEvent, reason: string, candidates: string[]): ExceptionIdentity {
  return { event, canonical: null, candidates, legacy: false, reason };
}

function sameOwner(template: CalendarEvent, child: CalendarEvent): boolean {
  return (
    child.parent_event_id === template.id &&
    child.user_id === template.user_id &&
    (child.owner_type ?? 'user') === (template.owner_type ?? 'user') &&
    child.group_id === template.group_id
  );
}

export function hasNativeOccurrenceLineage(event: CalendarEvent): boolean {
  return !!(event.google_event_id || event.google_calendar_id || event.google_etag || event.last_synced_at);
}

function classifyException(
  template: CalendarEvent,
  event: CalendarEvent,
  nativeEvidence: ReadonlySet<number>,
): ExceptionIdentity {
  const instant = Date.parse(event.original_start_at ?? '');
  if (!Number.isFinite(instant)) return blocked(event, 'invalid_original', []);
  const original = new Date(instant).toISOString();
  if (!sameOwner(template, event)) return blocked(event, 'exception_owner_mismatch', [original]);
  if (template.recurrence_rule && hasIntradaySelectors(template.recurrence_rule)) {
    return blocked(event, 'unsupported_occurrence_rule', [original]);
  }
  const count = expandOccurrenceTimes(template, original, original).length;
  // A real current slot always retains its own identity, including daily and authoritative Google originals.
  if (count === 1) return { event, canonical: original, candidates: [original], legacy: false, reason: null };
  if (count > 1) return blocked(event, 'ambiguous_raw_slots', [original]);
  const matches = historicalOccurrenceSlots(template, original).filter((slot) => slot.aliases.includes(original));
  const candidates = [...new Set(matches.map((slot) => slot.canonical))];
  const match = matches[0];
  if (matches.length !== 1 || !match) return blocked(event, 'unresolved_legacy_identity', candidates);
  if (expandOccurrenceTimes(template, match.canonical, match.canonical).length !== 1) {
    return blocked(event, 'ambiguous_raw_slots', candidates);
  }
  if (hasNativeOccurrenceLineage(template) || hasNativeOccurrenceLineage(event) || nativeEvidence.size > 0) {
    return blocked(event, 'native_original_unverified', candidates);
  }
  return { event, canonical: match.canonical, candidates, legacy: true, reason: null };
}

/** Pure shared classification: no writes, date-only aliasing, or reassignment of an already valid original. */
export function classifyExceptionIdentities(
  template: CalendarEvent,
  exceptions: CalendarEvent[],
  nativeEvidence: ReadonlySet<number> = new Set(),
): ExceptionIdentity[] {
  const classified = exceptions.map((event) => {
    try {
      return classifyException(template, event, nativeEvidence);
    } catch {
      return blocked(event, 'invalid_recurrence', []);
    }
  });
  const claims = new Map<string, number>();
  for (const entry of classified) {
    for (const candidate of entry.candidates) claims.set(candidate, (claims.get(candidate) ?? 0) + 1);
  }
  return classified.map((entry) =>
    entry.candidates.some((candidate) => (claims.get(candidate) ?? 0) > 1)
      ? blocked(entry.event, 'conflicting_exception_identity', entry.candidates)
      : entry,
  );
}

function resolvedException(entry: ExceptionIdentity, includeCancelled: boolean): ResolvedOccurrenceIdentity | null {
  if (entry.reason || !entry.canonical || !entry.event.original_start_at) return null;
  if (entry.event.is_cancelled && !includeCancelled) return null;
  return {
    occurrence: {
      event: entry.event,
      occurrence_start: entry.event.start_at,
      occurrence_end: entry.event.end_at,
      is_exception: true,
    },
    originalStartAt: entry.event.original_start_at,
    canonicalStartAt: entry.canonical,
    legacy: entry.legacy,
  };
}

function generatedOccurrence(template: CalendarEvent, original: string): ResolvedOccurrenceIdentity | null {
  if (expandOccurrenceTimes(template, original, original).length !== 1) return null;
  const duration = template.end_at ? Date.parse(template.end_at) - Date.parse(template.start_at) : 0;
  return {
    occurrence: {
      event: template,
      occurrence_start: original,
      occurrence_end: duration ? new Date(Date.parse(original) + duration).toISOString() : null,
      is_exception: false,
    },
    originalStartAt: original,
    canonicalStartAt: original,
    legacy: false,
  };
}

function requestMatches(
  template: CalendarEvent,
  classified: ExceptionIdentity[],
  original: string,
  nativeEvidence: ReadonlySet<number>,
): ExceptionIdentity[] {
  const instant = Date.parse(original);
  const direct = classified.filter(
    (entry) => Date.parse(entry.event.original_start_at ?? '') === instant || entry.candidates.includes(original),
  );
  if (direct.length || expandOccurrenceTimes(template, original, original).length !== 0) return direct;
  if (hasNativeOccurrenceLineage(template) || nativeEvidence.size > 0) return [];
  const aliases = historicalOccurrenceSlots(template, original).filter((slot) => slot.aliases.includes(original));
  const alias = aliases[0];
  if (aliases.length !== 1 || !alias) return [];
  // A stale request may refer to an already repaired child. It cannot create a new child from an invalid slot.
  return classified.filter(
    (entry) => !entry.legacy && !hasNativeOccurrenceLineage(entry.event) && entry.candidates.includes(alias.canonical),
  );
}

export function resolveOccurrenceIdentity(
  template: CalendarEvent,
  exceptions: CalendarEvent[],
  originalStartAt: string,
  includeCancelled = false,
  nativeEvidence: ReadonlySet<number> = new Set(),
): ResolvedOccurrenceIdentity | null {
  if (
    !template.recurrence_rule ||
    hasIntradaySelectors(template.recurrence_rule) ||
    !eventTimestampSchema.safeParse(originalStartAt).success
  )
    return null;
  if (!template.all_day && !originalStartAt.includes('T')) return null;
  const instant = Date.parse(originalStartAt);
  if (!Number.isFinite(instant)) return null;
  const original = new Date(instant).toISOString();
  try {
    const matches = requestMatches(
      template,
      classifyExceptionIdentities(template, exceptions, nativeEvidence),
      original,
      nativeEvidence,
    );
    if (matches.length > 1) return null;
    const existing = matches[0];
    return existing ? resolvedException(existing, includeCancelled) : generatedOccurrence(template, original);
  } catch {
    return null;
  }
}
