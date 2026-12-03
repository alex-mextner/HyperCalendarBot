import type { Database } from 'bun:sqlite';
import { classifyExceptionIdentities } from '../services/event/occurrence-identity.ts';
import { dbLogger } from '../utils/logger.ts';
import type { CalendarEvent } from './types.ts';

/** Even cleared event columns cannot erase evidence of an attempted native occurrence write. */
export function occurrenceNativeEvidence(db: Database, parentId: number): ReadonlySet<number> {
  const rows = db
    .query<{ event_id: number }, [number, number]>(
      `SELECT event_id FROM google_occurrence_push_attempts
     WHERE parent_event_id = ? OR event_id IN (SELECT id FROM events WHERE parent_event_id = ?)`,
    )
    .all(parentId, parentId);
  return new Set(rows.map((row) => row.event_id));
}

/** Caller holds the immediate transaction and has proved this local historical encoding uniquely. */
export function canonicalizeLegacyOccurrence(
  db: Database,
  template: CalendarEvent,
  child: CalendarEvent,
  canonical: string,
): void {
  const updated = db
    .query<{ id: number }, [string, number, number, number, string | null]>(
      `UPDATE events SET original_start_at = ?
     WHERE id = ? AND parent_event_id = ? AND user_id = ? AND original_start_at IS ?
       AND is_deleted = 0 AND google_event_id IS NULL AND google_calendar_id IS NULL
       AND google_etag IS NULL AND last_synced_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM google_occurrence_push_attempts a
                       WHERE a.event_id = events.id OR a.parent_event_id = events.parent_event_id)
     RETURNING id`,
    )
    .all(canonical, child.id, template.id, template.user_id, child.original_start_at);
  if (updated.length !== 1) throw new Error('Legacy occurrence identity changed during repair');
}

/** Normal additive migration; no Google originals, display times, delivery history or attempt rows are rewritten. */
export function repairLegacyOccurrenceIdentities(db: Database): void {
  const templates = db
    .query<CalendarEvent, []>(
      'SELECT * FROM events WHERE recurrence_rule IS NOT NULL AND parent_event_id IS NULL AND is_deleted = 0',
    )
    .all();
  const children = db.query<CalendarEvent, [number]>(
    'SELECT * FROM events WHERE parent_event_id = ? AND is_deleted = 0',
  );
  let repaired = 0;
  let skipped = 0;
  for (const template of templates) {
    const classified = classifyExceptionIdentities(
      template,
      children.all(template.id),
      occurrenceNativeEvidence(db, template.id),
    );
    for (const identity of classified) {
      if (identity.reason) {
        skipped++;
        dbLogger.warn(
          { eventId: identity.event.id, parentId: template.id, reason: identity.reason },
          'Legacy occurrence identity needs explicit reconciliation',
        );
      } else if (identity.legacy && identity.canonical) {
        canonicalizeLegacyOccurrence(db, template, identity.event, identity.canonical);
        repaired++;
      }
    }
  }
  dbLogger.info({ repaired, skipped }, 'Legacy occurrence identities reconciled');
}
