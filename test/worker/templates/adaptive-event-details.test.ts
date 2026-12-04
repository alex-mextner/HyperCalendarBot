import { describe, expect, test } from 'bun:test';
import type { CalendarEvent } from '../../../src/database/types.ts';
import {
  mapDailyAgendaData,
  mapEventCardData,
  mapMonthlyCalendarData,
  mapWeeklyOverviewData,
} from '../../../src/services/image/data-mapper.ts';
import { dailyAgendaTemplate } from '../../../src/worker/templates/daily-agenda.ts';
import { eventCardTemplate } from '../../../src/worker/templates/event-card.ts';
import { renderEventDetails, renderEventIndicators } from '../../../src/worker/templates/event-details.ts';
import { monthlyCalendarTemplate } from '../../../src/worker/templates/monthly-calendar.ts';
import { THEME_LIGHT } from '../../../src/worker/templates/themes.ts';
import { weeklyOverviewTemplate } from '../../../src/worker/templates/weekly-overview.ts';
import { agendaEvent } from '../../fixtures/agenda269.ts';

const names = ['day', 'week', 'month', 'event-card'] as const;
type PictureName = (typeof names)[number];

function picture(name: PictureName, extra: Partial<CalendarEvent> = {}) {
  const event = agendaEvent({
    title: 'Workshop',
    start_at: '2026-03-11T09:00:00.000Z',
    end_at: '2026-03-11T11:00:00.000Z',
    location: 'Room <one> & two',
    description: 'Review the agenda <script>unsafe()</script>',
    displayMetadata: {
      invitationStatus: 'Alice: ✅ accepted; Bob: ⏳ pending',
      invitationSummary: [
        { status: 'accepted', count: 1 },
        { status: 'pending', count: 1 },
      ],
    },
    ...extra,
  });
  const occurrence = { event, occurrence_start: event.start_at, occurrence_end: event.end_at, is_exception: false };
  const common = { timezone: 'UTC', locale: 'en' as const, theme: THEME_LIGHT };
  const occurrencesByDay = new Map([['2026-03-11', [occurrence]]]);
  if (name === 'day') {
    const data = mapDailyAgendaData({ ...common, occurrences: [occurrence], dateIso: '2026-03-11' });
    return { html: dailyAgendaTemplate.render(data), selector: event.all_day ? '.allday__item' : '.event-block', data };
  }
  if (name === 'week') {
    const data = mapWeeklyOverviewData({ ...common, occurrencesByDay, weekStartIso: '2026-03-09' });
    return { html: weeklyOverviewTemplate.render(data), selector: '.event-pill', data };
  }
  if (name === 'month') {
    const data = mapMonthlyCalendarData({ ...common, occurrencesByDay, year: 2026, month: 2 });
    return { html: monthlyCalendarTemplate.render(data), selector: '.ev-dot', data };
  }
  const data = mapEventCardData({ ...common, occurrence });
  return { html: eventCardTemplate.render(data), selector: '.card', data };
}

async function inside(html: string, selector: string): Promise<string[]> {
  const values: string[] = [];
  await new HTMLRewriter()
    .on(selector, {
      element() {
        values.push('');
      },
      text(chunk) {
        values[values.length - 1] += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  return values;
}

describe('calendar details stay inside their event cards', () => {
  for (const name of names) {
    test(`${name} carries escaped description, location and supplied invitee status in the card`, async () => {
      const { html, selector, data } = picture(name);
      const cards = await inside(html, selector);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toContain('Review the agenda');
      expect(cards[0]).toContain('Room');
      expect(cards[0]).toContain('Alice');
      expect(cards[0]).toContain('accepted');
      expect(cards[0]).toContain('pending');
      expect(JSON.stringify(data)).toContain('Review the agenda');
      expect(html).toContain('&lt;script&gt;unsafe()&lt;/script&gt;');
      expect(html).toContain('Room &lt;one&gt; &amp; two');
      expect(html).not.toContain('<script>unsafe()');
    });

    test(`${name} keeps missing and whitespace optional fields quiet`, async () => {
      const { html, selector } = picture(name, { location: ' ', description: ' \n ', displayMetadata: undefined });
      const cards = await inside(html, selector);
      expect(cards).toHaveLength(1);
      expect(cards[0]).not.toMatch(/📍|📝|✉|👥|undefined|null/);
    });
  }

  for (const name of ['day', 'week', 'month'] as const) {
    test(`${name} shows a personal invitation status without claiming a full invitee count`, async () => {
      const { html, selector } = picture(name, {
        location: null,
        description: null,
        displayMetadata: {
          invitationStatus: 'Your invitation: ✅ accepted; Organizer: Owner',
          invitationSummary: [{ status: 'accepted', count: 1 }],
          invitationSummaryScope: 'self',
        },
      });
      const chips = await inside(html, `${selector} .event-card-chip`);
      expect(chips.join('')).toContain('✅');
      expect(chips.join('')).not.toContain('👥');
      expect(await inside(html, `${selector} .event-card-chip__count`)).toEqual([]);
      expect((await inside(html, selector))[0]).toContain('Your invitation');
    });
    test(`${name} does not repeat events in a list below the calendar`, async () => {
      const { html } = picture(name);
      expect(await inside(html, '.agenda-details')).toHaveLength(0);
      expect(await inside(html, 'h2')).not.toContain('Event details');
    });
  }

  test('all-day details belong to the all-day card', async () => {
    const { html, selector } = picture('day', { all_day: 1 });
    const cards = await inside(html, selector);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain('Review the agenda');
    expect(cards[0]).toContain('Alice');
    expect(cards[0]).toContain('Room');
    expect(await inside(html, '.agenda-details')).toHaveLength(0);
  });
});

for (const scope of [undefined, 'full'] as const) {
  test(`full invitation counts remain available for ${scope ?? 'legacy'} metadata`, () => {
    const html = renderEventIndicators(
      {
        displayMetadata: {
          invitationSummary: [{ status: 'accepted', count: 3 }],
          invitationSummaryScope: scope,
        },
      },
      'en',
    );
    expect(html).toContain('Invitees: 3');
    expect(html).toContain('👥');
    expect(html).toContain('Accepted: 3');
  });
}

for (const [locale, label] of [
  ['en', 'Your status: Accepted'],
  ['ru', 'Ваш статус: Принято'],
] as const) {
  test(`self-only summary without legacy text keeps its personal scope in ${locale}`, () => {
    const event: Partial<CalendarEvent> = {
      displayMetadata: {
        invitationSummary: [{ status: 'accepted', count: 1 }],
        invitationSummaryScope: 'self',
      },
    };
    const html = renderEventDetails({ displayMetadata: event.displayMetadata }, locale);
    expect(html).toContain(label);
    expect(html).not.toContain('👥');
    expect(html).not.toContain('event-card-chip__count');
  });
}

for (const scope of [undefined, 'full', 'self'] as const) {
  test(`an explicitly empty ${scope ?? 'legacy'} summary stays quiet`, () => {
    const event = {
      displayMetadata: {
        invitationStatus: 'No invitations',
        invitationSummary: [],
        invitationSummaryScope: scope,
      },
    };
    expect(renderEventIndicators(event, 'en')).toBe('');
    expect(renderEventDetails(event, 'en')).toBe('');
  });
}

test('quoted invitation and detail text stays inside attributes', async () => {
  const quoted = '" autofocus onfocus="alert(\'quoted\')"';
  const html = renderEventDetails(
    { location: quoted, description: quoted, displayMetadata: { invitationStatus: quoted } },
    'en',
  );
  expect(html).toContain('&quot; autofocus onfocus=&quot;alert(&#39;quoted&#39;)&quot;');
  let checked = 0;
  await new HTMLRewriter()
    .on('.event-card-chip, .event-card-details__row', {
      element(element) {
        expect(element.getAttribute('onfocus')).toBeNull();
        expect(element.getAttribute('autofocus')).toBeNull();
        expect(element.getAttribute('title')).toContain('onfocus=');
        if (element.getAttribute('class') === 'event-card-chip') {
          expect(element.getAttribute('aria-label')).toContain('onfocus=');
        }
        checked++;
      },
    })
    .transform(new Response(html))
    .text();
  expect(checked).toBe(6);
});
