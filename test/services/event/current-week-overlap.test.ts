import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { migrations } from '../../../src/database/migrations.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { CreateEventData } from '../../../src/database/types.ts';
import { EventService } from '../../../src/services/event/event-service.ts';

let db: Database;
let service: EventService;
beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, migrations);
  new UserRepository(db).create({ telegram_id: 1, first_name: 'Synthetic', timezone: 'Europe/Belgrade' });
  service = new EventService({ eventRepo: new EventRepository(db) });
});
afterEach(() => db.close());

function create(title: string, start_at: string, end_at?: string, extra: Partial<CreateEventData> = {}) {
  return service.createEvent({ user_id: 1, title, start_at, end_at, timezone: 'Europe/Belgrade', ...extra });
}

test('week includes an event spanning its Monday boundary and excludes both adjacent weeks', () => {
  const spanning = create('Ongoing span', '2026-11-15T22:00:00Z', '2026-11-16T01:00:00Z');
  create('Ended at Monday', '2026-11-15T21:00:00Z', '2026-11-15T23:00:00Z');
  create('Next Monday', '2026-11-22T23:00:00Z', '2026-11-23T00:00:00Z');
  const rows = service.getEventsForWeek(1, new Date('2026-11-18T12:00:00Z'), 'Europe/Belgrade');
  expect(rows.map((o) => o.event.id)).toEqual([spanning.id]);
});

test('all-day floating dates overlap the local week with an exclusive end', () => {
  const spanning = create('Multi-day', '2026-11-15', '2026-11-17', { all_day: true });
  create('Previous all-day', '2026-11-15', '2026-11-16', { all_day: true });
  const sunday = create('Sunday', '2026-11-22', undefined, { all_day: true });
  const rows = service.getEventsForWeek(1, new Date('2026-11-18T12:00:00Z'), 'America/Los_Angeles');
  expect(rows.map((o) => o.event.id)).toEqual([spanning.id, sunday.id]);
});

test('a recurring occurrence starting before Monday can overlap this week', () => {
  const recurring = create('Sunday overnight', '2026-11-08T22:00:00Z', '2026-11-09T01:00:00Z', {
    recurrence_rule: 'FREQ=WEEKLY;BYDAY=SU',
  });
  const rows = service.getEventsForWeek(1, new Date('2026-11-18T12:00:00Z'), 'Europe/Belgrade');
  expect(rows.map((o) => [o.event.id, o.occurrence_start])).toEqual([
    [recurring.id, '2026-11-15T22:00:00.000Z'],
    [recurring.id, '2026-11-22T22:00:00.000Z'],
  ]);
});

test('zero-duration and missing-end events use their start within the half-open week', () => {
  const point = create('Monday point', '2026-11-15T23:00:00Z', '2026-11-15T23:00:00Z');
  const missing = create('Sunday point', '2026-11-22T22:59:00Z');
  create('Previous point', '2026-11-15T22:59:00Z');
  create('Next point', '2026-11-22T23:00:00Z', '2026-11-22T23:00:00Z');
  expect(
    service.getEventsForWeek(1, new Date('2026-11-18T12:00:00Z'), 'Europe/Belgrade').map((o) => o.event.id),
  ).toEqual([point.id, missing.id]);
});

test('DST fall-back week ends at the next local Monday rather than 168 elapsed hours', () => {
  const sunday = create('Sunday after fallback', '2026-11-02T04:30:00Z', '2026-11-02T05:00:00Z');
  create('Next local Monday', '2026-11-02T05:00:00Z');
  expect(
    service.getEventsForWeek(1, new Date('2026-10-28T12:00:00Z'), 'America/New_York').map((o) => o.event.id),
  ).toEqual([sunday.id]);
});

test('a recurring series with no occurrence in this week is not included by its lifespan', () => {
  create('Monthly future occurrence', '2026-10-25T10:00:00Z', '2026-10-25T11:00:00Z', {
    recurrence_rule: 'FREQ=MONTHLY;BYMONTHDAY=25',
  });
  expect(service.getEventsForWeek(1, new Date('2026-11-18T12:00:00Z'), 'UTC')).toEqual([]);
});

test('an all-day Sunday in UTC+14 remains in the local week', () => {
  create('Floating previous Sunday', '2026-11-15T00:00:00Z', '2026-11-16T00:00:00Z', { all_day: true });
  const sunday = create('Floating Sunday', '2026-11-22T00:00:00Z', '2026-11-23T00:00:00Z', { all_day: true });
  create('Floating next Monday', '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z', { all_day: true });
  expect(
    service.getEventsForWeek(1, new Date('2026-11-18T12:00:00Z'), 'Pacific/Kiritimati').map((o) => o.event.id),
  ).toEqual([sunday.id]);
});

function createGroupEvent(
  groupId: number,
  title: string,
  start_at: string,
  end_at?: string,
  extra: Partial<CreateEventData> = {},
) {
  return create(title, start_at, end_at, { ...extra, owner_type: 'group', group_id: groupId, created_by: 1 });
}

test('group week includes a Monday-spanning event and excludes adjacent weeks and other calendars', () => {
  const groupId = -10;
  const spanning = createGroupEvent(groupId, 'Group ongoing span', '2026-11-15T22:00:00Z', '2026-11-16T01:00:00Z');
  createGroupEvent(groupId, 'Group ended at Monday', '2026-11-15T21:00:00Z', '2026-11-15T23:00:00Z');
  createGroupEvent(groupId, 'Group next Monday', '2026-11-22T23:00:00Z', '2026-11-23T00:00:00Z');
  createGroupEvent(-20, 'Foreign group span', '2026-11-15T22:00:00Z', '2026-11-16T01:00:00Z');
  create('Private span', '2026-11-15T22:00:00Z', '2026-11-16T01:00:00Z');

  const rows = service.getEventsForWeekForGroup(groupId, new Date('2026-11-18T12:00:00Z'), 'Europe/Belgrade');
  expect(rows.map((o) => o.event.id)).toEqual([spanning.id]);
});

test('group week expands the actual Sunday overnight occurrences without foreign or private series', () => {
  const groupId = -10;
  const recurrence = { recurrence_rule: 'FREQ=WEEKLY;BYDAY=SU' };
  const recurring = createGroupEvent(
    groupId,
    'Group Sunday overnight',
    '2026-11-08T22:00:00Z',
    '2026-11-09T01:00:00Z',
    recurrence,
  );
  createGroupEvent(-20, 'Foreign Sunday overnight', '2026-11-08T22:00:00Z', '2026-11-09T01:00:00Z', recurrence);
  create('Private Sunday overnight', '2026-11-08T22:00:00Z', '2026-11-09T01:00:00Z', recurrence);

  const rows = service.getEventsForWeekForGroup(groupId, new Date('2026-11-18T12:00:00Z'), 'Europe/Belgrade');
  expect(rows.map((o) => [o.event.id, o.occurrence_start, o.occurrence_end])).toEqual([
    [recurring.id, '2026-11-15T22:00:00.000Z', '2026-11-16T01:00:00.000Z'],
    [recurring.id, '2026-11-22T22:00:00.000Z', '2026-11-23T01:00:00.000Z'],
  ]);
});

test('group floating all-day Sunday stays in the UTC+14 week without adjacent dates or other calendars', () => {
  const groupId = -10;
  const allDay = { all_day: true, timezone: 'Pacific/Kiritimati' };
  createGroupEvent(groupId, 'Group previous Sunday', '2026-11-15T00:00:00Z', '2026-11-16T00:00:00Z', allDay);
  const sunday = createGroupEvent(groupId, 'Group Sunday', '2026-11-22T00:00:00Z', '2026-11-23T00:00:00Z', allDay);
  createGroupEvent(groupId, 'Group next Monday', '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z', allDay);
  createGroupEvent(-20, 'Foreign Sunday', '2026-11-22T00:00:00Z', '2026-11-23T00:00:00Z', allDay);
  create('Private Sunday', '2026-11-22T00:00:00Z', '2026-11-23T00:00:00Z', allDay);

  const rows = service.getEventsForWeekForGroup(groupId, new Date('2026-11-18T12:00:00Z'), 'Pacific/Kiritimati');
  expect(rows.map((o) => o.event.id)).toEqual([sunday.id]);
});
