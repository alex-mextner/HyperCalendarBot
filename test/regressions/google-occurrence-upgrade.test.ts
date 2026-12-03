import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { OAuth2Client } from 'google-auth-library';
import type { calendar_v3 } from 'googleapis';
import { migrations } from '../../src/database/migrations.ts';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../src/database/repositories/event-reminder.repository.ts';
import { GoogleCalendarRepository } from '../../src/database/repositories/google-calendar.repository.ts';
import { GoogleSyncRepository } from '../../src/database/repositories/google-sync.repository.ts';
import { NotificationLogRepository } from '../../src/database/repositories/notification-log.repository.ts';
import { NotificationPreferencesRepository } from '../../src/database/repositories/notification-preferences.repository.ts';
import { UserRepository } from '../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../src/database/schema.ts';
import type { CalendarEvent } from '../../src/database/types.ts';
import { type EventListResult, GoogleCalendarApi } from '../../src/services/google/calendar-api.ts';
import { BOT_EVENT_MARKER } from '../../src/services/google/event-mapper.ts';
import { SyncService } from '../../src/services/google/sync-service.ts';
import { ReminderMaterializer } from '../../src/services/notification/materializer.ts';
import { dbLogger, syncLogger } from '../../src/utils/logger.ts';

const USER = 701;
const OTHER = 702;
const CALENDAR = 'synthetic-primary@example.invalid';
const MONDAY = '2026-11-23T10:30:00.000Z';
const WEDNESDAY = '2026-11-25T10:30:00.000Z';
const THURSDAY = '2026-11-26T10:30:00.000Z';
const NEXT_MONDAY = '2026-11-30T10:30:00.000Z';
const TZ = 'Europe/Belgrade';

/** Only Google's transport is replaced; local ownership, transactions and sync state are real. */
class PullCalendar extends GoogleCalendarApi {
  events: calendar_v3.Schema$Event[] = [];
  master: calendar_v3.Schema$Event | null = null;
  masterError: Error | null = null;

  constructor() {
    super(new OAuth2Client());
  }

  override async listEvents(): Promise<EventListResult> {
    return { events: structuredClone(this.events), nextPageToken: null, nextSyncToken: 'after-conversion' };
  }

  override async getEvent(calendarId: string, eventId: string): Promise<calendar_v3.Schema$Event> {
    if (calendarId !== CALENDAR || eventId !== 'remote-series') throw new Error('Unexpected Google lookup');
    if (this.masterError) throw this.masterError;
    if (!this.master) throw Object.assign(new Error('Google parent no longer exists'), { code: 404 });
    return structuredClone(this.master);
  }
}

function tombstone(): calendar_v3.Schema$Event {
  return {
    id: 'remote-wednesday',
    recurringEventId: 'remote-series',
    originalStartTime: { dateTime: WEDNESDAY, timeZone: TZ },
    status: 'cancelled',
  };
}

function unrelatedRemote(): calendar_v3.Schema$Event {
  return {
    id: 'unrelated-google-event',
    summary: 'Unaffected synthetic event',
    status: 'confirmed',
    start: { dateTime: '2026-11-27T14:00:00.000Z', timeZone: TZ },
    end: { dateTime: '2026-11-27T15:00:00.000Z', timeZone: TZ },
    updated: '2026-11-23T08:01:00.300Z',
    etag: 'unrelated-version',
  };
}

describe('native occurrence review: conversion and existing reminder ownership', () => {
  let db: Database;
  let events: EventRepository;
  let reminders: EventReminderRepository;
  let preferences: NotificationPreferencesRepository;
  let calendars: GoogleCalendarRepository;
  let materializer: ReminderMaterializer;

  beforeEach(() => {
    setSystemTime(new Date('2026-11-23T08:00:00.000Z'));
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    const previous = migrations.findIndex((migration) => migration.name === '072_google_occurrence_push_attempts');
    if (previous < 0) throw new Error('The deployed predecessor schema is missing');
    runMigrations(db, migrations.slice(0, previous + 1));
    const users = new UserRepository(db);
    users.create({ telegram_id: USER, timezone: TZ });
    users.create({ telegram_id: OTHER, timezone: TZ });
    events = new EventRepository(db);
    reminders = new EventReminderRepository(db);
    preferences = new NotificationPreferencesRepository(db);
    preferences.ensureDefaults(USER);
    preferences.ensureDefaults(OTHER);
    preferences.update(USER, { default_reminder_intervals: '[30]' });
    materializer = new ReminderMaterializer(reminders, preferences);
    calendars = new GoogleCalendarRepository(db);
    calendars.upsertCalendar(USER, {
      google_calendar_id: CALENDAR,
      calendar_name: 'Synthetic owned calendar',
      is_primary: true,
      access_role: 'owner',
    });
    calendars.updateSyncToken(calendars.getCalendarByGoogleId(USER, CALENDAR)!.id, 'before-conversion');
  });

  afterEach(() => {
    db.close();
    setSystemTime();
  });

  function series(start = MONDAY): CalendarEvent {
    const event = events.create({
      user_id: USER,
      title: 'Synthetic weekly lesson',
      start_at: start,
      end_at: new Date(Date.parse(start) + 3_600_000).toISOString(),
      timezone: TZ,
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
      reminder_minutes: [30],
    });
    events.updateSyncFields(event.id, {
      google_event_id: 'remote-series',
      google_calendar_id: CALENDAR,
      sync_status: 'synced',
    });
    return events.findForSync(event.id, USER)!;
  }

  function exception(parent: CalendarEvent, original = WEDNESDAY, moved = THURSDAY, cancelled = false): CalendarEvent {
    return events.createException(parent.id, {
      user_id: USER,
      title: 'Synthetic moved lesson',
      start_at: moved,
      end_at: new Date(Date.parse(moved) + 3_600_000).toISOString(),
      timezone: TZ,
      original_start_at: original,
      is_cancelled: cancelled,
      reminder_minutes: [30],
    });
  }

  function legacyReminder(eventId: number, start: string | null, remindAt: string, sent = false): number {
    reminders.insert({
      event_id: eventId,
      user_id: USER,
      remind_at_utc: remindAt,
      interval_minutes: 30,
      interval_label: '30 minutes',
      occurrence_start: start,
      occurrence_end: start ? new Date(Date.parse(start) + 3_600_000).toISOString() : null,
    });
    const inserted = reminders.getForEvent(eventId).at(-1);
    if (!inserted) throw new Error('Legacy reminder fixture was not stored');
    if (sent) reminders.markSent(inserted.id);
    return inserted.id;
  }

  function upgrade(): void {
    runMigrations(db, migrations);
  }

  function due(from: string, until: string) {
    return reminders.getDue(from, until).map((row) => ({
      eventId: row.event_id,
      start: row.event_start_at,
      remindAt: row.remind_at_utc,
    }));
  }

  function sync(): SyncService {
    return new SyncService(db, events, new GoogleSyncRepository(db), calendars);
  }

  function token(): string | null {
    return calendars.getCalendarByGoogleId(USER, CALENDAR)!.sync_token;
  }

  test('a tombstone after an owned series becomes a single event does not stop the remaining delta', async () => {
    const parent = series();
    events.update(parent.id, USER, { recurrence_rule: null });
    events.updateSyncFields(parent.id, { sync_status: 'synced' });
    const before = events.findForSync(parent.id, USER);
    const api = new PullCalendar();
    api.events = [tombstone(), unrelatedRemote()];
    const logged = spyOn(syncLogger, 'info').mockImplementation(() => {});
    try {
      await sync().incrementalPull(api, USER, CALENDAR);
      expect(token()).toBe('after-conversion');
      expect(events.findForSync(parent.id, USER)).toEqual(before);
      expect(events.getExceptions(parent.id)).toEqual([]);
      expect(events.findByGoogleEventId(USER, CALENDAR, 'unrelated-google-event')?.title).toBe(
        'Unaffected synthetic event',
      );
      expect(logged).toHaveBeenCalledWith(expect.objectContaining({ unmatchedTombstones: 1 }), 'Google pull applied');
    } finally {
      logged.mockRestore();
    }
  });

  test('a resolved Google parent that is already nonrecurring is unmatched without importing an invented series', async () => {
    const api = new PullCalendar();
    api.master = { ...unrelatedRemote(), id: 'remote-series', recurrence: null };
    api.events = [tombstone(), unrelatedRemote()];
    await sync().incrementalPull(api, USER, CALENDAR);
    expect(token()).toBe('after-conversion');
    expect(events.findByGoogleEventId(USER, CALENDAR, 'remote-series')).toBeNull();
    expect(events.findByGoogleEventId(USER, CALENDAR, 'unrelated-google-event')?.title).toBe(
      'Unaffected synthetic event',
    );
  });

  test('an unresolved converted parent never overwrites a pending child or its original identity', async () => {
    const parent = series();
    const child = exception(parent);
    events.updateSyncFields(child.id, {
      google_event_id: 'remote-wednesday',
      google_calendar_id: CALENDAR,
      sync_status: 'pending_push',
    });
    events.update(parent.id, USER, { recurrence_rule: null });
    const before = events.findForSync(child.id, USER);
    const api = new PullCalendar();
    api.events = [tombstone(), unrelatedRemote()];
    await sync().incrementalPull(api, USER, CALENDAR);
    expect(events.findForSync(child.id, USER)).toEqual(before);
    expect(token()).toBe('after-conversion');
  });

  test("another owner's bot-marked parent cannot authorize occurrence reassignment", async () => {
    const other = events.create({
      user_id: OTHER,
      title: 'Another owner',
      start_at: MONDAY,
      timezone: TZ,
      recurrence_rule: 'RRULE:FREQ=WEEKLY',
    });
    events.updateSyncFields(other.id, {
      google_event_id: 'remote-series',
      google_calendar_id: CALENDAR,
      sync_status: 'synced',
    });
    const before = events.findForSync(other.id, OTHER);
    const api = new PullCalendar();
    api.master = {
      id: 'remote-series',
      recurrence: ['RRULE:FREQ=WEEKLY'],
      extendedProperties: { private: { [BOT_EVENT_MARKER]: String(other.id) } },
    };
    api.events = [tombstone(), unrelatedRemote()];
    await sync().incrementalPull(api, USER, CALENDAR);
    expect(events.findForSync(other.id, OTHER)).toEqual(before);
    expect(events.getExceptions(other.id)).toEqual([]);
    expect(events.findByGoogleEventId(USER, CALENDAR, 'remote-series')).toBeNull();
    expect(token()).toBe('after-conversion');
  });

  test('transient parent lookup failure retains the old token and is not classified as unmatched', async () => {
    const api = new PullCalendar();
    api.masterError = Object.assign(new Error('Synthetic Google temporary failure'), { code: 500 });
    api.events = [tombstone(), unrelatedRemote()];
    await expect(sync().incrementalPull(api, USER, CALENDAR)).rejects.toThrow('Synthetic Google temporary failure');
    expect(token()).toBe('before-conversion');
    expect(events.findByGoogleEventId(USER, CALENDAR, 'unrelated-google-event')).toBeNull();
  });

  test('conflicting native and original identities still fail closed and retain the token', async () => {
    const parent = series();
    const known = exception(parent);
    const linked = events.create({
      user_id: USER,
      title: 'Conflicting imported row',
      start_at: THURSDAY,
      timezone: TZ,
    });
    events.updateSyncFields(linked.id, {
      google_event_id: 'remote-wednesday',
      google_calendar_id: CALENDAR,
      sync_status: 'synced',
    });
    const beforeKnown = events.findForSync(known.id, USER);
    const beforeLinked = events.findForSync(linked.id, USER);
    const api = new PullCalendar();
    api.events = [tombstone(), unrelatedRemote()];
    await expect(sync().incrementalPull(api, USER, CALENDAR)).rejects.toThrow(
      'Conflicting local recurrence exception identities',
    );
    expect(token()).toBe('before-conversion');
    expect(events.findForSync(known.id, USER)).toEqual(beforeKnown);
    expect(events.findForSync(linked.id, USER)).toEqual(beforeLinked);
  });

  test('a database write failure still aborts the pull and retains the old token', async () => {
    const parent = series();
    events.update(parent.id, USER, { recurrence_rule: null });
    db.exec(`CREATE TRIGGER reject_unrelated_google_insert BEFORE INSERT ON events
      WHEN NEW.google_event_id = 'unrelated-google-event'
      BEGIN SELECT RAISE(ABORT, 'Synthetic database failure'); END`);
    const api = new PullCalendar();
    api.events = [tombstone(), unrelatedRemote()];
    await expect(sync().incrementalPull(api, USER, CALENDAR)).rejects.toThrow('Synthetic database failure');
    expect(token()).toBe('before-conversion');
    expect(events.findByGoogleEventId(USER, CALENDAR, 'unrelated-google-event')).toBeNull();
  });

  test('upgrade removes legacy original and moved template reminders while preserving sent history', () => {
    const parent = series();
    const child = exception(parent);
    const sentId = legacyReminder(parent.id, MONDAY, '2026-11-23T10:00:00.000Z', true);
    legacyReminder(parent.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    legacyReminder(parent.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    const history = reminders.getForEvent(parent.id).find((row) => row.id === sentId);
    upgrade();
    expect(due('2026-11-25T10:00:00.000Z', '2026-11-25T10:01:00.000Z')).toEqual([]);
    expect(due('2026-11-26T10:00:00.000Z', '2026-11-26T10:01:00.000Z')).toEqual([
      { eventId: child.id, start: THURSDAY, remindAt: '2026-11-26T10:00:00.000Z' },
    ]);
    expect(reminders.getForEvent(parent.id).find((row) => row.id === sentId)).toEqual(history);
    const repaired = reminders.getForEvent(child.id);
    upgrade();
    materializer.materializeUpcomingRecurringReminders(events);
    expect(reminders.getForEvent(child.id)).toEqual(repaired);
  });

  test('upgrade suppresses both old slots of a cancelled moved exception without purging history', () => {
    const parent = series();
    const child = exception(parent, WEDNESDAY, THURSDAY, true);
    legacyReminder(parent.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    legacyReminder(parent.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    const sentId = legacyReminder(child.id, THURSDAY, '2026-11-26T10:00:00.000Z', true);
    const history = reminders.getForEvent(child.id);
    upgrade();
    expect(due('2026-11-25T00:00:00.000Z', '2026-11-27T00:00:00.000Z')).toEqual([]);
    expect(reminders.getForEvent(child.id)).toEqual(history);
    expect(reminders.getForEvent(child.id)[0]?.id).toBe(sentId);
    expect(events.findForSync(child.id, USER)?.is_cancelled).toBe(1);
  });

  test('a genuine regular occurrence at the moved time retains its own reminder', () => {
    const parent = series();
    const child = exception(parent, WEDNESDAY, NEXT_MONDAY);
    legacyReminder(parent.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    const regularId = legacyReminder(parent.id, NEXT_MONDAY, '2026-11-30T10:00:00.000Z');
    const regular = reminders.getForEvent(parent.id).find((row) => row.id === regularId);
    upgrade();
    expect(due('2026-11-25T10:00:00.000Z', '2026-11-25T10:01:00.000Z')).toEqual([]);
    expect(
      due('2026-11-30T10:00:00.000Z', '2026-11-30T10:01:00.000Z')
        .map((row) => row.eventId)
        .sort(),
    ).toEqual([parent.id, child.id].sort());
    expect(reminders.getForEvent(parent.id).find((row) => row.id === regularId)).toEqual(regular);
  });

  test('an unrelated same-time event and an existing child reminder are preserved exactly', () => {
    const parent = series();
    const child = exception(parent);
    const unrelated = events.create({
      user_id: USER,
      title: 'Unrelated same-time event',
      start_at: THURSDAY,
      timezone: TZ,
    });
    legacyReminder(parent.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    legacyReminder(child.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    legacyReminder(unrelated.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    const childBefore = reminders.getForEvent(child.id);
    const unrelatedBefore = reminders.getForEvent(unrelated.id);
    upgrade();
    expect(
      due('2026-11-26T10:00:00.000Z', '2026-11-26T10:01:00.000Z')
        .map((row) => row.eventId)
        .sort(),
    ).toEqual([child.id, unrelated.id].sort());
    expect(reminders.getForEvent(child.id)).toEqual(childBefore);
    expect(reminders.getForEvent(unrelated.id)).toEqual(unrelatedBefore);
  });

  test('upgrade preserves a moved reminder that is still due in the scheduler current minute', () => {
    const parent = series();
    const child = exception(parent);
    legacyReminder(parent.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    setSystemTime(new Date('2026-11-26T10:00:30.000Z'));
    expect(due('2026-11-26T10:00:00.000Z', '2026-11-26T10:01:00.000Z')).toEqual([
      { eventId: parent.id, start: THURSDAY, remindAt: '2026-11-26T10:00:00.000Z' },
    ]);
    upgrade();
    expect(due('2026-11-26T10:00:00.000Z', '2026-11-26T10:01:00.000Z')).toEqual([
      { eventId: child.id, start: THURSDAY, remindAt: '2026-11-26T10:00:00.000Z' },
    ]);
    expect(reminders.getForEvent(child.id).every((row) => row.remind_at_utc >= '2026-11-26T10:00:00.000Z')).toBe(true);
  });

  test('a queued notification and its sent reminder receipt are not erased or claimed revoked', () => {
    const parent = series();
    exception(parent);
    const reminderId = legacyReminder(parent.id, THURSDAY, '2026-11-26T10:00:00.000Z', true);
    const logs = new NotificationLogRepository(db);
    const logId = logs.insert({
      user_id: USER,
      type: 'event_reminder',
      reference_key: `er:${reminderId}`,
      channel: 'telegram_text',
      payload: JSON.stringify({ text: 'Synthetic already-queued reminder', event_id: parent.id }),
    });
    if (logId === null) throw new Error('Queued notification fixture was not stored');
    const beforeLog = logs.getById(logId);
    const beforeReminder = reminders.getForEvent(parent.id);
    upgrade();
    expect(logs.getById(logId)).toEqual(beforeLog);
    expect(reminders.getForEvent(parent.id)).toEqual(beforeReminder);
    expect(logs.getById(logId)?.status).toBe('queued');
  });

  test('a first-occurrence exception repairs null legacy identity beyond the rolling horizon', () => {
    const first = '2026-12-09T10:30:00.000Z';
    const moved = '2026-12-10T10:30:00.000Z';
    const parent = series(first);
    const child = exception(parent, first, moved);
    legacyReminder(parent.id, null, '2026-12-09T10:00:00.000Z');
    legacyReminder(parent.id, moved, '2026-12-10T10:00:00.000Z');
    const other = events.create({
      user_id: USER,
      title: 'Unchanged future first occurrence',
      start_at: '2026-12-16T10:30:00.000Z',
      timezone: TZ,
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=WE',
    });
    const otherId = legacyReminder(other.id, null, '2026-12-16T10:00:00.000Z');
    const otherBefore = reminders.getForEvent(other.id);
    upgrade();
    expect(due('2026-12-09T10:00:00.000Z', '2026-12-09T10:01:00.000Z')).toEqual([]);
    expect(due('2026-12-10T10:00:00.000Z', '2026-12-10T10:01:00.000Z')).toEqual([
      { eventId: child.id, start: moved, remindAt: '2026-12-10T10:00:00.000Z' },
    ]);
    expect(reminders.getForEvent(other.id)).toEqual(otherBefore);
    expect(reminders.getForEvent(other.id)[0]?.id).toBe(otherId);
  });

  test('an ambiguous historical exception identity is left untouched and classified for repair', () => {
    const parent = series();
    exception(parent);
    db.query(
      `INSERT INTO events (user_id,title,start_at,end_at,timezone,parent_event_id,original_start_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(
      USER,
      'Conflicting legacy exception',
      '2026-11-27T10:30:00.000Z',
      '2026-11-27T11:30:00.000Z',
      TZ,
      parent.id,
      WEDNESDAY,
    );
    legacyReminder(parent.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    const before = reminders.getForEvent(parent.id);
    const warned = spyOn(dbLogger, 'warn').mockImplementation(() => {});
    try {
      upgrade();
      expect(reminders.getForEvent(parent.id)).toEqual(before);
      expect(warned).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: parent.id, reason: 'ambiguous_exception_identity' }),
        expect.any(String),
      );
    } finally {
      warned.mockRestore();
    }
  });

  test('malformed recurrence rules do not authorize reminder deletion or block unrelated migration work', () => {
    const parent = series();
    exception(parent);
    events.update(parent.id, USER, { recurrence_rule: 'RRULE:FREQ=INVALID' });
    legacyReminder(parent.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    const before = reminders.getForEvent(parent.id);
    const warned = spyOn(dbLogger, 'warn').mockImplementation(() => {});
    try {
      upgrade();
      expect(reminders.getForEvent(parent.id)).toEqual(before);
      expect(warned).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: parent.id, reason: 'invalid_recurrence' }),
        expect.any(String),
      );
    } finally {
      warned.mockRestore();
    }
  });

  test.each([
    { field: 'user_id', userId: OTHER, ownerType: 'user', groupId: null },
    { field: 'owner_type', userId: USER, ownerType: 'group', groupId: null },
    { field: 'group_id', userId: USER, ownerType: 'user', groupId: -900 },
  ])('historical $field mismatch never adopts a reminder into a different owner', ({ userId, ownerType, groupId }) => {
    const parent = series();
    const child = exception(parent);
    db.query('UPDATE events SET user_id = ?, owner_type = ?, group_id = ? WHERE id = ?').run(
      userId,
      ownerType,
      groupId,
      child.id,
    );
    legacyReminder(parent.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    legacyReminder(parent.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    const parentBefore = reminders.getForEvent(parent.id);
    const childBefore = events.findByIdUnfiltered(child.id);
    const warned = spyOn(dbLogger, 'warn').mockImplementation(() => {});
    try {
      upgrade();
      expect(reminders.getForEvent(parent.id)).toEqual(parentBefore);
      expect(reminders.getForEvent(child.id)).toEqual([]);
      expect(events.findByIdUnfiltered(child.id)).toEqual(childBefore);
      expect(warned).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: parent.id, reason: 'exception_owner_mismatch' }),
        expect.any(String),
      );
    } finally {
      warned.mockRestore();
    }
  });

  test('mixed unsent and already queued legacy slots never replay the sent moved reminder', () => {
    const parent = series();
    const child = exception(parent);
    legacyReminder(parent.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    const sentId = legacyReminder(parent.id, THURSDAY, '2026-11-26T10:00:00.000Z', true);
    const sent = reminders.getForEvent(parent.id).find((row) => row.id === sentId);
    upgrade();
    expect(reminders.getForEvent(parent.id)).toEqual([sent!]);
    expect(reminders.getForEvent(child.id)).toEqual([]);
    materializer.materializeUpcomingRecurringReminders(events);
    expect(reminders.getForEvent(parent.id).find((row) => row.id === sentId)).toEqual(sent);
    expect(reminders.getForEvent(child.id)).toEqual([]);
    expect(due('2026-11-26T10:00:00.000Z', '2026-11-26T10:01:00.000Z')).toEqual([]);
  });

  test('a sent real regular slot is not mistaken for the moved child delivery receipt', () => {
    const parent = series();
    const child = exception(parent, WEDNESDAY, NEXT_MONDAY);
    legacyReminder(parent.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    const regularId = legacyReminder(parent.id, NEXT_MONDAY, '2026-11-30T10:00:00.000Z', true);
    const regular = reminders.getForEvent(parent.id).find((row) => row.id === regularId);
    upgrade();
    materializer.materializeUpcomingRecurringReminders(events);
    expect(reminders.getForEvent(parent.id).find((row) => row.id === regularId)).toEqual(regular);
    expect(due('2026-11-30T10:00:00.000Z', '2026-11-30T10:01:00.000Z')).toEqual([
      { eventId: child.id, start: NEXT_MONDAY, remindAt: '2026-11-30T10:00:00.000Z' },
    ]);
  });

  test('database failure rolls back reminder adoption and does not record the migration as complete', () => {
    const parent = series();
    const child = exception(parent);
    legacyReminder(parent.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    const before = reminders.getForEvent(parent.id);
    db.exec(`CREATE TRIGGER reject_legacy_reminder_delete BEFORE DELETE ON event_reminders
      WHEN OLD.event_id = ${parent.id}
      BEGIN SELECT RAISE(ABORT, 'Synthetic reminder database failure'); END`);
    expect(upgrade).toThrow('Synthetic reminder database failure');
    expect(reminders.getForEvent(parent.id)).toEqual(before);
    expect(reminders.getForEvent(child.id)).toEqual([]);
    expect(
      db
        .query<{ name: string }, [string]>('SELECT name FROM migrations WHERE name = ?')
        .get('074_repair_legacy_occurrence_reminders'),
    ).toBeNull();
  });

  test('intraday selectors are classified instead of collapsing distinct legacy slots', () => {
    const parent = series();
    const child = exception(parent);
    events.update(parent.id, USER, { recurrence_rule: 'RRULE:FREQ=DAILY;BYHOUR=10,18' });
    legacyReminder(parent.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    const before = reminders.getForEvent(parent.id);
    const warned = spyOn(dbLogger, 'warn').mockImplementation(() => {});
    try {
      upgrade();
      expect(reminders.getForEvent(parent.id)).toEqual(before);
      expect(reminders.getForEvent(child.id)).toEqual([]);
      expect(warned).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: parent.id, reason: 'ambiguous_intraday_recurrence' }),
        expect.any(String),
      );
    } finally {
      warned.mockRestore();
    }
  });

  test('cross-child displayed and original slots stay untouched while an unrelated series is repaired', () => {
    const parent = series();
    const first = exception(parent, WEDNESDAY, NEXT_MONDAY);
    const second = exception(parent, NEXT_MONDAY, '2026-12-01T10:30:00.000Z');
    legacyReminder(parent.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    legacyReminder(parent.id, NEXT_MONDAY, '2026-11-30T10:00:00.000Z', true);
    reminders.insert({
      event_id: parent.id,
      user_id: USER,
      remind_at_utc: '2026-11-30T10:30:00.000Z',
      interval_minutes: 0,
      interval_label: 'at start',
      occurrence_start: NEXT_MONDAY,
      occurrence_end: '2026-11-30T11:30:00.000Z',
    });
    legacyReminder(first.id, NEXT_MONDAY, '2026-11-30T09:00:00.000Z', true);
    const beforeParent = reminders.getForEvent(parent.id);
    const beforeFirst = reminders.getForEvent(first.id);
    const beforeSecond = reminders.getForEvent(second.id);
    const beforeEvents = [parent, events.findForSync(first.id, USER), events.findForSync(second.id, USER)];
    const other = events.create({
      user_id: USER,
      title: 'Independent synthetic series',
      start_at: MONDAY,
      end_at: '2026-11-23T11:30:00.000Z',
      timezone: TZ,
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
      reminder_minutes: [30],
    });
    const otherChild = exception(other);
    legacyReminder(other.id, WEDNESDAY, '2026-11-25T10:00:00.000Z');
    legacyReminder(other.id, THURSDAY, '2026-11-26T10:00:00.000Z');
    const warned = spyOn(dbLogger, 'warn').mockImplementation(() => {});
    try {
      upgrade();
      expect(reminders.getForEvent(parent.id)).toEqual(beforeParent);
      expect(reminders.getForEvent(first.id)).toEqual(beforeFirst);
      expect(reminders.getForEvent(second.id)).toEqual(beforeSecond);
      expect([
        events.findForSync(parent.id, USER),
        events.findForSync(first.id, USER),
        events.findForSync(second.id, USER),
      ]).toEqual(beforeEvents);
      expect(warned).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: parent.id, reason: 'ambiguous_reminder_ownership' }),
        expect.any(String),
      );
      expect(reminders.getForEvent(other.id)).toEqual([]);
      expect(reminders.getForEvent(otherChild.id)).toMatchObject([
        { event_id: otherChild.id, remind_at_utc: '2026-11-26T10:00:00.000Z', sent: 0 },
      ]);
      materializer.materializeUpcomingRecurringReminders(events, 14);
      // Ambiguous legacy rows stay unresolved, without inventing a child delivery or a duplicate pending row.
      expect(reminders.getForEvent(first.id)).toEqual(beforeFirst);
      expect(reminders.getForEvent(second.id)).toEqual(beforeSecond);
      expect(reminders.getForEvent(otherChild.id)).toMatchObject([
        { event_id: otherChild.id, remind_at_utc: '2026-11-26T10:00:00.000Z', sent: 0 },
      ]);
      expect(
        due('2026-12-02T10:00:00.000Z', '2026-12-02T10:01:00.000Z').filter((row) => row.eventId === parent.id),
      ).toEqual([{ eventId: parent.id, start: '2026-12-02T10:30:00.000Z', remindAt: '2026-12-02T10:00:00.000Z' }]);
      expect(
        reminders.getForEvent(parent.id).filter((row) => beforeParent.some((before) => before.id === row.id)),
      ).toEqual(beforeParent);
      expect(reminders.getForEvent(first.id).find((row) => row.id === beforeFirst[0]?.id)).toEqual(beforeFirst[0]);
    } finally {
      warned.mockRestore();
    }
  });
});
