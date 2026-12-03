import { expect, setSystemTime, test } from 'bun:test';
import { GroupChatRepository } from '../../../src/database/repositories/group-chat.repository.ts';
import type { EventOccurrence } from '../../../src/database/types.ts';
import { weekWindow } from '../../../src/services/event/week-window.ts';
import { weekImageJob } from '../../../src/services/image/render-week.ts';
import { createEventToolFixture, USER_ID } from '../ai/tool-handlers/events-fixtures.ts';

const GROUP_ID = -10;
type Scope = 'personal' | 'group';
type Fixture = ReturnType<typeof createEventToolFixture>;

const scenarios = [
  {
    name: 'local midnight is decoded in the event timezone',
    eventTimezone: 'Europe/Belgrade',
    recipientTimezone: 'America/Los_Angeles',
    start: '2026-11-22T23:00:00Z',
    end: '2026-11-23T23:00:00Z',
    beforeMonday: '2026-11-23T07:30:00Z',
    afterMonday: '2026-11-23T08:30:00Z',
    currentDays: [],
    followingDays: [0],
  },
  {
    name: 'floating UTC midnight retains its calendar date',
    eventTimezone: 'America/Los_Angeles',
    recipientTimezone: 'America/Los_Angeles',
    start: '2026-11-23T00:00:00Z',
    end: '2026-11-24T00:00:00Z',
    beforeMonday: '2026-11-23T07:30:00Z',
    afterMonday: '2026-11-23T08:30:00Z',
    currentDays: [],
    followingDays: [0],
  },
  {
    name: 'multi-day local dates keep the exclusive end across weeks',
    eventTimezone: 'Europe/Belgrade',
    recipientTimezone: 'America/Los_Angeles',
    start: '2026-11-20T23:00:00Z',
    end: '2026-11-23T23:00:00Z',
    beforeMonday: '2026-11-23T07:30:00Z',
    afterMonday: '2026-11-23T08:30:00Z',
    currentDays: [5, 6],
    followingDays: [0],
  },
  {
    name: 'UTC plus fourteen to UTC minus twelve keeps a null-end Monday',
    eventTimezone: 'Pacific/Kiritimati',
    recipientTimezone: 'Etc/GMT+12',
    start: '2026-11-22T10:00:00Z',
    end: null,
    beforeMonday: '2026-11-23T11:30:00Z',
    afterMonday: '2026-11-23T12:30:00Z',
    currentDays: [],
    followingDays: [0],
  },
  {
    name: 'UTC minus twelve to UTC plus fourteen keeps a null-end Sunday',
    eventTimezone: 'Etc/GMT+12',
    recipientTimezone: 'Pacific/Kiritimati',
    start: '2026-11-22T12:00:00Z',
    end: null,
    beforeMonday: '2026-11-22T09:30:00Z',
    afterMonday: '2026-11-22T10:30:00Z',
    currentDays: [6],
    followingDays: [],
  },
];

function queryWeek(fixture: Fixture, scope: Scope, anchor: string, timezone: string) {
  const now = new Date(anchor);
  const window = weekWindow(now, timezone);
  const service = fixture.ctx.eventService;
  const occurrences =
    scope === 'group'
      ? service.getEventsForWeekForGroup(GROUP_ID, now, timezone)
      : service.getEventsForWeek(USER_ID, now, timezone);
  return { firstDate: window.firstDate, occurrences };
}

function imageDayIndices(
  occurrences: EventOccurrence[],
  weekStartIso: string,
  timezone: string,
  eventId: number,
  now: Date,
): number[] {
  const job = weekImageJob(occurrences, weekStartIso, timezone, 'en', USER_ID, undefined, { now });
  if (job.type !== 'weekly-overview') throw new Error('Expected the actual weekly image job');
  expect(job.data.days).toHaveLength(7);
  return job.data.days.flatMap((day, index) =>
    day.events.some((event) => String(event.id) === String(eventId)) ? [index] : [],
  );
}

for (const scope of ['personal', 'group'] as const) {
  for (const scenario of scenarios) {
    test(`${scope}: ${scenario.name}`, () => {
      const now = new Date(scenario.beforeMonday);
      setSystemTime(now);
      const fixture = createEventToolFixture();
      try {
        new GroupChatRepository(fixture.db).upsertGroup({ chat_id: GROUP_ID, added_by: USER_ID });
        const event = fixture.ctx.eventService.createEvent({
          user_id: USER_ID,
          title: scenario.name,
          start_at: scenario.start,
          end_at: scenario.end ?? undefined,
          timezone: scenario.eventTimezone,
          all_day: true,
          owner_type: scope === 'group' ? 'group' : 'user',
          group_id: scope === 'group' ? GROUP_ID : undefined,
        });
        expect(event.timezone).toBe(scenario.eventTimezone);
        const current = queryWeek(fixture, scope, scenario.beforeMonday, scenario.recipientTimezone);
        const following = queryWeek(fixture, scope, scenario.afterMonday, scenario.recipientTimezone);
        expect(current.firstDate).toBe('2026-11-16');
        expect(following.firstDate).toBe('2026-11-23');
        expect(current.occurrences.map((occurrence) => occurrence.event.id)).toEqual(
          scenario.currentDays.length > 0 ? [event.id] : [],
        );
        expect(following.occurrences.map((occurrence) => occurrence.event.id)).toEqual(
          scenario.followingDays.length > 0 ? [event.id] : [],
        );
        expect(
          imageDayIndices(current.occurrences, current.firstDate, scenario.recipientTimezone, event.id, now),
        ).toEqual(scenario.currentDays);
        expect(
          imageDayIndices(following.occurrences, following.firstDate, scenario.recipientTimezone, event.id, now),
        ).toEqual(scenario.followingDays);
      } finally {
        fixture.db.close();
        setSystemTime();
      }
    });
  }
}
