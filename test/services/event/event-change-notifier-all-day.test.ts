import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Queue } from 'bullmq';
import { migrations } from '../../../src/database/migrations.ts';
import { EditProposalRepository } from '../../../src/database/repositories/edit-proposal.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../../src/database/repositories/event-reminder.repository.ts';
import { InvitationRepository } from '../../../src/database/repositories/invitation.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { ParticipantRepository } from '../../../src/database/repositories/participant.repository.ts';
import { ParticipantGoogleSyncRepository } from '../../../src/database/repositories/participant-google-sync.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { CalendarEvent } from '../../../src/database/types.ts';
import { EventChangeNotifier } from '../../../src/services/event/event-change-notifier.ts';
import type { GoogleSyncJobData } from '../../../src/services/google/sync-queue.ts';
import { ReminderMaterializer } from '../../../src/services/notification/materializer.ts';

const OWNER = 100;
const BEFORE_RULE = 'RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3';
const AFTER_RULE = 'RRULE:FREQ=DAILY;INTERVAL=2;COUNT=4';

function makeSyncQueue(overrides: Partial<Queue<GoogleSyncJobData>> = {}): Queue<GoogleSyncJobData> {
  return { add: async () => {}, ...overrides } as unknown as Queue<GoogleSyncJobData>;
}

describe('Google rebuild preserves the current all-day occurrence', () => {
  let db: Database;
  let events: EventRepository;
  let reminders: EventReminderRepository;
  let materializer: ReminderMaterializer;
  let notifier: EventChangeNotifier;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, migrations);
    db.run('INSERT INTO users (telegram_id) VALUES (?)', [OWNER]);
    events = new EventRepository(db);
    reminders = new EventReminderRepository(db);
    materializer = new ReminderMaterializer(reminders, new NotificationPreferencesRepository(db));
    notifier = new EventChangeNotifier({
      eventRepo: events,
      participantRepo: new ParticipantRepository(db),
      editProposalRepo: new EditProposalRepository(db),
      participantSyncRepo: new ParticipantGoogleSyncRepository(db),
      invitationRepo: new InvitationRepository(db),
      materializer,
      syncQueue: makeSyncQueue(),
      notifyUser: async () => {},
      editMessage: async () => {},
      getUserLang: () => 'en',
    });
  });

  afterEach(() => {
    setSystemTime();
    db.close();
  });

  function series(startAt: string, timezone: string, allDay = true): CalendarEvent {
    const event = events.create({
      user_id: OWNER,
      title: 'Synthetic recurring reminder',
      start_at: startAt,
      timezone,
      all_day: allDay,
      recurrence_rule: BEFORE_RULE,
    });
    materializer.materializeForOccurrence(event.id, event.start_at, OWNER, null, event.all_day, event.timezone);
    return event;
  }

  async function rebuild(event: CalendarEvent): Promise<void> {
    const updated = events.update(event.id, OWNER, { recurrence_rule: AFTER_RULE })!;
    await notifier.onEventChanged({
      event: updated,
      changes: [{ field: 'recurrence_rule', oldValue: BEFORE_RULE, newValue: AFTER_RULE }],
      source: 'google_sync',
    });
  }

  test.each([
    ['UTC', '2026-12-04T08:00:00Z', '2026-12-04T00:00:00.000Z', '2026-12-04T09:00:00.000Z'],
    ['UTC', '2026-12-04T08:00:00Z', '2026-12-04', '2026-12-04T09:00:00.000Z'],
    ['America/Los_Angeles', '2026-12-04T16:00:00Z', '2026-12-04T00:00:00.000Z', '2026-12-04T17:00:00.000Z'],
    ['America/Los_Angeles', '2026-12-04T16:00:00Z', '2026-12-04', '2026-12-04T17:00:00.000Z'],
    ['America/Los_Angeles', '2026-12-04T16:00:00Z', '2026-12-04T08:00:00.000Z', '2026-12-04T17:00:00.000Z'],
    ['Pacific/Auckland', '2026-12-03T19:00:00Z', '2026-12-04T00:00:00.000Z', '2026-12-03T20:00:00.000Z'],
    ['Europe/Belgrade', '2026-03-29T06:00:00Z', '2026-03-29T00:00:00.000Z', '2026-03-29T07:00:00.000Z'],
    ['Europe/Belgrade', '2026-03-29T06:00:00Z', '2026-03-28T23:00:00.000Z', '2026-03-29T07:00:00.000Z'],
    ['Europe/Belgrade', '2026-10-25T07:00:00Z', '2026-10-25T00:00:00.000Z', '2026-10-25T08:00:00.000Z'],
    ['America/New_York', '2026-03-08T12:00:00Z', '2026-03-08T00:00:00.000Z', '2026-03-08T13:00:00.000Z'],
    ['America/New_York', '2026-11-01T13:00:00Z', '2026-11-01T00:00:00.000Z', '2026-11-01T14:00:00.000Z'],
  ])('keeps the current day future 09:00 in %s at %s', async (timezone, now, startAt, remindAt) => {
    setSystemTime(new Date(now));
    const event = series(startAt, timezone);
    expect(reminders.getForEvent(event.id).map((row) => row.remind_at_utc)).toEqual([remindAt]);

    await rebuild(event);
    await rebuild(event);

    const today = reminders.getForEvent(event.id).filter((row) => row.remind_at_utc === remindAt);
    expect(today).toHaveLength(1);
    expect(today[0]?.occurrence_start).toBe(new Date(event.start_at).toISOString());
    expect(today[0]?.interval_label).toBe('day of');
  });

  test.each([
    ['UTC', '2026-12-04T08:00:00Z', '2026-12-04T09:01:00Z'],
    ['America/Los_Angeles', '2026-12-04T16:00:00Z', '2026-12-04T17:01:00Z'],
    ['America/Los_Angeles', '2026-12-04T16:00:00Z', '2026-12-05T04:30:00Z'],
  ])('does not restore a spent morning reminder in %s at %s -> %s', async (timezone, before, after) => {
    setSystemTime(new Date(before));
    const event = series('2026-12-04T00:00:00.000Z', timezone);
    expect(reminders.getForEvent(event.id)).toHaveLength(1);
    setSystemTime(new Date(after));

    await rebuild(event);

    const rows = reminders.getForEvent(event.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => Date.parse(row.remind_at_utc) >= Date.now())).toBe(true);
    expect(rows.some((row) => row.occurrence_start === event.start_at)).toBe(false);
  });

  test('does not recreate the current day reminder for a cancelled occurrence', async () => {
    setSystemTime(new Date('2026-12-04T08:00:00Z'));
    const event = series('2026-12-04T00:00:00.000Z', 'UTC');
    expect(reminders.getForEvent(event.id)).toHaveLength(1);
    events.createException(event.id, {
      user_id: OWNER,
      title: event.title,
      start_at: event.start_at,
      original_start_at: event.start_at,
      timezone: event.timezone,
      all_day: true,
      is_cancelled: true,
    });

    await rebuild(event);

    const rows = reminders.getForEvent(event.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((row) => row.occurrence_start === event.start_at)).toBe(false);
    expect(rows.some((row) => row.remind_at_utc === '2026-12-04T09:00:00.000Z')).toBe(false);
  });

  test.each([
    ['America/Los_Angeles', '2026-12-04T16:00:00Z', '2026-12-04T00:00:00.000Z', '2026-12-04T17:00:00.000Z'],
    ['Europe/Belgrade', '2026-12-04T07:00:00Z', '2026-12-03T23:00:00.000Z', '2026-12-04T08:00:00.000Z'],
  ])('nonrecurring reminders use the same calendar date in %s', (timezone, now, startAt, remindAt) => {
    setSystemTime(new Date(now));
    const event = events.create({
      user_id: OWNER,
      title: 'Synthetic one-day reminder',
      start_at: startAt,
      timezone,
      all_day: true,
    });

    materializer.materialize({ ...event, user_timezone: timezone }, OWNER);

    expect(reminders.getForEvent(event.id).map((row) => row.remind_at_utc)).toEqual([remindAt]);
  });

  test('keeps the existing instant boundary for timed series', async () => {
    setSystemTime(new Date('2026-12-04T08:00:00Z'));
    const event = series('2026-12-04T07:00:00.000Z', 'UTC', false);
    expect(reminders.getForEvent(event.id)).toHaveLength(0);

    await rebuild(event);

    const rows = reminders.getForEvent(event.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => Date.parse(row.occurrence_start!) > Date.now())).toBe(true);
    expect(rows.some((row) => row.remind_at_utc === '2026-12-06T06:30:00.000Z')).toBe(true);
  });
});
