import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { migrations } from '../../src/database/migrations.ts';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { UserRepository } from '../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../src/database/schema.ts';
import type { CalendarEvent } from '../../src/database/types.ts';
import { EventService } from '../../src/services/event/event-service.ts';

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
    runMigrations(db, migrations);
    const users = new UserRepository(db);
    users.create({ telegram_id: OWNER, timezone: 'Europe/Belgrade' });
    users.create({ telegram_id: OTHER, timezone: 'Europe/Belgrade' });
    repo = new EventRepository(db);
    service = new EventService({ eventRepo: repo });
  });

  afterEach(() => db.close());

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
    return repo.getExceptions(parentId).map((event) => event.id).sort((a, b) => a - b);
  }

  function nativeIdentity(event: CalendarEvent | null) {
    return event && {
      id: event.id,
      parent: event.parent_event_id,
      original: event.original_start_at,
      nativeId: event.google_event_id,
      calendar: event.google_calendar_id,
      etag: event.google_etag,
    };
  }

  for (const scenario of legacyScenarios) {
    test(`${scenario.name}: canonical lookup, two updates and cancellation keep one existing child`, () => {
      const parent = series(scenario.first, scenario.timezone, scenario.rule);
      const legacy = child(parent, scenario.storedOriginal, scenario.oldMove);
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
    const parent = series(
      '2026-01-05T11:30:00.000Z',
      'Europe/Belgrade',
      'RRULE:FREQ=DAILY;BYHOUR=10,11;BYMINUTE=30',
    );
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
});
