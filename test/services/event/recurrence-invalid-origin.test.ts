import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { migrations } from '../../../src/database/migrations.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { GroupChatRepository } from '../../../src/database/repositories/group-chat.repository.ts';
import { GroupMemberRepository } from '../../../src/database/repositories/group-member.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { CalendarEvent, CreateEventData } from '../../../src/database/types.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import { hasCurrentRecurrenceOrigin } from '../../../src/services/event/recurrence.ts';

const OWNER = 1;
const MEMBER = 2;
const OUTSIDER = 3;
const GROUP = -10;
const WEEK_DATE = new Date('2026-12-02T12:00:00Z');
const TIMEZONE = 'Europe/Belgrade';
let db: Database;
let repository: EventRepository;
let service: EventService;

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, migrations);
  const users = new UserRepository(db);
  for (const telegram_id of [OWNER, MEMBER, OUTSIDER]) {
    users.create({ telegram_id, first_name: `Synthetic ${telegram_id}`, timezone: TIMEZONE });
  }
  new GroupChatRepository(db).upsertGroup({ chat_id: GROUP, added_by: OWNER });
  const members = new GroupMemberRepository(db);
  for (const userId of [OWNER, MEMBER]) {
    members.upsert(GROUP, userId);
    // SQLite's membership clock is independent of the requested calendar date.
    db.prepare('UPDATE group_members SET joined_at = ? WHERE chat_id = ? AND user_id = ?').run(
      '2026-01-01T00:00:00Z',
      GROUP,
      userId,
    );
  }
  repository = new EventRepository(db);
  service = new EventService({ eventRepo: repository, groupMemberRepo: members });
});

afterEach(() => db.close());

function series(extra: Partial<CreateEventData> = {}): CalendarEvent {
  return service.createEvent({
    user_id: OWNER,
    title: 'Shared weekly series',
    start_at: '2026-12-02T09:00:00Z',
    timezone: TIMEZONE,
    recurrence_rule: 'FREQ=WEEKLY;COUNT=1',
    owner_type: 'group',
    group_id: GROUP,
    ...extra,
  });
}

function malformedStoredEdit(template: CalendarEvent): CalendarEvent {
  // This existing write path can persist an invalid callback origin when the series has no end.
  const exception = service.editOccurrence(template.id, 'not-a-date', MEMBER);
  if (!exception) throw new Error('The active group member could not edit the visible series');
  expect(exception.original_start_at).toBe('not-a-date');
  expect(exception.start_at).toBe('not-a-date');
  return exception;
}

test.each([
  'member week',
  'group week',
  'member availability',
  'group availability',
] as const)('a stored invalid origin does not break %s for a shared recurring event', (read) => {
  const template = series();
  malformedStoredEdit(template);
  if (read.endsWith('week')) {
    const occurrences =
      read === 'member week'
        ? service.getEventsForWeek(MEMBER, WEEK_DATE, TIMEZONE)
        : service.getEventsForWeekForGroup(GROUP, WEEK_DATE, TIMEZONE);
    expect(occurrences.map((occurrence) => [occurrence.event.id, occurrence.occurrence_start])).toEqual([
      [template.id, '2026-12-02T09:00:00.000Z'],
    ]);
    return;
  }
  const slots =
    read === 'member availability'
      ? service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE)
      : service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE);
  expect(slots).toEqual([
    { start: '2026-12-01T23:00:00.000Z', end: '2026-12-02T09:00:00.000Z', durationMinutes: 600 },
    { start: '2026-12-02T09:30:00.000Z', end: '2026-12-02T22:59:59.999Z', durationMinutes: 810 },
  ]);
});

test('a malformed origin with a valid moved start is omitted while a valid moved COUNT=1 exception remains', () => {
  const current = series();
  repository.createException(current.id, {
    user_id: OWNER,
    title: 'Unattributable moved row',
    start_at: '2026-12-02T11:00:00Z',
    end_at: '2026-12-02T12:00:00Z',
    timezone: TIMEZONE,
    original_start_at: 'not-a-date',
  });
  const historical = series({
    title: 'Valid earlier single occurrence',
    start_at: '2026-11-18T09:00:00Z',
    end_at: '2026-11-18T10:00:00Z',
  });
  const moved = repository.createException(historical.id, {
    user_id: OWNER,
    title: 'Valid moved occurrence',
    start_at: '2026-12-02T13:00:00Z',
    end_at: '2026-12-02T14:00:00Z',
    timezone: TIMEZONE,
    original_start_at: '2026-11-18T09:00:00Z',
  });
  const expected = [
    [current.id, '2026-12-02T09:00:00.000Z'],
    [moved.id, '2026-12-02T13:00:00Z'],
  ];
  for (const occurrences of [
    service.getEventsForWeek(MEMBER, WEEK_DATE, TIMEZONE),
    service.getEventsForWeekForGroup(GROUP, WEEK_DATE, TIMEZONE),
  ]) {
    expect(occurrences.map((occurrence) => [occurrence.event.id, occurrence.occurrence_start])).toEqual(expected);
  }
});

test('invalid origins do not disturb floating all-day Sunday eligibility in UTC+14', () => {
  const template = series({
    title: 'Floating Sunday',
    start_at: '2026-12-06T00:00:00Z',
    all_day: true,
    timezone: 'Pacific/Kiritimati',
  });
  malformedStoredEdit(template);
  series({
    title: 'Adjacent floating Monday',
    start_at: '2026-12-07T00:00:00Z',
    all_day: true,
    timezone: 'Pacific/Kiritimati',
  });
  for (const occurrences of [
    service.getEventsForWeek(MEMBER, WEEK_DATE, 'Pacific/Kiritimati'),
    service.getEventsForWeekForGroup(GROUP, WEEK_DATE, 'Pacific/Kiritimati'),
  ]) {
    expect(occurrences.map((occurrence) => [occurrence.event.id, occurrence.occurrence_start])).toEqual([
      [template.id, '2026-12-06T00:00:00.000Z'],
    ]);
  }
});

test('a valid local-date DST alias stays eligible alongside a malformed stored origin', () => {
  const template = series({
    title: 'Belgrade wall-clock series',
    start_at: '2026-01-05T11:30:00Z',
    end_at: '2026-01-05T12:30:00Z',
    recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO',
  });
  const valid = repository.createException(template.id, {
    user_id: OWNER,
    title: 'DST-alias edit',
    start_at: '2026-03-30T12:00:00Z',
    end_at: '2026-03-30T13:00:00Z',
    timezone: TIMEZONE,
    // Older cards stored the winter UTC spelling; local-date identity intentionally accepts it.
    original_start_at: '2026-03-30T11:30:00Z',
  });
  repository.createException(template.id, {
    user_id: OWNER,
    title: 'Invalid origin beside the DST edit',
    start_at: '2026-03-30T14:00:00Z',
    timezone: TIMEZONE,
    original_start_at: 'not-a-date',
  });
  const occurrences = service.getEventsForWeek(MEMBER, new Date('2026-03-30T12:00:00Z'), TIMEZONE);
  expect(occurrences.map((occurrence) => [occurrence.event.id, occurrence.occurrence_start])).toEqual([
    [valid.id, '2026-03-30T12:00:00Z'],
  ]);
});

test('direct origin eligibility rejects the malformed row without granting another user access', () => {
  const template = series();
  const malformed = malformedStoredEdit(template);
  expect(hasCurrentRecurrenceOrigin(template, malformed)).toBe(false);
  expect(service.getEvent(template.id, OUTSIDER)).toBeNull();
  expect(service.getEventsForWeek(OUTSIDER, WEEK_DATE, TIMEZONE)).toEqual([]);
});
