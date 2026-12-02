import { describe, expect, test } from 'bun:test';
import type { CalendarEvent } from '../../../src/database/types.ts';
import { expandRecurrence } from '../../../src/services/event/recurrence.ts';

function makeTemplate(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 1,
    user_id: 123,
    title: 'Daily standup',
    description: null,
    category: null,
    start_at: '2026-03-01T09:00:00Z',
    end_at: '2026-03-01T09:30:00Z',
    all_day: 0,
    timezone: 'UTC',
    location: null,
    recurrence_rule: 'FREQ=DAILY',
    recurrence_end_at: null,
    parent_event_id: null,
    original_start_at: null,
    is_cancelled: 0,
    is_deleted: 0,
    reminder_overrides: null,
    google_event_id: null,
    google_calendar_id: null,
    google_etag: null,
    sync_status: 'local_only' as const,
    sync_version: 0,
    owner_type: 'user' as const,
    group_id: null,
    created_by: null,
    resolved_address: null,
    latitude: null,
    longitude: null,
    google_maps_url: null,
    location_verified: 0,
    venue_name: null,
    last_synced_at: null,
    created_at: '2026-03-01T00:00:00Z',
    updated_at: '2026-03-01T00:00:00Z',
    ...overrides,
  };
}

describe('expandRecurrence', () => {
  test('expands daily rule within range', () => {
    const template = makeTemplate({ recurrence_rule: 'FREQ=DAILY' });
    const occurrences = expandRecurrence(template, [], '2026-03-10T00:00:00Z', '2026-03-12T23:59:59Z');
    expect(occurrences.length).toBe(3);
    expect(occurrences[0]!.occurrence_start).toContain('2026-03-10T09:00');
    expect(occurrences[0]!.is_exception).toBe(false);
  });

  test('expands weekly rule with BYDAY', () => {
    const template = makeTemplate({
      start_at: '2026-03-02T09:00:00Z',
      recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR',
    });
    const occurrences = expandRecurrence(template, [], '2026-03-09T00:00:00Z', '2026-03-15T23:59:59Z');
    expect(occurrences.length).toBe(3);
  });

  test('respects COUNT limit', () => {
    const template = makeTemplate({ recurrence_rule: 'FREQ=DAILY;COUNT=5' });
    const occurrences = expandRecurrence(template, [], '2026-03-01T00:00:00Z', '2026-12-31T23:59:59Z');
    expect(occurrences.length).toBe(5);
  });

  test('applies exception (modified occurrence)', () => {
    const template = makeTemplate({ recurrence_rule: 'FREQ=DAILY' });
    const exceptions: CalendarEvent[] = [
      {
        ...makeTemplate({ id: 2, title: 'Modified standup' }),
        parent_event_id: 1,
        original_start_at: '2026-03-11T09:00:00Z',
        start_at: '2026-03-11T10:00:00Z',
        recurrence_rule: null,
      },
    ];
    const occurrences = expandRecurrence(template, exceptions, '2026-03-10T00:00:00Z', '2026-03-12T23:59:59Z');
    const mar11 = occurrences.find((o) => o.occurrence_start.includes('2026-03-11'));
    expect(mar11).toBeDefined();
    expect(mar11!.event.title).toBe('Modified standup');
    expect(mar11!.is_exception).toBe(true);
  });

  test('applies cancelled exception', () => {
    const template = makeTemplate({ recurrence_rule: 'FREQ=DAILY' });
    const exceptions: CalendarEvent[] = [
      {
        ...makeTemplate({ id: 2, is_cancelled: 1 }),
        parent_event_id: 1,
        original_start_at: '2026-03-11T09:00:00Z',
        recurrence_rule: null,
      },
    ];
    const occurrences = expandRecurrence(template, exceptions, '2026-03-10T00:00:00Z', '2026-03-12T23:59:59Z');
    expect(occurrences.length).toBe(2);
  });

  test('computes occurrence_end from template duration', () => {
    const template = makeTemplate({
      recurrence_rule: 'FREQ=DAILY',
      end_at: '2026-03-01T09:30:00Z',
    });
    const occurrences = expandRecurrence(template, [], '2026-03-10T00:00:00Z', '2026-03-10T23:59:59Z');
    expect(occurrences[0]!.occurrence_end).toContain('2026-03-10T09:30');
  });

  test('returns empty array for invalid start_at date instead of crashing', () => {
    const template = makeTemplate({
      start_at: '2027-00-00T00:00:00Z',
      recurrence_rule: 'FREQ=YEARLY',
    });
    const occurrences = expandRecurrence(template, [], '2026-03-01T00:00:00Z', '2027-12-31T23:59:59Z');
    expect(occurrences).toEqual([]);
  });

  describe('DST handling with TZID', () => {
    // Europe/Belgrade: UTC+1 winter, UTC+2 summer. DST switch 2026: last Sunday of March = March 29.
    // At 2:00 AM CET, clocks move forward to 3:00 AM CEST.

    test('weekly event preserves local time across DST transition', () => {
      // English lesson at 12:30 Belgrade time, created in winter (UTC+1)
      // 12:30 CET = 11:30 UTC
      const template = makeTemplate({
        start_at: '2026-01-05T11:30:00Z', // Monday, 12:30 Belgrade (CET, UTC+1)
        end_at: '2026-01-05T12:30:00Z', // 13:30 Belgrade
        timezone: 'Europe/Belgrade',
        recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO',
      });

      // Before DST (March 23, still winter)
      const beforeDst = expandRecurrence(template, [], '2026-03-23T00:00:00Z', '2026-03-23T23:59:59Z');
      expect(beforeDst.length).toBe(1);
      // 12:30 CET = 11:30 UTC
      expect(beforeDst[0]!.occurrence_start).toContain('2026-03-23T11:30');
      expect(beforeDst[0]!.occurrence_end).toContain('2026-03-23T12:30');

      // After DST (March 30, summer time)
      const afterDst = expandRecurrence(template, [], '2026-03-30T00:00:00Z', '2026-03-30T23:59:59Z');
      expect(afterDst.length).toBe(1);
      // 12:30 CEST = 10:30 UTC (NOT 11:30 UTC — that would be 13:30 local)
      expect(afterDst[0]!.occurrence_start).toContain('2026-03-30T10:30');
      expect(afterDst[0]!.occurrence_end).toContain('2026-03-30T11:30');
    });

    test('daily event adjusts UTC time on DST boundary day', () => {
      // 09:00 Belgrade time, created in winter
      // 09:00 CET = 08:00 UTC
      const template = makeTemplate({
        start_at: '2026-03-01T08:00:00Z', // 09:00 Belgrade (CET)
        end_at: '2026-03-01T08:30:00Z',
        timezone: 'Europe/Belgrade',
        recurrence_rule: 'FREQ=DAILY',
      });

      // March 28 (winter) and March 30 (summer)
      const occs = expandRecurrence(template, [], '2026-03-28T00:00:00Z', '2026-03-30T23:59:59Z');
      expect(occs.length).toBe(3);

      // March 28: CET (UTC+1) → 09:00 local = 08:00 UTC
      expect(occs[0]!.occurrence_start).toContain('2026-03-28T08:00');
      // March 29 (DST transition day): CEST (UTC+2) → 09:00 local = 07:00 UTC
      expect(occs[1]!.occurrence_start).toContain('2026-03-29T07:00');
      // March 30: CEST (UTC+2) → 09:00 local = 07:00 UTC
      expect(occs[2]!.occurrence_start).toContain('2026-03-30T07:00');
    });

    test('exception matches occurrence across DST transition by local date', () => {
      const template = makeTemplate({
        start_at: '2026-01-05T11:30:00Z', // 12:30 Belgrade (CET)
        end_at: '2026-01-05T12:30:00Z',
        timezone: 'Europe/Belgrade',
        recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO',
      });

      // Exception was created before DST fix — stored with old UTC time (11:30 UTC)
      // but the occurrence after fix is at 10:30 UTC. Should still match by local date.
      const exceptions: CalendarEvent[] = [
        {
          ...makeTemplate({
            id: 2,
            title: 'English (rescheduled)',
            start_at: '2026-03-30T09:00:00Z', // moved to 11:00 Belgrade
            end_at: '2026-03-30T10:00:00Z',
          }),
          parent_event_id: 1,
          original_start_at: '2026-03-30T11:30:00Z', // old UTC (pre-DST-fix value)
          recurrence_rule: null,
        },
      ];

      const occs = expandRecurrence(template, exceptions, '2026-03-30T00:00:00Z', '2026-03-30T23:59:59Z');
      expect(occs.length).toBe(1);
      expect(occs[0]!.event.title).toBe('English (rescheduled)');
      expect(occs[0]!.is_exception).toBe(true);
    });

    test('cancelled exception works across DST transition', () => {
      const template = makeTemplate({
        start_at: '2026-01-05T11:30:00Z',
        timezone: 'Europe/Belgrade',
        recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO',
      });

      const exceptions: CalendarEvent[] = [
        {
          ...makeTemplate({ id: 2, is_cancelled: 1 }),
          parent_event_id: 1,
          original_start_at: '2026-03-30T11:30:00Z', // old UTC
          recurrence_rule: null,
        },
      ];

      const occs = expandRecurrence(template, exceptions, '2026-03-30T00:00:00Z', '2026-03-30T23:59:59Z');
      expect(occs.length).toBe(0);
    });

    test('all-day recurring events stay in UTC (no TZID)', () => {
      const template = makeTemplate({
        start_at: '2026-03-01T00:00:00Z',
        end_at: '2026-03-02T00:00:00Z',
        all_day: 1,
        timezone: 'Europe/Belgrade',
        recurrence_rule: 'FREQ=DAILY',
      });

      const occs = expandRecurrence(template, [], '2026-03-28T00:00:00Z', '2026-03-30T23:59:59Z');
      expect(occs.length).toBe(3);
      // All-day events keep midnight UTC regardless of DST
      expect(occs[0]!.occurrence_start).toContain('2026-03-28T00:00');
      expect(occs[1]!.occurrence_start).toContain('2026-03-29T00:00');
      expect(occs[2]!.occurrence_start).toContain('2026-03-30T00:00');
    });
  });
});

for (const [timezone, start_at, next] of [
  ['Etc/GMT+12', '2026-06-30T12:00:00.000Z', '2026-07-01T12:00:00.000Z'],
  ['Pacific/Kiritimati', '2026-06-29T10:00:00.000Z', '2026-06-30T10:00:00.000Z'],
  ['America/Los_Angeles', '2026-03-07T17:00:00.000Z', '2026-03-08T16:00:00.000Z'],
  ['Europe/Belgrade', '2026-03-28T11:30:00.000Z', '2026-03-29T10:30:00.000Z'],
]) {
  test(`recurrence reconstructs the intended LOCAL calendar day: ${timezone}`, () => {
    const template = makeTemplate({ timezone, start_at, end_at: null, recurrence_rule: 'FREQ=DAILY;COUNT=2' });
    const first = Date.parse(start_at!);
    const result = expandRecurrence(
      template,
      [],
      new Date(first - 86400000).toISOString(),
      new Date(first + 3 * 86400000).toISOString(),
    );
    expect(result.map((occurrence) => occurrence.occurrence_start)).toEqual([start_at!, next!]);
  });
}

// GH-671: all-day dates are stored as the local midnight in UTC. Repeating that raw
// instant across the 2026-10-25 Europe shift put every later occurrence on the
// previous local evening (Sunday 23:00 instead of Monday 00:00 in Belgrade).
describe('all-day series keep their local date across DST shifts', () => {
  const weeklyMonday = (start_at: string) =>
    makeTemplate({
      all_day: 1,
      timezone: 'Europe/Belgrade',
      start_at,
      end_at: new Date(Date.parse(start_at) + 86_400_000).toISOString(),
      recurrence_rule: 'FREQ=WEEKLY',
    });

  test('autumn shift: Monday 2026-10-26 starts at Belgrade midnight', () => {
    const template = weeklyMonday('2026-10-18T22:00:00.000Z'); // Mon 2026-10-19 00:00 CEST
    const result = expandRecurrence(template, [], '2026-10-18T00:00:00Z', '2026-11-03T00:00:00Z');
    expect(result.map((occurrence) => occurrence.occurrence_start)).toEqual([
      '2026-10-18T22:00:00.000Z',
      '2026-10-25T23:00:00.000Z',
      '2026-11-01T23:00:00.000Z',
    ]);
  });

  test('a single local Monday after the shift contains that Monday only', () => {
    const template = weeklyMonday('2026-10-18T22:00:00.000Z');
    // Belgrade Monday 2026-10-26 = [25T23:00Z, 26T23:00Z)
    const monday = expandRecurrence(template, [], '2026-10-25T23:00:00.000Z', '2026-10-26T22:59:59.999Z');
    expect(monday.map((occurrence) => occurrence.occurrence_start)).toEqual(['2026-10-25T23:00:00.000Z']);
    // Belgrade Sunday 2026-10-25 = [24T22:00Z, 25T23:00Z)
    const sunday = expandRecurrence(template, [], '2026-10-24T22:00:00.000Z', '2026-10-25T22:59:59.999Z');
    expect(sunday).toEqual([]);
  });

  test('spring shift: Monday 2026-03-30 starts at Belgrade midnight', () => {
    const template = weeklyMonday('2026-03-22T23:00:00.000Z'); // Mon 2026-03-23 00:00 CET
    const result = expandRecurrence(template, [], '2026-03-22T00:00:00Z', '2026-04-01T00:00:00Z');
    expect(result.map((occurrence) => occurrence.occurrence_start)).toEqual([
      '2026-03-22T23:00:00.000Z',
      '2026-03-29T22:00:00.000Z',
    ]);
  });

  test('an exception saved at the old drifted instant still replaces its Monday', () => {
    const template = weeklyMonday('2026-10-18T22:00:00.000Z');
    const cancelled = {
      ...makeTemplate({ id: 2, all_day: 1, timezone: 'Europe/Belgrade', is_cancelled: 1 }),
      parent_event_id: 1,
      original_start_at: '2026-10-25T22:00:00.000Z', // Sunday 23:00 CET, what the old expansion produced
    };
    const result = expandRecurrence(template, [cancelled], '2026-10-18T00:00:00Z', '2026-11-03T00:00:00Z');
    expect(result.map((occurrence) => occurrence.occurrence_start)).toEqual([
      '2026-10-18T22:00:00.000Z',
      '2026-11-01T23:00:00.000Z',
    ]);
  });

  test('UTC all-day series are unchanged', () => {
    const template = makeTemplate({
      all_day: 1,
      timezone: 'UTC',
      start_at: '2026-10-19T00:00:00.000Z',
      end_at: '2026-10-20T00:00:00.000Z',
      recurrence_rule: 'FREQ=WEEKLY',
    });
    const result = expandRecurrence(template, [], '2026-10-18T00:00:00Z', '2026-11-03T00:00:00Z');
    expect(result.map((occurrence) => occurrence.occurrence_start)).toEqual([
      '2026-10-19T00:00:00.000Z',
      '2026-10-26T00:00:00.000Z',
      '2026-11-02T00:00:00.000Z',
    ]);
  });
});

test('a timed series just after local midnight keeps its local day across the autumn shift', () => {
  // Mon 00:30 CEST = Sun 22:30Z; after the shift the raw 22:30Z is Sunday 23:30 CET.
  const template = makeTemplate({
    timezone: 'Europe/Belgrade',
    start_at: '2026-10-18T22:30:00.000Z',
    end_at: null,
    recurrence_rule: 'FREQ=WEEKLY;COUNT=2',
  });
  const result = expandRecurrence(template, [], '2026-10-18T00:00:00Z', '2026-10-30T00:00:00Z');
  expect(result.map((occurrence) => occurrence.occurrence_start)).toEqual([
    '2026-10-18T22:30:00.000Z',
    '2026-10-25T23:30:00.000Z',
  ]);
});

// Before 2026-10-07, timed series in negative-offset zones were shown one local day
// early, and edits/cancellations saved that shifted day as original_start_at.
describe('exceptions saved by the old one-day-early expansion', () => {
  const losAngeles = (recurrence_rule: string) =>
    makeTemplate({
      timezone: 'America/Los_Angeles',
      start_at: '2026-09-01T16:00:00.000Z', // Tue 09:00 PDT
      end_at: '2026-09-01T17:00:00.000Z',
      recurrence_rule,
    });
  const legacyCancel = {
    ...makeTemplate({ id: 2, timezone: 'America/Los_Angeles', is_cancelled: 1 }),
    parent_event_id: 1,
    original_start_at: '2026-09-07T16:00:00.000Z', // Mon 09:00 PDT, shown for Tue 2026-09-08
  };

  test('weekly: still cancels the real Tuesday it was shown for', () => {
    const result = expandRecurrence(
      losAngeles('FREQ=WEEKLY'),
      [legacyCancel],
      '2026-09-01T00:00:00Z',
      '2026-09-16T00:00:00Z',
    );
    expect(result.map((occurrence) => occurrence.occurrence_start)).toEqual([
      '2026-09-01T16:00:00.000Z',
      '2026-09-15T16:00:00.000Z',
    ]);
  });

  test('daily: stays on the Monday occurrence instead of cancelling two days', () => {
    const result = expandRecurrence(
      losAngeles('FREQ=DAILY'),
      [legacyCancel],
      '2026-09-06T00:00:00Z',
      '2026-09-09T23:00:00Z',
    );
    expect(result.map((occurrence) => occurrence.occurrence_start)).toEqual([
      '2026-09-06T16:00:00.000Z',
      '2026-09-08T16:00:00.000Z',
      '2026-09-09T16:00:00.000Z',
    ]);
  });
});
