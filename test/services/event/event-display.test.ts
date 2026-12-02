// test/services/event/event-display.test.ts
import { describe, expect, test } from 'bun:test';
import type { CalendarEvent, EventOccurrence } from '../../../src/database/types.ts';
import {
  buildCanonicalEventCard,
  buildEventPicker,
  decideEventDisplay,
  EVENT_PICKER_LIMIT,
  eventAtOccurrenceStart,
  eventForOccurrence,
  eventPickerPrompt,
  formatEventMatchList,
} from '../../../src/services/event/event-display.ts';
import { formatEventDetail } from '../../../src/services/event/formatters.ts';

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 1,
    user_id: 123,
    title: 'Test Event',
    description: null,
    category: null,
    start_at: '2026-03-11T09:00:00Z',
    end_at: '2026-03-11T10:00:00Z',
    all_day: 0,
    timezone: 'UTC',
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
    sync_version: 1,
    owner_type: 'user',
    group_id: null,
    created_by: null,
    resolved_address: null,
    latitude: null,
    longitude: null,
    google_maps_url: null,
    location_verified: 0,
    venue_name: null,
    last_synced_at: null,
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

function makeOccurrence(
  overrides: Partial<CalendarEvent> = {},
  occStart?: string,
  occEnd?: string | null,
): EventOccurrence {
  const event = makeEvent(overrides);
  return {
    event,
    occurrence_start: occStart ?? event.start_at,
    occurrence_end: occEnd === undefined ? event.end_at : occEnd,
    is_exception: false,
  };
}

describe('eventForOccurrence', () => {
  test('projects occurrence start/end onto a copy, leaving other fields alone', () => {
    const occ = makeOccurrence(
      {
        id: 5,
        title: 'Standup',
        recurrence_rule: 'FREQ=WEEKLY',
        start_at: '2026-03-11T09:00:00Z',
        end_at: '2026-03-11T09:30:00Z',
      },
      '2026-03-18T09:00:00Z',
      '2026-03-18T09:30:00Z',
    );
    const projected = eventForOccurrence(occ);
    expect(projected.start_at).toBe('2026-03-18T09:00:00Z');
    expect(projected.end_at).toBe('2026-03-18T09:30:00Z');
    expect(projected.title).toBe('Standup');
    expect(projected.recurrence_rule).toBe('FREQ=WEEKLY');
    // Pure: the source occurrence's event is untouched.
    expect(occ.event.start_at).toBe('2026-03-11T09:00:00Z');
  });

  test('preserves an intentional null occurrence end instead of falling back to the template end', () => {
    const occ = makeOccurrence({ end_at: '2026-03-11T10:00:00Z' }, '2026-03-18T09:00:00Z', null);
    expect(eventForOccurrence(occ).end_at).toBeNull();
  });
});

describe('eventAtOccurrenceStart', () => {
  test('shifts start and preserves the template duration', () => {
    const event = makeEvent({ start_at: '2026-03-11T09:00:00Z', end_at: '2026-03-11T09:30:00Z' });
    const projected = eventAtOccurrenceStart(event, '2026-03-18T09:00:00Z');
    expect(projected.start_at).toBe('2026-03-18T09:00:00Z');
    expect(projected.end_at).toBe('2026-03-18T09:30:00.000Z');
  });

  test('leaves a null end_at as null', () => {
    const event = makeEvent({ end_at: null });
    expect(eventAtOccurrenceStart(event, '2026-03-18T09:00:00Z').end_at).toBeNull();
  });

  test('is pure: never mutates the input event', () => {
    const event = makeEvent({ start_at: '2026-03-11T09:00:00Z' });
    eventAtOccurrenceStart(event, '2026-03-18T09:00:00Z');
    expect(event.start_at).toBe('2026-03-11T09:00:00Z');
  });
});

describe('buildCanonicalEventCard', () => {
  test('text matches formatEventDetail exactly (single source of truth)', () => {
    const event = makeEvent({ id: 42, title: 'Retro' });
    const card = buildCanonicalEventCard(event, 'UTC', 'en');
    expect(card.text).toBe(formatEventDetail(event, 'UTC', 'en'));
  });

  test('no occurrenceDate → plain event-actions keyboard (id-only payload)', () => {
    const event = makeEvent({ id: 42 });
    const card = buildCanonicalEventCard(event, 'UTC', 'en');
    const payloads = JSON.stringify(card.keyboard);
    expect(payloads).toContain('"ee:42"');
    expect(payloads).toContain('"ed:42"');
    expect(payloads).not.toContain(':2026');
  });

  test('occurrenceDate on a recurring series → occurrence-scoped keyboard payload', () => {
    const event = makeEvent({ id: 42, recurrence_rule: 'FREQ=WEEKLY' });
    const card = buildCanonicalEventCard(event, 'UTC', 'en', '2026-03-18T09:00:00Z');
    const payloads = JSON.stringify(card.keyboard);
    expect(payloads).toContain('ee:42:2026-03-18T09:00:00Z');
    expect(payloads).toContain('ed:42:2026-03-18T09:00:00Z');
  });

  test('occurrenceDate on a one-off event → the same id-only payload as /event <id>', () => {
    const event = makeEvent({ id: 42 });
    const card = buildCanonicalEventCard(event, 'UTC', 'en', event.start_at);
    expect(JSON.stringify(card.keyboard)).toBe(JSON.stringify(buildCanonicalEventCard(event, 'UTC', 'en').keyboard));
  });

  test('a confirmed place adds the Map button after Edit/Delete', () => {
    const event = makeEvent({ id: 42, location: 'Cafe', latitude: 44.8, longitude: 20.4, location_verified: 1 });
    const payloads = JSON.stringify(buildCanonicalEventCard(event, 'UTC', 'en').keyboard);
    expect(payloads).toContain('"ev_map:42"');
  });

  test('an unconfirmed place gets no Map button', () => {
    const event = makeEvent({ id: 42, location: 'Cafe', latitude: 44.8, longitude: 20.4, location_verified: 0 });
    expect(JSON.stringify(buildCanonicalEventCard(event, 'UTC', 'en').keyboard)).not.toContain('"ev_map:42"');
  });
});

describe('formatEventMatchList', () => {
  test('numbers the matches, escapes titles and names an all-day event as such', () => {
    const occs = [
      makeOccurrence({ id: 1, title: 'Holiday', all_day: 1 }, '2026-03-18T00:00:00Z'),
      makeOccurrence({ id: 2, title: 'A & B' }, '2026-03-18T15:00:00Z'),
    ];
    expect(formatEventMatchList(occs, 'UTC', 'en')).toBe(
      '2 events match:\n\n1. all day — Holiday\n2. 15:00 — A &amp; B',
    );
  });

  test('lists only the first ten and says how many matched', () => {
    const occs = Array.from({ length: 12 }, (_, i) =>
      makeOccurrence({ id: i + 1, title: `E${i + 1}` }, `2026-03-18T${String(i + 8).padStart(2, '0')}:00:00Z`),
    );
    const text = formatEventMatchList(occs, 'UTC', 'ru');
    expect(text.startsWith('Подходящих событий: 12, вот первые 10:')).toBe(true);
    expect(text).toContain('10. 17:00 — E10');
    expect(text).not.toContain('E11');
  });
});

describe('eventPickerPrompt', () => {
  test('plain question up to the limit, the total beyond it', () => {
    expect(eventPickerPrompt(EVENT_PICKER_LIMIT, 'en')).toBe('Which event? Tap one:');
    expect(eventPickerPrompt(EVENT_PICKER_LIMIT + 3, 'en')).toContain('13 events match; here are the first 10');
  });
});

describe('buildEventPicker day labels', () => {
  test('matches on one local day show only the time', () => {
    const occs = [
      makeOccurrence({ id: 1, title: 'Standup' }, '2026-03-18T09:00:00Z'),
      makeOccurrence({ id: 2, title: 'Retro' }, '2026-03-18T15:00:00Z'),
    ];
    const labels = JSON.stringify(buildEventPicker(occs, 'UTC', 'ev', 'en'));
    expect(labels).toContain('"1. 09:00 Standup"');
    expect(labels).toContain('"2. 15:00 Retro"');
  });

  test('matches on different local days name the day of each', () => {
    const occs = [
      makeOccurrence({ id: 7, title: 'Standup' }, '2026-03-18T09:00:00Z'),
      makeOccurrence({ id: 7, title: 'Standup' }, '2026-03-25T09:00:00Z'),
    ];
    const labels = JSON.stringify(buildEventPicker(occs, 'UTC', 'ev', 'en'));
    expect(labels).toContain('"1. Wed 18 09:00 Standup"');
    expect(labels).toContain('"2. Wed 25 09:00 Standup"');
  });

  test("days are the viewer's local days, not UTC days", () => {
    // 23:30 UTC on the 18th is already the 19th in Tokyo; 01:00 UTC on the 19th is the 19th too.
    const occs = [
      makeOccurrence({ id: 1, title: 'Late' }, '2026-03-18T23:30:00Z'),
      makeOccurrence({ id: 2, title: 'Early' }, '2026-03-19T01:00:00Z'),
    ];
    const labels = JSON.stringify(buildEventPicker(occs, 'Asia/Tokyo', 'ev', 'en'));
    expect(labels).toContain('"1. 08:30 Late"');
    expect(labels).toContain('"2. 10:00 Early"');
  });
});

describe('buildEventPicker', () => {
  test('labels each button with the occurrence time, not the template hour', () => {
    const occs = [
      makeOccurrence({ id: 1, title: 'Standup' }, '2026-03-18T09:00:00Z'),
      makeOccurrence({ id: 2, title: 'Retro' }, '2026-03-18T15:00:00Z'),
    ];
    const kb = buildEventPicker(occs, 'UTC', 'ev', 'en');
    const text = JSON.stringify(kb);
    expect(text).toContain('09:00');
    expect(text).toContain('15:00');
  });

  test('each row payload carries id:occurrenceStart, not just the event id', () => {
    const occs = [makeOccurrence({ id: 7 }, '2026-03-18T09:00:00Z')];
    const kb = buildEventPicker(occs, 'UTC', 'ev', 'en');
    expect(JSON.stringify(kb)).toContain('"ev:7:2026-03-18T09:00:00Z"');
  });

  test('two occurrences of the same series get distinct payloads, not deduplicated to one button', () => {
    const occs = [
      makeOccurrence({ id: 7, title: 'Standup' }, '2026-03-18T09:00:00Z'),
      makeOccurrence({ id: 7, title: 'Standup' }, '2026-03-25T09:00:00Z'),
    ];
    const kb = buildEventPicker(occs, 'UTC', 'ev', 'en');
    const text = JSON.stringify(kb);
    expect(text).toContain('"ev:7:2026-03-18T09:00:00Z"');
    expect(text).toContain('"ev:7:2026-03-25T09:00:00Z"');
  });
});

describe('decideEventDisplay', () => {
  test('no occurrences → empty', () => {
    expect(decideEventDisplay([])).toEqual({ kind: 'empty' });
  });

  test('exactly one occurrence → single, with its occurrence date', () => {
    const occ = makeOccurrence({ id: 7 }, '2026-03-18T09:00:00Z', '2026-03-18T09:30:00Z');
    const decision = decideEventDisplay([occ]);
    expect(decision.kind).toBe('single');
    if (decision.kind === 'single') {
      expect(decision.event.id).toBe(7);
      expect(decision.event.start_at).toBe('2026-03-18T09:00:00Z');
      expect(decision.occurrenceDate).toBe('2026-03-18T09:00:00Z');
    }
  });

  test('two or more occurrences → multiple, never the first guess', () => {
    const occs = [makeOccurrence({ id: 1 }, '2026-03-18T09:00:00Z'), makeOccurrence({ id: 2 }, '2026-03-18T15:00:00Z')];
    const decision = decideEventDisplay(occs);
    expect(decision).toEqual({ kind: 'multiple', occurrences: occs });
  });
});
