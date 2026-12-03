import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { migrations } from '../../src/database/migrations.ts';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../src/database/repositories/event-reminder.repository.ts';
import { GoogleSyncRepository } from '../../src/database/repositories/google-sync.repository.ts';
import { NotificationLogRepository } from '../../src/database/repositories/notification-log.repository.ts';
import { NotificationPreferencesRepository } from '../../src/database/repositories/notification-preferences.repository.ts';
import { UserRepository } from '../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../src/database/schema.ts';
import type { CalendarEvent } from '../../src/database/types.ts';
import { EventService } from '../../src/services/event/event-service.ts';
import * as recurrenceTimes from '../../src/services/event/recurrence-times.ts';
import { ReminderMaterializer } from '../../src/services/notification/materializer.ts';
import { dbLogger } from '../../src/utils/logger.ts';

const OWNER = 791;
const OTHER = 792;
const CALENDAR = 'synthetic-owner@example.invalid';
const BELGRADE_CANONICAL = '2026-03-30T10:30:00.000Z';
const BELGRADE_OLD = '2026-03-30T11:30:00.000Z';

interface LegacyScenario {
  name: string;
  first: string;
  timezone: string;
  rule: string;
  canonical: string;
  storedOriginal: string;
  oldMove: string;
  newMove: string;
  future: string;
  from: string;
  through: string;
}

const legacyScenarios: LegacyScenario[] = [
  {
    name: 'same-day pre-DST original',
    first: '2026-01-05T11:30:00.000Z',
    timezone: 'Europe/Belgrade',
    rule: 'RRULE:FREQ=WEEKLY;BYDAY=MO',
    canonical: BELGRADE_CANONICAL,
    storedOriginal: BELGRADE_OLD,
    oldMove: '2026-03-31T10:30:00.000Z',
    newMove: '2026-04-02T10:30:00.000Z',
    future: '2026-04-06T10:30:00.000Z',
    from: '2026-03-30T00:00:00.000Z',
    through: '2026-04-06T23:59:59.000Z',
  },
  {
    name: 'proven previous-local-day weekly original',
    first: '2026-11-25T20:00:00.000Z',
    timezone: 'America/New_York',
    rule: 'RRULE:FREQ=WEEKLY;BYDAY=WE',
    canonical: '2026-11-25T20:00:00.000Z',
    storedOriginal: '2026-11-24T20:00:00.000Z',
    oldMove: '2026-11-26T20:00:00.000Z',
    newMove: '2026-11-27T20:00:00.000Z',
    future: '2026-12-02T20:00:00.000Z',
    from: '2026-11-24T00:00:00.000Z',
    through: '2026-12-02T23:59:59.000Z',
  },
];

describe('legacy occurrence identity through the real service and repository', () => {
  let db: Database;
  let repo: EventRepository;
  let service: EventService;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    const previous = migrations.findIndex((migration) => migration.name === '072_google_occurrence_push_attempts');
    if (previous < 0) throw new Error('The predecessor migration is missing');
    runMigrations(db, migrations.slice(0, previous + 1));
    const users = new UserRepository(db);
    users.create({ telegram_id: OWNER, timezone: 'Europe/Belgrade' });
    users.create({ telegram_id: OTHER, timezone: 'Europe/Belgrade' });
    repo = new EventRepository(db);
    service = new EventService({ eventRepo: repo });
  });

  afterEach(() => {
    db.close();
    setSystemTime();
  });

  function series(
    first = '2026-01-05T11:30:00.000Z',
    timezone = 'Europe/Belgrade',
    rule = 'RRULE:FREQ=WEEKLY;BYDAY=MO',
  ): CalendarEvent {
    return repo.create({
      user_id: OWNER,
      title: 'Synthetic legacy lesson',
      start_at: first,
      end_at: new Date(Date.parse(first) + 3_600_000).toISOString(),
      timezone,
      recurrence_rule: rule,
    });
  }

  function child(parent: CalendarEvent, original: string, moved: string): CalendarEvent {
    return repo.createException(parent.id, {
      user_id: OWNER,
      title: 'Synthetic moved lesson',
      start_at: moved,
      end_at: new Date(Date.parse(moved) + 3_600_000).toISOString(),
      timezone: parent.timezone,
      original_start_at: original,
    });
  }

  function identities(parentId: number) {
    return repo
      .getExceptions(parentId)
      .map((event) => event.id)
      .sort((a, b) => a - b);
  }

  function reminder(parent: CalendarEvent, original: string, minutes = 30, sent = false): number {
    const reminders = new EventReminderRepository(db);
    reminders.insert({
      event_id: parent.id,
      user_id: OWNER,
      remind_at_utc: new Date(Date.parse(original) - minutes * 60_000).toISOString(),
      interval_minutes: minutes,
      interval_label: 'synthetic interval',
      occurrence_start: original,
    });
    const row = reminders.getForEvent(parent.id).at(-1);
    if (!row) throw new Error('Reminder fixture was not stored');
    if (sent) reminders.markSent(row.id);
    return row.id;
  }

  function nativeIdentity(event: CalendarEvent | null) {
    return (
      event && {
        id: event.id,
        parent: event.parent_event_id,
        original: event.original_start_at,
        nativeId: event.google_event_id,
        calendar: event.google_calendar_id,
        etag: event.google_etag,
      }
    );
  }

  for (const scenario of legacyScenarios) {
    test(`${scenario.name}: canonical lookup, two updates and cancellation keep one existing child`, () => {
      const parent = series(scenario.first, scenario.timezone, scenario.rule);
      const legacy = child(parent, scenario.storedOriginal, scenario.oldMove);
      const reminders = new EventReminderRepository(db);
      reminder(parent, scenario.storedOriginal);
      reminder(parent, scenario.canonical);
      reminder(parent, scenario.future);
      const sentId = reminder(parent, scenario.storedOriginal, 0, true);
      const retained = reminders
        .getForEvent(parent.id)
        .filter((row) => row.id === sentId || row.occurrence_start === scenario.future);
      const beforeIds = identities(parent.id);
      const lookup = service.getOccurrence(parent.id, scenario.canonical, OWNER);
      const first = service.updateOccurrence(parent.id, scenario.canonical, OWNER, {
        start_at: scenario.newMove,
      });
      const afterFirst = identities(parent.id);
      const repeated = service.updateOccurrence(parent.id, scenario.canonical, OWNER, {
        start_at: scenario.newMove,
      });
      const afterRepeated = identities(parent.id);
      const movedStarts = service
        .getEventsInRange(OWNER, scenario.from, scenario.through)
        .map((occurrence) => occurrence.occurrence_start);
      const cancelled = service.cancelOccurrence(parent.id, OWNER, scenario.canonical);
      const afterCancel = identities(parent.id);
      const remainingStarts = service
        .getEventsInRange(OWNER, scenario.from, scenario.through)
        .map((occurrence) => occurrence.occurrence_start);

      // Complete the real write sequence before asserting, so RED exposes actual extra rows.
      expect({ beforeIds, afterFirst, afterRepeated, afterCancel }).toEqual({
        beforeIds: [legacy.id],
        afterFirst: [legacy.id],
        afterRepeated: [legacy.id],
        afterCancel: [legacy.id],
      });
      expect(lookup?.event.id).toBe(legacy.id);
      expect(first?.id).toBe(legacy.id);
      expect(repeated?.id).toBe(legacy.id);
      expect(cancelled?.id).toBe(legacy.id);
      expect(cancelled?.is_cancelled).toBe(1);
      expect(movedStarts).toEqual([scenario.newMove, scenario.future]);
      expect(remainingStarts).toEqual([scenario.future]);
      expect(repo.findById(parent.id, OWNER)).toEqual(parent);
      expect(reminders.getForEvent(parent.id)).toEqual(retained);
    });
  }

  test('a current-valid daily original stays assigned to its own day when the next day is edited', () => {
    const parent = series('2026-11-23T20:00:00.000Z', 'America/New_York', 'RRULE:FREQ=DAILY');
    const valid = child(parent, '2026-11-25T20:00:00.000Z', '2026-11-25T22:00:00.000Z');
    const before = repo.findForSync(valid.id, OWNER);
    const updated = service.updateOccurrence(parent.id, '2026-11-26T20:00:00.000Z', OWNER, {
      start_at: '2026-11-27T23:00:00.000Z',
    });

    expect(updated).not.toBeNull();
    expect(updated?.id).not.toBe(valid.id);
    expect(updated?.original_start_at).toBe('2026-11-26T20:00:00.000Z');
    expect(repo.findForSync(valid.id, OWNER)).toEqual(before);
    expect(repo.getExceptions(parent.id)).toHaveLength(2);
    expect(service.getOccurrence(parent.id, '2026-11-25T20:00:00.000Z', OWNER)?.event.id).toBe(valid.id);
  });

  test('an exact authoritative Google original retains its native identity through edit and cancel', () => {
    const parent = series();
    repo.updateSyncFields(parent.id, {
      google_event_id: 'synthetic-series',
      google_calendar_id: CALENDAR,
      sync_status: 'synced',
    });
    const native = child(parent, BELGRADE_CANONICAL, '2026-03-31T10:30:00.000Z');
    repo.updateSyncFields(native.id, {
      google_event_id: 'synthetic-native-occurrence',
      google_calendar_id: CALENDAR,
      google_etag: 'synthetic-native-etag',
      sync_status: 'synced',
    });
    const beforeIdentity = nativeIdentity(repo.findForSync(native.id, OWNER));
    const updated = service.updateOccurrence(parent.id, BELGRADE_CANONICAL, OWNER, {
      start_at: '2026-04-02T10:30:00.000Z',
    });
    const cancelled = service.cancelOccurrence(parent.id, OWNER, BELGRADE_CANONICAL);

    expect(updated?.id).toBe(native.id);
    expect(cancelled?.id).toBe(native.id);
    expect(cancelled?.is_cancelled).toBe(1);
    expect(identities(parent.id)).toEqual([native.id]);
    expect(nativeIdentity(repo.findForSync(native.id, OWNER))).toEqual(beforeIdentity);
  });

  for (const childHasNativeId of [false, true]) {
    const label = childHasNativeId ? 'native child original' : 'parent-linked original without a child native id';
    test(`an uncertain ${label} is not reassigned by a canonical alias request`, () => {
      const parent = series();
      repo.updateSyncFields(parent.id, {
        google_event_id: 'synthetic-authoritative-series',
        google_calendar_id: CALENDAR,
        sync_status: 'synced',
      });
      const existing = child(parent, BELGRADE_OLD, '2026-03-31T10:30:00.000Z');
      if (childHasNativeId) {
        repo.updateSyncFields(existing.id, {
          google_event_id: 'synthetic-authoritative-occurrence',
          google_calendar_id: CALENDAR,
          google_etag: 'synthetic-authoritative-etag',
          sync_status: 'synced',
        });
      }
      const before = repo.getExceptions(parent.id);
      const updated = service.updateOccurrence(parent.id, BELGRADE_CANONICAL, OWNER, {
        start_at: '2026-04-02T10:30:00.000Z',
      });
      const cancelled = service.cancelOccurrence(parent.id, OWNER, BELGRADE_CANONICAL);

      expect(repo.getExceptions(parent.id)).toEqual(before);
      expect(updated).toBeNull();
      expect(cancelled).toBeNull();
    });
  }

  test('a competing canonical child and legacy child fail closed without merging or changing either row', () => {
    const parent = series();
    child(parent, BELGRADE_OLD, '2026-03-31T10:30:00.000Z');
    child(parent, BELGRADE_CANONICAL, '2026-04-01T10:30:00.000Z');
    const before = repo.getExceptions(parent.id);
    const updated = service.updateOccurrence(parent.id, BELGRADE_CANONICAL, OWNER, {
      start_at: '2026-04-02T10:30:00.000Z',
    });
    const cancelled = service.cancelOccurrence(parent.id, OWNER, BELGRADE_CANONICAL);

    expect(repo.getExceptions(parent.id)).toEqual(before);
    expect(updated).toBeNull();
    expect(cancelled).toBeNull();
  });

  test('multiple raw same-day slots do not authorize a legacy identity reassignment', () => {
    const parent = series('2026-01-05T11:30:00.000Z', 'Europe/Belgrade', 'RRULE:FREQ=DAILY;BYHOUR=10,11;BYMINUTE=30');
    child(parent, BELGRADE_OLD, '2026-03-31T10:30:00.000Z');
    const before = repo.getExceptions(parent.id);
    const updated = service.updateOccurrence(parent.id, BELGRADE_CANONICAL, OWNER, {
      start_at: '2026-04-02T10:30:00.000Z',
    });
    const cancelled = service.cancelOccurrence(parent.id, OWNER, BELGRADE_CANONICAL);

    expect(repo.getExceptions(parent.id)).toEqual(before);
    expect(updated).toBeNull();
    expect(cancelled).toBeNull();
  });

  test('another owner cannot use either canonical or stored legacy original to change the child', () => {
    const parent = series();
    child(parent, BELGRADE_OLD, '2026-03-31T10:30:00.000Z');
    const before = repo.getExceptions(parent.id);

    for (const original of [BELGRADE_CANONICAL, BELGRADE_OLD]) {
      expect(service.getOccurrence(parent.id, original, OTHER)).toBeNull();
      expect(
        service.updateOccurrence(parent.id, original, OTHER, {
          start_at: '2026-04-02T10:30:00.000Z',
        }),
      ).toBeNull();
      expect(service.cancelOccurrence(parent.id, OTHER, original)).toBeNull();
    }
    expect(repo.getExceptions(parent.id)).toEqual(before);
  });

  for (const scenario of legacyScenarios) {
    test(`073 then 074: ${scenario.name} preserves old reminder proof and accepts an old request for the same child`, () => {
      const parent = series(scenario.first, scenario.timezone, scenario.rule);
      const legacy = child(parent, scenario.storedOriginal, scenario.oldMove);
      const reminders = new EventReminderRepository(db);
      const preferences = new NotificationPreferencesRepository(db);
      preferences.ensureDefaults(OWNER);
      preferences.update(OWNER, { default_reminder_intervals: '[30,0]' });
      service = new EventService({ eventRepo: repo, materializer: new ReminderMaterializer(reminders, preferences) });
      reminder(parent, scenario.storedOriginal);
      reminder(parent, scenario.canonical);
      reminder(parent, scenario.oldMove);
      reminder(parent, scenario.future);
      const sentId = reminder(parent, scenario.oldMove, 0, true);
      const retained = reminders
        .getForEvent(parent.id)
        .filter((row) => row.sent || row.occurrence_start === scenario.future);
      const logs = new NotificationLogRepository(db);
      const logId = logs.insert({
        user_id: OWNER,
        type: 'event_reminder',
        reference_key: `er:${sentId}`,
        channel: 'telegram_text',
        payload: JSON.stringify({ text: 'Synthetic queued reminder', event_id: parent.id }),
      });
      if (logId === null) throw new Error('Outbox fixture was not stored');
      const beforeLog = logs.getById(logId);
      const dueAt = new Date(Date.parse(scenario.oldMove) - 30 * 60_000).toISOString();
      const dueEnd = new Date(Date.parse(dueAt) + 60_000).toISOString();
      setSystemTime(new Date(Date.parse(dueAt) + 30_000));
      expect(reminders.getDue(dueAt, dueEnd).map((row) => row.event_id)).toEqual([parent.id]);

      runMigrations(db, migrations);

      expect(repo.findForSync(legacy.id, OWNER)).toEqual({ ...legacy, original_start_at: scenario.canonical });
      expect(repo.findById(parent.id, OWNER)).toEqual(parent);
      expect(reminders.getForEvent(parent.id)).toEqual(retained);
      expect(reminders.getForEvent(legacy.id).map((row) => row.remind_at_utc)).toEqual([dueAt]);
      expect(reminders.getDue(dueAt, dueEnd).map((row) => row.event_id)).toEqual([legacy.id]);
      expect(logs.getById(logId)).toEqual(beforeLog);
      const afterUpgrade = reminders.getForEvent(legacy.id);
      runMigrations(db, migrations);
      expect(reminders.getForEvent(legacy.id)).toEqual(afterUpgrade);

      expect(service.getOccurrence(parent.id, scenario.storedOriginal, OWNER)?.event.id).toBe(legacy.id);
      expect(
        service.updateOccurrence(parent.id, scenario.storedOriginal, OWNER, { start_at: scenario.newMove })?.id,
      ).toBe(legacy.id);
      expect(
        service.updateOccurrence(parent.id, scenario.storedOriginal, OWNER, { start_at: scenario.newMove })?.id,
      ).toBe(legacy.id);
      expect(service.cancelOccurrence(parent.id, OWNER, scenario.storedOriginal)?.id).toBe(legacy.id);
      expect(identities(parent.id)).toEqual([legacy.id]);
      expect(repo.findForSync(legacy.id, OWNER)?.original_start_at).toBe(scenario.canonical);
      expect(
        service.getEventsInRange(OWNER, scenario.from, scenario.through).map((entry) => entry.occurrence_start),
      ).toEqual([scenario.future]);
      expect(reminders.getForEvent(parent.id)).toEqual(retained);
      expect(logs.getById(logId)).toEqual(beforeLog);

      const untouched = series(scenario.first, scenario.timezone, scenario.rule);
      expect(
        service.updateOccurrence(untouched.id, scenario.storedOriginal, OWNER, { start_at: scenario.newMove }),
      ).toBeNull();
      expect(repo.getExceptions(untouched.id)).toEqual([]);
    });
  }

  test('073 and 074 preserve a cancelled legacy child and suppress both obsolete reminder identities', () => {
    const parent = series();
    const legacy = child(parent, BELGRADE_OLD, '2026-03-31T10:30:00.000Z');
    repo.cancelException(legacy.id);
    const before = repo.findForSync(legacy.id, OWNER);
    if (!before) throw new Error('Cancelled legacy child fixture was not stored');
    const reminders = new EventReminderRepository(db);
    reminder(parent, BELGRADE_OLD);
    reminder(parent, BELGRADE_CANONICAL);
    reminder(parent, legacy.start_at);
    const sentId = reminder(parent, legacy.start_at, 0, true);
    const sent = reminders.getForEvent(parent.id).filter((row) => row.id === sentId);
    setSystemTime(new Date('2026-03-29T08:00:00.000Z'));

    runMigrations(db, migrations);

    expect(repo.findForSync(legacy.id, OWNER)).toEqual({ ...before, original_start_at: BELGRADE_CANONICAL });
    expect(reminders.getForEvent(parent.id)).toEqual(sent);
    expect(reminders.getForEvent(legacy.id)).toEqual([]);
    expect(reminders.getDue('2026-03-30T00:00:00.000Z', '2026-04-01T00:00:00.000Z')).toEqual([]);
    expect(service.cancelOccurrence(parent.id, OWNER, BELGRADE_OLD)?.id).toBe(legacy.id);
    expect(identities(parent.id)).toEqual([legacy.id]);
  });

  test('surviving native attempt evidence forbids heuristic rekey after event Google columns were cleared', () => {
    const parent = series();
    const legacy = child(parent, BELGRADE_OLD, '2026-03-31T10:30:00.000Z');
    const sync = new GoogleSyncRepository(db);
    sync.recordOccurrencePushAttempt({
      event_id: legacy.id,
      user_id: OWNER,
      parent_event_id: parent.id,
      google_calendar_id: CALENDAR,
      google_event_id: 'synthetic-native-child',
      google_series_id: 'synthetic-native-parent',
      original_start_at: BELGRADE_OLD,
      attempt_id: 'synthetic-unknown-attempt',
      content_json: '{}',
      generation_revision: 0,
      signing_key: 'synthetic-test-signing-key',
      precondition_etag: 'synthetic-version',
      precondition_content_json: '{}',
      acknowledged: 0,
      retired: 0,
      cancelled_content_json: null,
      cancelled_precondition_etag: null,
      known_content_json: null,
      known_etag: null,
      known_precondition_etag: null,
      remote_updated_at: null,
    });
    repo.updateSyncFields(parent.id, { google_event_id: 'synthetic-native-parent', google_calendar_id: CALENDAR });
    repo.updateSyncFields(legacy.id, { google_event_id: 'synthetic-native-child', google_etag: 'synthetic-version' });
    repo.clearGoogleSync(OWNER);
    const beforeAttempt = sync.getOccurrencePushAttempt(legacy.id, OWNER);
    const beforeChild = repo.findForSync(legacy.id, OWNER);
    const warning = spyOn(dbLogger, 'warn').mockImplementation(() => {});
    try {
      runMigrations(db, migrations);
      expect(service.getOccurrence(parent.id, BELGRADE_CANONICAL, OWNER)).toBeNull();
      expect(
        service.updateOccurrence(parent.id, BELGRADE_CANONICAL, OWNER, { start_at: '2026-04-02T10:30:00.000Z' }),
      ).toBeNull();
      expect(service.cancelOccurrence(parent.id, OWNER, BELGRADE_CANONICAL)).toBeNull();
      expect(repo.findForSync(legacy.id, OWNER)).toEqual(beforeChild);
      expect(sync.getOccurrencePushAttempt(legacy.id, OWNER)).toEqual(beforeAttempt);
      expect(identities(parent.id)).toEqual([legacy.id]);
      expect(warning).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: legacy.id, reason: 'native_original_unverified' }),
        'Legacy occurrence identity needs explicit reconciliation',
      );
    } finally {
      warning.mockRestore();
    }
  });

  for (const rule of ['RRULE:FREQ=SECONDLY', 'rRuLe:freq=secondly']) {
    test(`unsupported subdaily identity ${rule} is refused before migration or request enumeration`, () => {
      const parent = series('2000-01-01T11:30:00.000Z', 'Europe/Belgrade', rule);
      const legacy = child(parent, BELGRADE_OLD, '2026-03-31T10:30:00.000Z');
      reminder(parent, BELGRADE_OLD);
      const reminders = new EventReminderRepository(db);
      const beforeReminders = reminders.getForEvent(parent.id);
      const expand = spyOn(recurrenceTimes, 'expandOccurrenceTimes').mockImplementation(() => {
        throw new Error('Unsupported recurrence must be rejected before expansion');
      });
      const historical = spyOn(recurrenceTimes, 'historicalOccurrenceSlots').mockImplementation(() => {
        throw new Error('Unsupported recurrence must be rejected before historical enumeration');
      });
      const warning = spyOn(dbLogger, 'warn').mockImplementation(() => {});
      try {
        runMigrations(db, migrations);
        expect(service.getOccurrence(parent.id, BELGRADE_CANONICAL, OWNER)).toBeNull();
        expect(
          service.updateOccurrence(parent.id, BELGRADE_CANONICAL, OWNER, { start_at: legacy.start_at }),
        ).toBeNull();
        expect(service.cancelOccurrence(parent.id, OWNER, BELGRADE_OLD)).toBeNull();
        expect(repo.findForSync(legacy.id, OWNER)).toEqual(legacy);
        expect(repo.findById(parent.id, OWNER)).toEqual(parent);
        expect(reminders.getForEvent(parent.id)).toEqual(beforeReminders);
        expect(expand).not.toHaveBeenCalled();
        expect(historical).not.toHaveBeenCalled();
        expect(warning).toHaveBeenCalledWith(
          expect.objectContaining({ eventId: legacy.id, reason: 'unsupported_occurrence_rule' }),
          'Legacy occurrence identity needs explicit reconciliation',
        );
      } finally {
        warning.mockRestore();
        historical.mockRestore();
        expand.mockRestore();
      }
    });
  }
});
