import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { resolveTurnDayReferences } from '../../../../src/services/ai/day-reference-guard.ts';
import { handleCreateEvent } from '../../../../src/services/ai/tool-handlers/events/create.ts';
import { handleRenderDayImage } from '../../../../src/services/ai/tool-handlers/render.ts';
import { flushCreationPreviews } from '../../../../src/services/image/creation-preview.ts';
import type { ImageRenderJob } from '../../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../../fixtures/image-delivery.ts';
import { png } from '../../../fixtures/png.ts';
import { createEventToolFixture } from './events-fixtures.ts';

afterEach(() => setSystemTime());

test.each([
  '2026-11-15',
  '15.11.2026',
  'November 15, 2026',
])('an explicit outside-week date survives crossing and newer creations (%s)', async (dateText) => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  const { ctx, db } = createEventToolFixture();
  ctx.user.language = 'en';
  ctx.messageText = `Create the confirmed event on ${dateText} and another on 2026-11-19, then show me ${dateText}.`;
  ctx.dayReferences = resolveTurnDayReferences(ctx.messageText, [], new Date(), ctx.user.timezone);
  expect(ctx.dayReferences).toBeNull();
  const rendered: ImageRenderJob[] = [];
  const photos: { id: number; filename: string }[] = [];
  const pins: number[] = [];
  const unpins: number[] = [];
  const { delivery } = makeImageDelivery(async (job) => {
    rendered.push(job);
    return png();
  });
  ctx.imageDelivery = delivery;
  ctx.sender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
    sendPhoto: async (_chatId, file) => {
      const id = 100 + photos.length;
      photos.push({ id, filename: file.name });
      return { message_id: id };
    },
  };
  delivery.attachTransport({
    sendImage: async () => 99,
    notify: async () => {},
    pinMessage: async (_chatId, id) => {
      pins.push(id);
      return true;
    },
    unpinMessage: async (_chatId, id) => {
      unpins.push(id);
      return true;
    },
  });

  try {
    const sunday = await handleCreateEvent(ctx, {
      title: 'Sunday overnight',
      start_at: '2026-11-15T22:00:00Z',
      end_at: '2026-11-16T02:00:00Z',
      force: true,
    });
    const thursday = await handleCreateEvent(ctx, {
      title: 'Thursday creation',
      start_at: '2026-11-19T13:00:00Z',
      end_at: '2026-11-19T14:00:00Z',
    });
    expect(sunday.success).toBe(true);
    expect(thursday.success).toBe(true);
    expect(ctx.changedDays).toEqual(new Set(['2026-11-15', '2026-11-19']));

    const requested = await handleRenderDayImage(ctx, { date: '2026-11-15' });
    await delivery.whenIdle();
    expect(requested.success).toBe(true);
    expect(rendered.map((job) => job.type)).toEqual(['daily-agenda']);
    const day = rendered[0];
    if (day?.type !== 'daily-agenda') throw new Error('Expected the explicitly requested Sunday');
    expect(day.data.date).toBe('2026-11-15');
    expect(day.data.timedEvents.map((event) => event.title)).toEqual(['Sunday overnight']);
    expect(photos).toEqual([{ id: 100, filename: 'day.png' }]);
    expect(pins).toEqual([]);

    await flushCreationPreviews(ctx);
    await delivery.whenIdle();
    expect(rendered.map((job) => job.type)).toEqual(['daily-agenda', 'weekly-overview']);
    const week = rendered[1];
    if (week?.type !== 'weekly-overview') throw new Error('Expected the current Monday–Sunday week');
    expect(week.data.days.flatMap((day) => day.events).map((event) => [event.title, event.isHighlighted])).toEqual([
      ['Sunday overnight', true],
      ['Thursday creation', true],
    ]);
    expect(photos).toEqual([
      { id: 100, filename: 'day.png' },
      { id: 101, filename: 'week.png' },
    ]);
    expect(pins).toEqual([101]);
    expect(unpins).toEqual([]);
  } finally {
    await delivery.whenIdle();
    db.close();
  }
});

type CreationReadCase = {
  name: string;
  messageText: string;
  language: 'en' | 'ru';
  thursday: boolean;
  otherDay: string | null;
  expectedDay: string | null;
};

const creationReadCases: CreationReadCase[] = [
  {
    name: 'a creation-only overnight event crossing into this week gets only the week preview',
    messageText: 'Add the confirmed overnight event from 2026-11-15 to 2026-11-16.',
    language: 'en',
    thursday: false,
    otherDay: null,
    expectedDay: null,
  },
  {
    name: 'creation-only crossing and Thursday events get only the week preview',
    messageText: 'Add the confirmed overnight event from 2026-11-15 to 2026-11-16 and another on 2026-11-19.',
    language: 'en',
    thursday: true,
    otherDay: null,
    expectedDay: null,
  },
  {
    name: 'an outside-day read before creation does not preserve the creation day',
    messageText:
      'Show me 2026-11-14; add the confirmed overnight event from 2026-11-15 to 2026-11-16 and another on 2026-11-19.',
    language: 'en',
    thursday: true,
    otherDay: '2026-11-14',
    expectedDay: '2026-11-14',
  },
  {
    name: 'an outside-day read after creation does not preserve the creation day',
    messageText:
      'Add the confirmed overnight event from 2026-11-15 to 2026-11-16 and another on 2026-11-19; show me 2026-11-14.',
    language: 'en',
    thursday: true,
    otherDay: '2026-11-14',
    expectedDay: '2026-11-14',
  },
  {
    name: 'an explicit Russian outside-day read remains separate from the week preview',
    messageText: 'Добавь подтверждённое событие на 15.11.2026 и ещё одно на 19.11.2026, затем покажи мне 15.11.2026.',
    language: 'ru',
    thursday: true,
    otherDay: null,
    expectedDay: '2026-11-15',
  },
  {
    name: 'a Russian write command keeps its date out of the preceding read clause',
    messageText: 'Покажи 14.11.2026 и запиши встречу на 15.11.2026.',
    language: 'ru',
    thursday: false,
    otherDay: '2026-11-14',
    expectedDay: '2026-11-14',
  },
];

function createCreationReadFixture() {
  const { ctx, db } = createEventToolFixture();
  const rendered: ImageRenderJob[] = [];
  const photos: { id: number; filename: string }[] = [];
  const pins: number[] = [];
  const unpins: number[] = [];
  const { delivery } = makeImageDelivery(async (job) => {
    rendered.push(job);
    return png();
  });
  ctx.imageDelivery = delivery;
  ctx.sender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
    sendPhoto: async (_chatId, file) => {
      const id = 100 + photos.length;
      photos.push({ id, filename: file.name });
      return { message_id: id };
    },
  };
  delivery.attachTransport({
    sendImage: async () => 99,
    notify: async () => {},
    pinMessage: async (_chatId, id) => {
      pins.push(id);
      return true;
    },
    unpinMessage: async (_chatId, id) => {
      unpins.push(id);
      return true;
    },
  });
  return { ctx, db, delivery, rendered, photos, pins, unpins };
}

function expectIndependentDayEvents(scenario: CreationReadCase, rendered: ImageRenderJob[]) {
  if (scenario.expectedDay) {
    const day = rendered[0];
    if (day?.type !== 'daily-agenda') throw new Error('Expected the independently requested day');
    expect(day.data.timedEvents.map((event) => event.title)).toEqual(
      scenario.expectedDay === '2026-11-15' ? ['Sunday overnight'] : [],
    );
  }
}

for (const scenario of creationReadCases) {
  test(scenario.name, async () => {
    setSystemTime(new Date('2026-11-18T12:00:00Z'));
    const { ctx, db, delivery, rendered, photos, pins, unpins } = createCreationReadFixture();
    ctx.user.language = scenario.language;
    ctx.messageText = scenario.messageText;
    ctx.dayReferences = resolveTurnDayReferences(ctx.messageText, [], new Date(), ctx.user.timezone);
    expect(ctx.dayReferences).toBeNull();

    try {
      const sunday = await handleCreateEvent(ctx, {
        title: 'Sunday overnight',
        start_at: '2026-11-15T22:00:00Z',
        end_at: '2026-11-16T02:00:00Z',
        force: true,
      });
      expect(sunday.success).toBe(true);
      if (scenario.thursday) {
        const thursday = await handleCreateEvent(ctx, {
          title: 'Thursday creation',
          start_at: '2026-11-19T13:00:00Z',
          end_at: '2026-11-19T14:00:00Z',
        });
        expect(thursday.success).toBe(true);
      }
      expect(ctx.changedDays).toEqual(new Set(scenario.thursday ? ['2026-11-15', '2026-11-19'] : ['2026-11-15']));

      const creationDay = await handleRenderDayImage(ctx, { date: '2026-11-15' });
      expect(creationDay.success).toBe(true);
      await delivery.whenIdle();
      if (scenario.otherDay) {
        const otherDay = await handleRenderDayImage(ctx, { date: scenario.otherDay });
        expect(otherDay.success).toBe(true);
        await delivery.whenIdle();
      }

      expect(rendered.flatMap((job) => (job.type === 'daily-agenda' ? [job.data.date] : []))).toEqual(
        scenario.expectedDay ? [scenario.expectedDay] : [],
      );
      expect(rendered.map((job) => job.type)).toEqual(scenario.expectedDay ? ['daily-agenda'] : []);
      expectIndependentDayEvents(scenario, rendered);
      expect(photos).toEqual(scenario.expectedDay ? [{ id: 100, filename: 'day.png' }] : []);
      expect(pins).toEqual([]);

      await flushCreationPreviews(ctx);
      await delivery.whenIdle();
      expect(rendered.map((job) => job.type)).toEqual(
        scenario.expectedDay ? ['daily-agenda', 'weekly-overview'] : ['weekly-overview'],
      );
      const week = rendered.at(-1);
      if (week?.type !== 'weekly-overview') throw new Error('Expected the current Monday–Sunday week');
      const expectedTitles = scenario.thursday ? ['Sunday overnight', 'Thursday creation'] : ['Sunday overnight'];
      expect(week.data.days.flatMap((day) => day.events).map((event) => [event.title, event.isHighlighted])).toEqual(
        expectedTitles.map((title) => [title, true]),
      );
      const weekMessageId = scenario.expectedDay ? 101 : 100;
      expect(photos).toEqual([
        ...(scenario.expectedDay ? [{ id: 100, filename: 'day.png' }] : []),
        { id: weekMessageId, filename: 'week.png' },
      ]);
      expect(pins).toEqual([weekMessageId]);
      expect(unpins).toEqual([]);
    } finally {
      await delivery.whenIdle();
      db.close();
    }
  });
}

for (const scenario of [
  {
    name: 'polite read before creation',
    message:
      'Could you show November 23 and add an overnight event from November 22 at 22:00 until November 23 at 02:00',
    keepsMondayRead: true,
    explicitDay: '2026-11-23',
  },
  {
    name: 'polite read after creation',
    message:
      'Add an overnight event from November 22 at 22:00 until November 23 at 02:00, and could you show me November 23?',
    keepsMondayRead: true,
    explicitDay: '2026-11-23',
  },
  {
    name: 'polite write ends the preceding read clause',
    message:
      'Show November 15, and could you add an overnight event from November 22 at 22:00 until November 23 at 02:00?',
    keepsMondayRead: false,
    explicitDay: '2026-11-15',
  },
  {
    name: 'additive read after creation',
    message:
      'Create an overnight event from November 22 at 22:00 until November 23 at 02:00, and also show November 23.',
    keepsMondayRead: true,
    explicitDay: '2026-11-23',
  },
  {
    name: 'additive write ends the preceding read clause',
    message: 'Show November 15, and also add an overnight event from November 22 at 22:00 until November 23 at 02:00.',
    keepsMondayRead: false,
    explicitDay: '2026-11-15',
  },
  {
    name: 'modal courtesy additive read after creation',
    message:
      'Add an overnight event from November 22 at 22:00 until November 23 at 02:00, and could you please also show me November 23?',
    keepsMondayRead: true,
    explicitDay: '2026-11-23',
  },
  {
    name: 'modal courtesy additive write ends the preceding read clause',
    message:
      'Show November 15, and could you please also add an overnight event from November 22 at 22:00 until November 23 at 02:00?',
    keepsMondayRead: false,
    explicitDay: '2026-11-15',
  },
]) {
  test(`creation preview respects ${scenario.name}`, async () => {
    setSystemTime(new Date('2026-11-18T12:00:00Z'));
    const { ctx, db, delivery, rendered, photos, pins, unpins } = createCreationReadFixture();
    try {
      const tz = 'UTC';
      ctx.user.language = 'en';
      ctx.messageText = scenario.message;
      ctx.dayReferences = resolveTurnDayReferences(ctx.messageText, [], new Date(), tz);
      const created = await handleCreateEvent(ctx, {
        title: 'Polite prefix overnight event',
        start_at: '2026-11-22T22:00:00Z',
        end_at: '2026-11-23T02:00:00Z',
      });
      expect(created.success).toBe(true);
      await handleRenderDayImage(ctx, { date: '2026-11-23' });
      await delivery.whenIdle();
      expect(rendered.map((job) => job.type)).toEqual(scenario.keepsMondayRead ? ['daily-agenda'] : []);
      expect(photos).toHaveLength(scenario.keepsMondayRead ? 1 : 0);
      expect(pins).toEqual([]);
      if (!scenario.keepsMondayRead) {
        await handleRenderDayImage(ctx, { date: '2026-11-15' });
        await delivery.whenIdle();
      }
      expect(rendered.map((job) => job.type)).toEqual(['daily-agenda']);
      const daily = rendered[0];
      if (!daily || daily.type !== 'daily-agenda') throw new Error('Expected the explicit daily preview');
      expect(daily.data.date).toBe(scenario.explicitDay);
      expect(photos).toHaveLength(1);
      expect(pins).toEqual([]);
      await flushCreationPreviews(ctx);
      await delivery.whenIdle();
      expect(rendered.map((job) => job.type)).toEqual(['daily-agenda', 'weekly-overview']);
      expect(photos).toHaveLength(2);
      expect(pins).toEqual([101]);
      expect(unpins).toEqual([]);
    } finally {
      await delivery.whenIdle();
      db.close();
    }
  });
}
