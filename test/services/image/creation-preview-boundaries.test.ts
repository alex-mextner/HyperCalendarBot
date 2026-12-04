import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { t } from '../../../src/config/constants.ts';
import { CalendarProposalRepository } from '../../../src/database/repositories/calendar-proposal.repository.ts';
import { SecretaryRepository } from '../../../src/database/repositories/secretary.repository.ts';
import { handleRenderDayImage, handleRenderMonthImage } from '../../../src/services/ai/tool-handlers/render.ts';
import { flushCreationPreviews, recordCreationPreview } from '../../../src/services/image/creation-preview.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { gatedDelivery } from '../../fixtures/picture-contract.ts';
import { png } from '../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture } from '../ai/tool-handlers/events-fixtures.ts';

let fixture: EventToolFixture;
const rendered: ImageRenderJob[] = [];

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  fixture = createEventToolFixture();
  fixture.ctx.user.timezone = 'UTC';
  rendered.length = 0;
  fixture.ctx.sender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
    sendPhoto: async () => ({ message_id: 2 }),
  };
  fixture.ctx.imageDelivery = makeImageDelivery(async (job) => {
    rendered.push(job);
    return png();
  }).delivery;
});

afterEach(async () => {
  await fixture.ctx.imageDelivery!.whenIdle();
  fixture.db.close();
  setSystemTime();
});

test.each([
  { start: '2026-11-22T22:00:00Z', end: '2026-11-23T02:00:00Z', date: '2026-11-23', allDay: false },
  { start: '2026-11-15T22:00:00Z', end: '2026-11-16T02:00:00Z', date: '2026-11-15', allDay: false },
  { start: '2026-11-22T00:00:00Z', end: '2026-11-24T00:00:00Z', date: '2026-11-23', allDay: true },
  { start: '2026-11-15T00:00:00Z', end: '2026-11-17T00:00:00Z', date: '2026-11-15', allDay: true },
])('an explicit outside-week day survives a crossing creation: %j', async ({ start, end, date, allDay }) => {
  const { ctx } = fixture;
  const event = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Boundary event',
    start_at: start,
    end_at: end,
    all_day: allDay,
    timezone: 'UTC',
  });
  recordCreationPreview(ctx, event);
  ctx.messageText = `Show me ${date}`;
  const result = await handleRenderDayImage(ctx, { date });
  await ctx.imageDelivery!.whenIdle();
  expect(result.success).toBe(true);
  expect(rendered.map((job) => job.type)).toEqual(['daily-agenda']);
  const day = rendered[0];
  expect(day?.type === 'daily-agenda' && day.data.date).toBe(date);
  await flushCreationPreviews(ctx);
  await ctx.imageDelivery!.whenIdle();
  expect(rendered.map((job) => job.type)).toEqual(['daily-agenda', 'weekly-overview']);
});

test.each([
  'cleared',
  'replaced',
] as const)('a pending weekly rebuild keeps its original batch clock when context is %s', async (change) => {
  const { ctx } = fixture;
  const initial = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Original batch',
    start_at: '2026-11-19T10:00:00Z',
    timezone: 'UTC',
  });
  const firstRender = Promise.withResolvers<Buffer>();
  const deliveryNow = Date.now();
  ctx.imageDelivery = makeImageDelivery(
    async (job) => {
      rendered.push(job);
      return rendered.length === 1 ? firstRender.promise : png();
    },
    { now: () => deliveryNow },
  ).delivery;
  recordCreationPreview(ctx, initial);
  try {
    await flushCreationPreviews(ctx);
    ctx.creationPreview =
      change === 'cleared' ? undefined : { now: new Date('2026-11-25T12:00:00Z'), events: [], flushed: false };
    ctx.eventService.createEvent({
      user_id: ctx.user.telegram_id,
      title: 'Added while rendering',
      start_at: '2026-11-20T10:00:00Z',
      timezone: 'UTC',
    });
    ctx.imageDelivery.eventsChanged(ctx.user.telegram_id);
    setSystemTime(new Date('2026-11-23T09:00:00Z'));
  } finally {
    firstRender.resolve(png());
  }
  await ctx.imageDelivery.whenIdle();
  expect(rendered).toHaveLength(2);
  const rebuilt = rendered[1];
  if (rebuilt?.type !== 'weekly-overview') throw new Error('Expected a rebuilt weekly overview');
  expect(rebuilt.data.todayIndex).toBe(2);
  expect(rebuilt.data.days.flatMap((day) => day.events).map((event) => [event.title, event.isHighlighted])).toEqual([
    ['Original batch', true],
    ['Added while rendering', false],
  ]);
});

test('the selected weekly pin target gets the available slot before another calendar in its batch', async () => {
  const { ctx } = fixture;
  ctx.userRepo!.create({ telegram_id: 2, timezone: 'UTC' });
  const secretaryRepo = new SecretaryRepository(fixture.db);
  const relationship = secretaryRepo.upsert({
    owner_id: 2,
    secretary_id: ctx.user.telegram_id,
    permission: 'write',
  });
  expect(secretaryRepo.updateStatus(relationship.id, 'active')).toBe(true);
  ctx.secretary = {
    secretaryRepo,
    secretaryForLine: undefined,
    calendarProposalRepo: new CalendarProposalRepository(fixture.db),
  };
  const own = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Own event',
    start_at: '2026-11-19T10:00:00Z',
    timezone: 'UTC',
  });
  const managed = ctx.eventService.createEvent({
    user_id: 2,
    title: 'Newest managed event',
    start_at: '2026-11-19T10:00:00Z',
    timezone: 'UTC',
  });
  const gated = gatedDelivery();
  ctx.imageDelivery = gated.delivery;
  const sent: { id: number; filename: string }[] = [];
  const pins: number[] = [];
  const notes: string[] = [];
  ctx.sender!.sendMessage = async (_chatId, text) => {
    notes.push(text);
    return { message_id: 1 };
  };
  gated.delivery.attachTransport({
    sendImage: async () => 99,
    notify: async () => {},
    pinMessage: async (_chatId, id) => {
      pins.push(id);
      return true;
    },
    unpinMessage: async () => true,
  });
  ctx.sender!.sendPhoto = async (_chatId, file) => {
    const id = 100 + sent.length;
    sent.push({ id, filename: file.name });
    return { message_id: id };
  };
  try {
    await handleRenderMonthImage(ctx, { month: '2026-11' });
    recordCreationPreview(ctx, own);
    recordCreationPreview(ctx, managed);
    await flushCreationPreviews(ctx);
  } finally {
    gated.releaseAll();
  }
  await gated.delivery.whenIdle();
  const jobs = gated.renderer.renderDirect.mock.calls.map(([job]) => job);
  expect(jobs.map((job) => job.type)).toEqual(['monthly-calendar', 'weekly-overview']);
  const weekly = jobs[1];
  if (weekly?.type !== 'weekly-overview') throw new Error('Expected the selected weekly overview');
  expect(weekly.userId).toBe(2);
  expect(weekly.data.days.flatMap((day) => day.events).map((event) => [event.title, event.isHighlighted])).toEqual([
    ['Newest managed event', true],
  ]);
  expect(sent).toHaveLength(2);
  expect(pins).toEqual([sent.find((item) => item.filename === 'week.png')!.id]);
  expect(notes).toEqual([t(ctx.user.language).aiTools.meta.imageBusy]);
});
