import type { Database } from 'bun:sqlite';
import {
  type LegacyReminderEntry,
  legacyReminderOwnership,
} from '../services/notification/legacy-reminder-ownership.ts';
import { ReminderMaterializer } from '../services/notification/materializer.ts';
import { dbLogger } from '../utils/logger.ts';
import { EventRepository } from './repositories/event.repository.ts';
import { EventReminderRepository } from './repositories/event-reminder.repository.ts';
import { NotificationPreferencesRepository } from './repositories/notification-preferences.repository.ts';

interface RepairContext {
  db: Database;
  materializer: ReminderMaterializer;
  notBefore: number;
}

function repairEntry(ctx: RepairContext, { child, unsent, sentAt }: LegacyReminderEntry): number {
  if (!unsent.length) return 0;
  const inserted = child.is_cancelled
    ? 0
    : ctx.materializer.materializeForOccurrence(
        child.id,
        child.start_at,
        child.user_id,
        child.reminder_overrides,
        child.all_day,
        child.timezone,
        child.end_at,
        { notBefore: ctx.notBefore, alreadyScheduledAt: sentAt },
      );
  const remove = ctx.db.query<{ id: number }, [number, number, number]>(
    'DELETE FROM event_reminders WHERE id = ? AND event_id = ? AND user_id = ? AND sent = 0 RETURNING id',
  );
  for (const row of unsent) {
    if (!remove.get(row.id, row.event_id, child.user_id)) {
      throw new Error('Legacy reminder ownership changed during migration');
    }
  }
  return inserted;
}

/** Called by a normal migration transaction before notification scheduling starts. */
export function repairLegacyOccurrenceReminders(db: Database): void {
  const events = new EventRepository(db);
  const reminders = new EventReminderRepository(db);
  const materializer = new ReminderMaterializer(reminders, new NotificationPreferencesRepository(db));
  // getDue/scheduler accepts the entire current UTC minute, including its already elapsed seconds.
  const notBefore = Math.floor(Date.now() / 60_000) * 60_000;
  let removed = 0;
  let inserted = 0;
  let skipped = 0;

  for (const template of events.getAllRecurringTemplates()) {
    const existing = reminders.getForEvent(template.id);
    if (!existing.some((row) => row.sent === 0)) continue;
    const ownership = legacyReminderOwnership(
      template,
      events.getExceptions(template.id),
      existing,
      events.getOccurrenceNativeEvidence(template.id),
    );
    if ('reason' in ownership) {
      skipped++;
      dbLogger.warn(
        { eventId: template.id, reason: ownership.reason },
        'Legacy occurrence reminder ownership needs explicit reconciliation',
      );
      continue;
    }
    for (const entry of ownership.entries) {
      inserted += repairEntry({ db, materializer, notBefore }, entry);
      removed += entry.unsent.length;
    }
  }
  dbLogger.info({ removed, inserted, skipped }, 'Legacy occurrence reminders reconciled');
}
