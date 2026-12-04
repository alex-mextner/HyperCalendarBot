import { describe, expect, test } from 'bun:test';
import type { CalendarEvent, EventOccurrence } from '../../../src/database/types.ts';
import { weekImageJob } from '../../../src/services/image/render-week.ts';
import type { WeeklyOverviewData } from '../../../src/worker/templates/types.ts';
import { weeklyOverviewTemplate } from '../../../src/worker/templates/weekly-overview.ts';

function occurrence(overrides: Partial<CalendarEvent> = {}): EventOccurrence {
  const event: CalendarEvent = {
    id: 1,
    user_id: 123,
    title: 'Synthetic appointment',
    description: null,
    category: null,
    start_at: '2026-11-18T09:00:00Z',
    end_at: '2026-11-18T10:00:00Z',
    all_day: 0,
    timezone: 'Europe/Belgrade',
    location: null,
    recurrence_rule: null,
    recurrence_end_at: null,
    parent_event_id: null,
    original_start_at: null,
    is_cancelled: 0,
    is_deleted: 0,
    reminder_overrides: null,
    google_event_id: null,
    google_calendar_id: null,
    google_etag: null,
    sync_status: 'local_only',
    sync_version: 0,
    owner_type: 'user',
    group_id: null,
    created_by: 123,
    resolved_address: null,
    latitude: null,
    longitude: null,
    google_maps_url: null,
    location_verified: 0,
    venue_name: null,
    last_synced_at: null,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    ...overrides,
  };
  return { event, occurrence_start: event.start_at, occurrence_end: event.end_at, is_exception: false };
}

function week(
  occurrences: EventOccurrence[],
  options: { start?: string; timezone?: string; now?: string; highlighted?: number[]; locale?: 'ru' | 'en' } = {},
): WeeklyOverviewData {
  const job = weekImageJob(
    occurrences,
    options.start ?? '2026-11-16',
    options.timezone ?? 'Europe/Belgrade',
    options.locale ?? 'en',
    123,
    undefined,
    {
      now: new Date(options.now ?? '2026-11-18T11:00:00Z'),
      highlightedEventIds: new Set(options.highlighted ?? []),
    },
  );
  if (job.type !== 'weekly-overview') throw new Error('Expected a weekly picture');
  return job.data;
}

async function classesFor(html: string, selector: string): Promise<string[][]> {
  const classes: string[][] = [];
  await new HTMLRewriter()
    .on(selector, {
      element(element) {
        classes.push((element.getAttribute('class') ?? '').split(/\s+/));
      },
    })
    .transform(new Response(html))
    .text();
  return classes;
}

describe('current-week picture presentation', () => {
  test('fades past days and completed events while ongoing and future events remain current', () => {
    const data = week([
      occurrence({ id: 1, start_at: '2026-11-16T09:00:00Z', end_at: '2026-11-16T10:00:00Z' }),
      occurrence({ id: 2, end_at: '2026-11-18T11:00:00Z' }),
      occurrence({ id: 3, start_at: '2026-11-18T10:30:00Z', end_at: '2026-11-18T11:30:00Z' }),
      occurrence({ id: 4, start_at: '2026-11-18T12:00:00Z', end_at: '2026-11-18T13:00:00Z' }),
    ]);
    expect(data.todayIndex).toBe(2);
    expect(data.days.map((day) => day.isPast)).toEqual([true, true, false, false, false, false, false]);
    expect(data.days[0]!.events[0]!.isPast).toBe(true);
    expect(data.days[2]!.events.map((event) => event.isPast)).toEqual([true, false, false]);
  });

  test('highlights stable event IDs even with identical titles and retains the state on a past event', () => {
    const data = week([occurrence({ id: 10 }), occurrence({ id: 11 }), occurrence({ id: 12 })], {
      highlighted: [10, 12],
    });
    expect(data.days[2]!.events.map((event) => [event.id, event.isHighlighted, event.isPast])).toEqual([
      [10, true, true],
      [11, false, true],
      [12, true, true],
    ]);
  });

  test('uses the captured local date when UTC has already advanced to the next day', () => {
    const data = week([], { timezone: 'America/Los_Angeles', now: '2026-11-19T02:00:00Z' });
    expect(data.todayIndex).toBe(2);
    expect(data.days.map((day) => day.isPast)).toEqual([true, true, false, false, false, false, false]);
  });

  test('never inserts an out-of-week highlighted event', () => {
    const data = week([occurrence({ id: 99, start_at: '2026-11-23T08:00:00Z', end_at: '2026-11-23T09:00:00Z' })], {
      highlighted: [99],
    });
    expect(data.days.flatMap((day) => day.events)).toEqual([]);
  });

  test('keeps missing-end and point events on their start day while preserving the one-hour display fallback', () => {
    const data = week(
      [
        occurrence({ id: 1, start_at: '2026-11-17T04:30:00Z', end_at: null }),
        occurrence({ id: 2, start_at: '2026-11-17T04:30:00Z', end_at: '2026-11-17T04:30:00Z' }),
        occurrence({ id: 3, start_at: '2026-11-16T04:30:00Z', end_at: null }),
      ],
      { timezone: 'America/New_York', now: '2026-11-17T04:30:00Z' },
    );
    expect(data.days.map((day) => day.eventCount)).toEqual([2, 0, 0, 0, 0, 0, 0]);
    expect(data.days[0]!.events.map((event) => [event.startMinutes, event.endMinutes, event.isPast])).toEqual([
      [1410, 1440, false],
      [1410, 1410, true],
    ]);
  });

  test('fades a missing-end timed event after its one-hour fallback while an explicit point ends at its start', () => {
    const events = [
      occurrence({ id: 1, start_at: '2026-11-18T09:00:00Z', end_at: null }),
      occurrence({ id: 2, start_at: '2026-11-18T09:00:00Z', end_at: '2026-11-18T09:00:00Z' }),
    ];
    const during = week(events, { now: '2026-11-18T09:30:00Z' });
    expect(during.days[2]!.events.map((event) => [event.startMinutes, event.endMinutes, event.isPast])).toEqual([
      [600, 660, false],
      [600, 600, true],
    ]);
    const ended = week(events, { now: '2026-11-18T10:00:00Z' });
    expect(ended.days[2]!.events.map((event) => event.isPast)).toEqual([true, true]);
  });
});

describe('visible local-day segments', () => {
  test('retains an event starting before the week and clips every visible local day', () => {
    const data = week([occurrence({ start_at: '2026-11-16T04:00:00Z', end_at: '2026-11-17T07:00:00Z' })], {
      timezone: 'America/New_York',
      highlighted: [1],
    });
    expect(data.days.map((day) => day.eventCount)).toEqual([1, 1, 0, 0, 0, 0, 0]);
    expect(
      data.days.slice(0, 2).map((day) => {
        const event = day.events[0]!;
        return [event.startMinutes, event.endMinutes, event.isHighlighted];
      }),
    ).toEqual([
      [0, 1440, true],
      [0, 120, true],
    ]);
  });

  test('treats a local-midnight end as exclusive and never leaks beyond Sunday', () => {
    const data = week(
      [
        occurrence({ id: 1, start_at: '2026-11-17T04:00:00Z', end_at: '2026-11-17T05:00:00Z' }),
        occurrence({ id: 2, start_at: '2026-11-23T04:00:00Z', end_at: '2026-11-23T07:00:00Z' }),
      ],
      { timezone: 'America/New_York' },
    );
    expect(data.days.map((day) => day.eventCount)).toEqual([1, 0, 0, 0, 0, 0, 1]);
    expect(data.days[0]!.events[0]).toMatchObject({ startMinutes: 1380, endMinutes: 1440 });
    expect(data.days[6]!.events[0]).toMatchObject({ startMinutes: 1380, endMinutes: 1440 });
  });

  test.each([
    { start: '2026-03-02', from: '2026-03-08T04:30:00Z', to: '2026-03-08T07:30:00Z', endMinutes: 210 },
    { start: '2026-10-26', from: '2026-11-01T03:30:00Z', to: '2026-11-01T07:30:00Z', endMinutes: 150 },
  ])('splits across the DST boundary in the week of $start', ({ start, from, to, endMinutes }) => {
    const data = week([occurrence({ start_at: from, end_at: to })], {
      start,
      timezone: 'America/New_York',
    });
    expect(data.days.map((day) => day.eventCount)).toEqual([0, 0, 0, 0, 0, 1, 1]);
    expect(data.days[5]!.events[0]).toMatchObject({ startMinutes: 1410, endMinutes: 1440 });
    expect(data.days[6]!.events[0]).toMatchObject({ startMinutes: 0, endMinutes });
  });

  test('shows floating all-day dates on their intended dates in a negative timezone', () => {
    const data = week([occurrence({ all_day: 1, start_at: '2026-11-15T00:00:00Z', end_at: '2026-11-18T00:00:00Z' })], {
      timezone: 'America/Los_Angeles',
      now: '2026-11-17T20:00:00Z',
    });
    expect(data.days.map((day) => day.eventCount)).toEqual([1, 1, 0, 0, 0, 0, 0]);
    expect(data.days[0]!.events[0]).toMatchObject({ startMinutes: 0, endMinutes: 1440, isPast: true });
    expect(data.days[1]!.events[0]).toMatchObject({ startMinutes: 0, endMinutes: 1440, isPast: false });
  });

  test('honors local-midnight all-day spans and fades only their past segments', () => {
    const data = week([occurrence({ all_day: 1, start_at: '2026-11-15T23:00:00Z', end_at: '2026-11-19T23:00:00Z' })], {
      highlighted: [1],
    });
    expect(data.days.map((day) => day.eventCount)).toEqual([1, 1, 1, 1, 0, 0, 0]);
    expect(data.days.slice(0, 4).map((day) => [day.events[0]!.isPast, day.events[0]!.isHighlighted])).toEqual([
      [true, true],
      [true, true],
      [false, true],
      [false, true],
    ]);
  });

  test('an all-day event without a later end is a single floating day', () => {
    const data = week(
      [
        occurrence({ id: 1, all_day: 1, start_at: '2026-11-18T00:00:00Z', end_at: null }),
        occurrence({ id: 2, all_day: 1, start_at: '2026-11-18T00:00:00Z', end_at: '2026-11-18T00:00:00Z' }),
      ],
      { timezone: 'America/Los_Angeles', now: '2026-11-18T20:00:00Z' },
    );
    expect(data.days.map((day) => day.eventCount)).toEqual([0, 0, 2, 0, 0, 0, 0]);
    expect(data.days[2]!.events.map((event) => event.isPast)).toEqual([false, false]);
  });
});

describe('weekly image HTML', () => {
  test('applies independent faded and highlighted styles to pills containing their own details', async () => {
    const data = week(
      [
        occurrence({
          id: 1,
          title: '<Past & new>',
          location: '<Room & one>',
          displayMetadata: { invitationStatus: '<Accepted>' },
        }),
        occurrence({
          id: 2,
          title: 'Ongoing',
          start_at: '2026-11-18T10:30:00Z',
          end_at: '2026-11-18T11:30:00Z',
          location: 'Room two',
        }),
      ],
      { highlighted: [1] },
    );
    const html = weeklyOverviewTemplate.render(data);
    const pills = await classesFor(html, '.event-pill');
    const details = await classesFor(html, '.event-pill > .event-card-details');
    expect(pills[0]).toContain('event-pill--past');
    expect(pills[0]).toContain('event-pill--highlighted');
    expect(pills[1]).not.toContain('event-pill--past');
    expect(pills[1]).not.toContain('event-pill--highlighted');
    expect(details).toHaveLength(2);
    expect(await classesFor(html, '.event-pill--past.event-pill--highlighted > .event-card-details')).toHaveLength(1);
    expect(
      await classesFor(html, '.event-pill:not(.event-pill--past):not(.event-pill--highlighted) > .event-card-details'),
    ).toHaveLength(1);
    expect(await classesFor(html, '.agenda-details__item')).toHaveLength(0);
    expect(html).toContain('&lt;Past &amp; new&gt;');
    expect(html).toContain('&lt;Room &amp; one&gt;');
    expect(html).toContain('&lt;Accepted&gt;');
    expect(html).not.toContain('<Past & new>');
  });

  test('marks past columns without fading the entire column and its highlight outline', async () => {
    const html = weeklyOverviewTemplate.render(week([]));
    const columns = await classesFor(html, '.day-column');
    expect(columns.map((classes) => classes.includes('day-column--past'))).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  test('omits weekly presentation states when the optional flags are absent', async () => {
    const data = week([occurrence({ title: 'Plain detail', location: 'Room' })]);
    for (const day of data.days) {
      for (const event of day.events) {
        delete event.isPast;
        delete event.isHighlighted;
      }
    }
    const html = weeklyOverviewTemplate.render(data);
    const pills = await classesFor(html, '.event-pill');
    expect(pills).toHaveLength(1);
    expect(pills[0]).not.toContain('event-pill--past');
    expect(pills[0]).not.toContain('event-pill--highlighted');
    expect(await classesFor(html, '.event-pill > .event-card-details')).toHaveLength(1);
    expect(html).toContain('Plain detail');
    expect(html).toContain('Room');
    expect(html).toContain('📍');
  });
});

describe('timed event continuation labels', () => {
  async function shownTimes(data: WeeklyOverviewData): Promise<string[]> {
    const times: string[] = [];
    await new HTMLRewriter()
      .on('.event-pill__time', {
        element() {
          times.push('');
        },
        text(chunk) {
          times[times.length - 1] += chunk.text;
        },
      })
      .transform(new Response(weeklyOverviewTemplate.render(data)))
      .text();
    return times;
  }

  test('marks every later local-day segment without changing the original start label', async () => {
    const data = week([occurrence({ start_at: '2026-11-16T22:30:00Z', end_at: '2026-11-18T00:30:00Z' })]);
    expect(data.days.slice(0, 3).map((day) => day.events[0]!.continuesFromPreviousDay)).toEqual([false, true, true]);
    expect(await shownTimes(data)).toEqual(['23:30', 'Continued', 'Continued']);
  });

  test('labels a continuation from before Monday in each supported language', async () => {
    const locales: { locale: 'en' | 'ru'; expected: string }[] = [
      { locale: 'en', expected: 'Continued' },
      { locale: 'ru', expected: 'Продолжение' },
    ];
    for (const { locale, expected } of locales) {
      const data = week([occurrence({ start_at: '2026-11-15T22:30:00Z', end_at: '2026-11-16T00:30:00Z' })], { locale });
      expect(data.days[0]!.events[0]!.continuesFromPreviousDay).toBe(true);
      expect(await shownTimes(data)).toEqual([expected]);
    }
  });

  test('keeps a genuine midnight start and all-day events distinct from timed continuations', async () => {
    const data = week([
      occurrence({ id: 1, start_at: '2026-11-17T23:00:00Z', end_at: '2026-11-18T00:00:00Z' }),
      occurrence({ id: 2, all_day: 1, start_at: '2026-11-17T00:00:00Z', end_at: '2026-11-19T00:00:00Z' }),
    ]);
    expect(data.days.flatMap((day) => day.events).map((event) => event.continuesFromPreviousDay)).toEqual([
      false,
      false,
      false,
    ]);
    expect(await shownTimes(data)).toEqual(['00:00']);
  });
});

describe('weekly event text layout', () => {
  test('puts time and continuation labels in separate block rows from event titles', async () => {
    const data = week([
      occurrence({ id: 1, title: 'Overnight trip', start_at: '2026-11-15T22:30:00Z', end_at: '2026-11-16T00:30:00Z' }),
      occurrence({ id: 2, title: 'Ordinary appointment' }),
    ]);
    const labelTags: string[] = [];
    const titleTags: string[] = [];
    await new HTMLRewriter()
      .on('.event-pill__inner > .event-pill__time', {
        element(element) {
          labelTags.push(element.tagName);
        },
      })
      .on('.event-pill__inner > .event-pill__title', {
        element(element) {
          titleTags.push(element.tagName);
        },
      })
      .transform(new Response(weeklyOverviewTemplate.render(data)))
      .text();
    expect(labelTags).toEqual(['div', 'div']);
    expect(titleTags).toEqual(['div', 'div']);
  });
});
