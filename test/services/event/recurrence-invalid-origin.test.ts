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
import { AvailabilityUnavailableError } from '../../../src/services/event/free-slots.ts';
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

function malformedStoredEdit(template: CalendarEvent, userId = MEMBER): CalendarEvent {
  // This existing write path can persist an invalid callback origin when the series has no end.
  const exception = service.editOccurrence(template.id, 'not-a-date', userId);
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
] as const)('a stored invalid origin is handled explicitly for %s', (read) => {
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
  expect(() =>
    read === 'member availability'
      ? service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE)
      : service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE),
  ).toThrow(AvailabilityUnavailableError);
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
  expect(service.getEvent(malformed.id, OUTSIDER)).toBeNull();
  expect(service.getEventsForWeek(OUTSIDER, WEEK_DATE, TIMEZONE)).toEqual([]);
});

function overlapsFreeSlot(slots: ReturnType<EventService['getFreeSlots']>, start: string, end: string) {
  return slots.filter((slot) => Date.parse(slot.start) < Date.parse(end) && Date.parse(slot.end) > Date.parse(start));
}

test.each([
  'personal',
  'member',
  'group',
] as const)('a persisted moved row with a malformed origin blocks %s availability without entering week cards', (scope) => {
  const personal = scope === 'personal';
  const template = series(personal ? { owner_type: 'user', group_id: undefined } : {});
  const userId = personal ? OWNER : MEMBER;
  const exception = malformedStoredEdit(template, userId);
  const moved = service.updateEvent(exception.id, userId, {
    start_at: '2026-12-02T11:00:00Z',
    end_at: '2026-12-02T12:00:00Z',
  });
  expect(moved?.original_start_at).toBe('not-a-date');
  expect(moved?.start_at).toBe('2026-12-02T11:00:00Z');
  const slots =
    scope === 'group'
      ? service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE)
      : service.getFreeSlots(userId, WEEK_DATE, TIMEZONE);
  expect(overlapsFreeSlot(slots, '2026-12-02T11:00:00Z', '2026-12-02T12:00:00Z')).toEqual([]);
  expect(overlapsFreeSlot(slots, '2026-12-02T13:00:00Z', '2026-12-02T14:00:00Z')).toHaveLength(1);
  const week =
    scope === 'group'
      ? service.getEventsForWeekForGroup(GROUP, WEEK_DATE, TIMEZONE)
      : service.getEventsForWeek(userId, WEEK_DATE, TIMEZONE);
  expect(week.some((occurrence) => occurrence.event.id === exception.id)).toBe(false);
  expect(hasCurrentRecurrenceOrigin(template, moved!)).toBe(false);
  expect(service.getEventsForWeek(OUTSIDER, WEEK_DATE, TIMEZONE)).toEqual([]);
  expect(service.getFreeSlots(OUTSIDER, WEEK_DATE, TIMEZONE)).toEqual([
    { start: '2026-12-01T23:00:00.000Z', end: '2026-12-02T22:59:59.999Z', durationMinutes: 1440 },
  ]);
});

test('an unreadable moved start reports unavailable only to the authorized personal calendar owner', () => {
  const template = series({ owner_type: 'user', group_id: undefined });
  malformedStoredEdit(template, OWNER);
  expect(() => service.getFreeSlots(OWNER, WEEK_DATE, TIMEZONE)).toThrow(AvailabilityUnavailableError);
  expect(service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE)).toEqual([
    { start: '2026-12-01T23:00:00.000Z', end: '2026-12-02T22:59:59.999Z', durationMinutes: 1440 },
  ]);
  expect(service.getEventsForWeek(OWNER, WEEK_DATE, TIMEZONE).map((occurrence) => occurrence.event.id)).toEqual([
    template.id,
  ]);
});

test('an unreadable moved start reports unavailable only inside the member authorized window', () => {
  const template = series();
  malformedStoredEdit(template);
  db.prepare('UPDATE group_members SET joined_at = ?, left_at = ? WHERE chat_id = ? AND user_id = ?').run(
    '2026-12-02T10:00:00Z',
    '2026-12-02T12:00:00Z',
    GROUP,
    MEMBER,
  );
  expect(() => service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE)).toThrow(AvailabilityUnavailableError);
  expect(service.getEventsForWeek(MEMBER, WEEK_DATE, TIMEZONE)).toEqual([]);
  expect(() => service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE)).toThrow(AvailabilityUnavailableError);
  expect(service.getFreeSlots(MEMBER, new Date('2026-12-03T12:00:00Z'), TIMEZONE)).toEqual([
    { start: '2026-12-02T23:00:00.000Z', end: '2026-12-03T22:59:59.999Z', durationMinutes: 1440 },
  ]);
});

test('a malformed-origin moved row outside membership does not disclose busy time to a former member', () => {
  const template = series();
  const exception = malformedStoredEdit(template);
  service.updateEvent(exception.id, MEMBER, { start_at: '2026-12-02T11:00:00Z', end_at: '2026-12-02T12:00:00Z' });
  db.prepare('UPDATE group_members SET left_at = ? WHERE chat_id = ? AND user_id = ?').run(
    '2026-12-02T10:00:00Z',
    GROUP,
    MEMBER,
  );
  expect(
    overlapsFreeSlot(service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE), '2026-12-02T11:00:00Z', '2026-12-02T12:00:00Z'),
  ).toHaveLength(1);
  expect(
    overlapsFreeSlot(
      service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE),
      '2026-12-02T11:00:00Z',
      '2026-12-02T12:00:00Z',
    ),
  ).toEqual([]);
});

test('unreadable membership bounds cannot authorize conservative busy information', () => {
  const template = series();
  malformedStoredEdit(template);
  db.prepare('UPDATE group_members SET joined_at = ? WHERE chat_id = ? AND user_id = ?').run(
    'not-a-membership-date',
    GROUP,
    MEMBER,
  );
  expect(service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE)).toEqual([
    { start: '2026-12-01T23:00:00.000Z', end: '2026-12-02T22:59:59.999Z', durationMinutes: 1440 },
  ]);
});

test('a cancelled malformed-origin row does not create a new busy interval', () => {
  const template = series();
  const exception = malformedStoredEdit(template);
  db.prepare('UPDATE events SET is_cancelled = 1 WHERE id = ?').run(exception.id);
  expect(
    overlapsFreeSlot(service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE), '2026-12-02T11:00:00Z', '2026-12-02T12:00:00Z'),
  ).toHaveLength(1);
});

test('a parseable origin retired by COUNT is not restored as a busy placeholder', () => {
  const template = series();
  const stale = repository.createException(template.id, {
    user_id: MEMBER,
    title: 'Retired origin',
    start_at: '2026-12-02T11:00:00Z',
    end_at: '2026-12-02T12:00:00Z',
    timezone: TIMEZONE,
    original_start_at: '2026-12-09T09:00:00Z',
  });
  expect(hasCurrentRecurrenceOrigin(template, stale)).toBe(false);
  for (const slots of [
    service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE),
    service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE),
  ]) {
    expect(overlapsFreeSlot(slots, '2026-12-02T11:00:00Z', '2026-12-02T12:00:00Z')).toHaveLength(1);
  }
});

test('a valid moved start with no end keeps the normal thirty-minute busy default', () => {
  const template = series({ owner_type: 'user', group_id: undefined });
  const exception = malformedStoredEdit(template, OWNER);
  service.updateEvent(exception.id, OWNER, { start_at: '2026-12-02T11:00:00Z' });
  const slots = service.getFreeSlots(OWNER, WEEK_DATE, TIMEZONE);
  expect(overlapsFreeSlot(slots, '2026-12-02T11:00:00Z', '2026-12-02T11:30:00Z')).toEqual([]);
  expect(overlapsFreeSlot(slots, '2026-12-02T11:30:00Z', '2026-12-02T12:00:00Z')).toHaveLength(1);
});

test('malformed-origin all-day busy time remains a floating day in UTC+14', () => {
  const template = series({
    owner_type: 'user',
    group_id: undefined,
    all_day: true,
    start_at: '2026-11-18T00:00:00Z',
    timezone: 'Pacific/Kiritimati',
  });
  const exception = malformedStoredEdit(template, OWNER);
  const moved = service.updateEvent(exception.id, OWNER, {
    start_at: '2026-12-02T00:00:00Z',
    end_at: '2026-12-03T00:00:00Z',
    all_day: true,
  });
  expect(moved?.all_day).toBe(1);
  const localDay = new Date('2026-12-01T12:00:00Z');
  expect(service.getFreeSlots(OWNER, localDay, 'Pacific/Kiritimati')).toEqual([]);
  expect(service.getEventsForWeek(OWNER, localDay, 'Pacific/Kiritimati')).toEqual([]);
});

test('a newer cancellation removes the older malformed-origin busy blocker through the real write path', () => {
  const template = series();
  const memberBefore = service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE);
  const groupBefore = service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE);
  const older = malformedStoredEdit(template);
  const cancelled = service.cancelOccurrence(template.id, MEMBER, 'not-a-date');
  expect(cancelled?.is_cancelled).toBe(1);
  expect(cancelled!.id).toBeGreaterThan(older.id);
  expect(service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE)).toEqual(memberBefore);
  expect(service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE)).toEqual(groupBefore);
});

test('a newer edit replaces the obsolete malformed-origin blocker with its moved busy interval', () => {
  const template = series();
  const older = malformedStoredEdit(template);
  const newer = malformedStoredEdit(template);
  expect(newer.id).toBeGreaterThan(older.id);
  service.updateEvent(newer.id, MEMBER, { start_at: '2026-12-02T11:00:00Z', end_at: '2026-12-02T12:00:00Z' });
  for (const slots of [
    service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE),
    service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE),
  ]) {
    expect(overlapsFreeSlot(slots, '2026-12-02T10:00:00Z', '2026-12-02T11:00:00Z')).toHaveLength(1);
    expect(overlapsFreeSlot(slots, '2026-12-02T11:00:00Z', '2026-12-02T12:00:00Z')).toEqual([]);
  }
});

test('a cancellation supersedes only its identical malformed origin', () => {
  const template = series();
  malformedStoredEdit(template);
  const independent = service.editOccurrence(template.id, 'another-invalid-origin', MEMBER);
  expect(independent).not.toBeNull();
  service.updateEvent(independent!.id, MEMBER, {
    start_at: '2026-12-02T11:00:00Z',
    end_at: '2026-12-02T12:00:00Z',
  });
  service.cancelOccurrence(template.id, MEMBER, 'not-a-date');
  for (const slots of [
    service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE),
    service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE),
  ]) {
    expect(overlapsFreeSlot(slots, '2026-12-02T10:00:00Z', '2026-12-02T11:00:00Z')).toHaveLength(1);
    expect(overlapsFreeSlot(slots, '2026-12-02T11:00:00Z', '2026-12-02T12:00:00Z')).toEqual([]);
  }
});

test.each([null, ''])('rows with unknown origin %s retain their independent busy intervals', (origin) => {
  const template = series();
  for (const [start, end] of [
    ['11:00', '12:00'],
    ['12:00', '13:00'],
  ]) {
    const exception = malformedStoredEdit(template);
    service.updateEvent(exception.id, MEMBER, {
      start_at: `2026-12-02T${start}:00Z`,
      end_at: `2026-12-02T${end}:00Z`,
    });
    db.prepare('UPDATE events SET original_start_at = ? WHERE id = ?').run(origin, exception.id);
  }
  for (const slots of [
    service.getFreeSlots(MEMBER, WEEK_DATE, TIMEZONE),
    service.getFreeSlotsForGroup(GROUP, WEEK_DATE, TIMEZONE),
  ]) {
    expect(overlapsFreeSlot(slots, '2026-12-02T11:00:00Z', '2026-12-02T12:00:00Z')).toEqual([]);
    expect(overlapsFreeSlot(slots, '2026-12-02T12:00:00Z', '2026-12-02T13:00:00Z')).toEqual([]);
  }
});

test.each([
  '2026-01-01T12:00:00Z',
  '2027-06-01T12:00:00Z',
])('unplaceable moved time reports unavailable rather than definite occupancy on %s', (requestedDate) => {
  const template = series();
  malformedStoredEdit(template);
  const requested = new Date(requestedDate);
  expect(() => service.getFreeSlots(MEMBER, requested, TIMEZONE)).toThrow(AvailabilityUnavailableError);
  expect(() => service.getFreeSlotsForGroup(GROUP, requested, TIMEZONE)).toThrow(AvailabilityUnavailableError);
});
