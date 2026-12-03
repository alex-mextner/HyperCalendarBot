import type { CalendarEvent, EventReminderRow } from '../../database/types.ts';
import { hasNativeOccurrenceLineage } from '../event/occurrence-identity.ts';
import { expandOccurrenceTimes, hasIntradaySelectors, legacyOccurrenceAliases } from '../event/recurrence-times.ts';

export interface LegacyReminderEntry {
  child: CalendarEvent;
  unsent: EventReminderRow[];
  sentAt: ReadonlySet<number>;
}

type LegacyReminderOwnership =
  | { reason: string; blockedChildIds: ReadonlySet<number> }
  | { entries: LegacyReminderEntry[] };

function sameOwner(template: CalendarEvent, child: CalendarEvent): boolean {
  return (
    child.parent_event_id === template.id &&
    child.user_id === template.user_id &&
    (child.owner_type ?? 'user') === (template.owner_type ?? 'user') &&
    child.group_id === template.group_id
  );
}

function reminderOriginals(
  template: CalendarEvent,
  child: CalendarEvent,
  nativeEvidence: ReadonlySet<number>,
): ReadonlySet<number> {
  const original = child.original_start_at ?? '';
  const aliases =
    hasNativeOccurrenceLineage(template) || hasNativeOccurrenceLineage(child) || nativeEvidence.size > 0
      ? []
      : legacyOccurrenceAliases(template, original);
  return new Set([original, ...aliases].map(Date.parse));
}

function identityProblem(
  template: CalendarEvent,
  exceptions: CalendarEvent[],
  originalKeys: ReadonlyMap<number, ReadonlySet<number>>,
): string | null {
  if (exceptions.some((child) => !sameOwner(template, child))) return 'exception_owner_mismatch';
  const originals = exceptions.map((child) => Date.parse(child.original_start_at ?? ''));
  if (originals.some((instant) => !Number.isFinite(instant))) return 'invalid_exception_identity';
  if (new Set(originals).size !== originals.length) return 'ambiguous_exception_identity';
  const displayed = exceptions.map((child) => Date.parse(child.start_at));
  if (displayed.some((instant) => !Number.isFinite(instant))) return 'invalid_exception_identity';
  if (new Set(displayed).size !== displayed.length) return 'ambiguous_reminder_ownership';
  const claimed = new Map<number, number>();
  for (const child of exceptions) {
    for (const instant of originalKeys.get(child.id) ?? []) {
      if (claimed.has(instant)) return 'ambiguous_reminder_ownership';
      claimed.set(instant, child.id);
    }
  }
  if (
    exceptions.some((child) => {
      const owner = claimed.get(Date.parse(child.start_at));
      return owner !== undefined && owner !== child.id;
    })
  )
    return 'ambiguous_reminder_ownership';
  if (
    originals.some((instant) => {
      const original = new Date(instant).toISOString();
      return expandOccurrenceTimes(template, original, original).length !== 1;
    })
  ) {
    return 'unresolved_exception_identity';
  }
  return null;
}

function regularAt(template: CalendarEvent, originals: ReadonlySet<number>, instant: string): boolean {
  if (originals.has(Date.parse(instant))) return false;
  return expandOccurrenceTimes(template, instant, instant).length === 1;
}

function entryForChild(
  template: CalendarEvent,
  child: CalendarEvent,
  originals: ReadonlySet<number>,
  reminders: EventReminderRow[],
  originalKeys: ReadonlySet<number>,
): LegacyReminderEntry {
  const displayed = Date.parse(child.start_at);
  const displayedBelongsToChild = !regularAt(template, originals, child.start_at);
  const owned = reminders.filter((row) => row.event_id === template.id && row.user_id === template.user_id);
  const rowStart = (row: EventReminderRow) => Date.parse(row.occurrence_start ?? template.start_at);
  const unsent = owned.filter(
    (row) =>
      row.sent === 0 && (originalKeys.has(rowStart(row)) || (displayedBelongsToChild && rowStart(row) === displayed)),
  );
  const sentAt = new Set(
    owned
      .filter((row) => row.sent === 1 && displayedBelongsToChild && rowStart(row) === displayed)
      .map((row) => Date.parse(row.remind_at_utc))
      .filter(Number.isFinite),
  );
  return { child, unsent, sentAt };
}

function unprovedOwnership(
  reason: string,
  template: CalendarEvent,
  exceptions: CalendarEvent[],
  reminders: EventReminderRow[],
  originalKeys?: ReadonlyMap<number, ReadonlySet<number>>,
): LegacyReminderOwnership {
  const legacyStarts = new Set(
    reminders
      .filter((row) => row.event_id === template.id)
      .map((row) => Date.parse(row.occurrence_start ?? template.start_at)),
  );
  const blockedChildIds = new Set(
    exceptions
      .filter(
        (child) =>
          legacyStarts.has(Date.parse(child.original_start_at ?? '')) ||
          legacyStarts.has(Date.parse(child.start_at)) ||
          [...(originalKeys?.get(child.id) ?? [])].some((instant) => legacyStarts.has(instant)),
      )
      .map((child) => child.id),
  );
  return { reason, blockedChildIds };
}

/** Pure ownership proof shared by startup repair and later reminder replay; no dates or identities are rewritten. */
export function legacyReminderOwnership(
  template: CalendarEvent,
  exceptions: CalendarEvent[],
  reminders: EventReminderRow[],
  nativeEvidence: ReadonlySet<number> = new Set(),
): LegacyReminderOwnership {
  if (!template.recurrence_rule) return unprovedOwnership('invalid_recurrence', template, exceptions, reminders);
  if (hasIntradaySelectors(template.recurrence_rule)) {
    return unprovedOwnership('ambiguous_intraday_recurrence', template, exceptions, reminders);
  }
  // Only parsing/expansion is caught. Database and materialization errors belong to the caller's transaction.
  try {
    const originalKeys = new Map(
      exceptions.map((child) => [child.id, reminderOriginals(template, child, nativeEvidence)]),
    );
    const reason = identityProblem(template, exceptions, originalKeys);
    if (reason) return unprovedOwnership(reason, template, exceptions, reminders, originalKeys);
    const originals = new Set(exceptions.map((child) => Date.parse(child.original_start_at ?? '')));
    return {
      entries: exceptions.map((child) =>
        entryForChild(template, child, originals, reminders, originalKeys.get(child.id) ?? new Set()),
      ),
    };
  } catch {
    return unprovedOwnership('invalid_recurrence', template, exceptions, reminders);
  }
}
