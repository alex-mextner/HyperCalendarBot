import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { t } from '../../../../src/config/constants.ts';
import { CalendarProposalRepository } from '../../../../src/database/repositories/calendar-proposal.repository.ts';
import { GroupChatRepository } from '../../../../src/database/repositories/group-chat.repository.ts';
import { GroupMemberRepository } from '../../../../src/database/repositories/group-member.repository.ts';
import { SecretaryRepository } from '../../../../src/database/repositories/secretary.repository.ts';
import { handleCreateEvent } from '../../../../src/services/ai/tool-handlers/events/create.ts';
import { handleRenderDayImage, handleRenderWeekImage } from '../../../../src/services/ai/tool-handlers/render.ts';
import {
  createCreationPreviewNotifier,
  flushCreationPreviews,
  recordCreationPreview,
} from '../../../../src/services/image/creation-preview.ts';
import type { ImageRenderJob } from '../../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../../fixtures/image-delivery.ts';
import { png } from '../../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture } from './events-fixtures.ts';

let fixture: EventToolFixture;
const rendered: ImageRenderJob[] = [];
beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  fixture = createEventToolFixture();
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

test('creation-related day preview waits for one completed current-week batch', async () => {
  const { ctx } = fixture;
  expect((await handleCreateEvent(ctx, { title: 'New event', start_at: '2026-11-19T13:00:00Z' })).success).toBe(true);
  const result = await handleRenderDayImage(ctx, { date: '2026-11-19' });
  await ctx.imageDelivery!.whenIdle();
  expect(result.success).toBe(true);
  expect(rendered).toHaveLength(0);
});

test('a Thursday creation coalesces an explicit Monday week request into one highlighted overview', async () => {
  const { ctx } = fixture;
  const photos: string[] = [];
  ctx.user.language = 'en';
  ctx.sender!.sendPhoto = async (_chatId, file) => {
    photos.push(file.name);
    return { message_id: 2 };
  };
  const created = await handleCreateEvent(ctx, {
    title: 'Thursday creation',
    start_at: '2026-11-19T13:00:00Z',
    end_at: '2026-11-19T14:00:00Z',
  });
  expect(created.success).toBe(true);
  expect(ctx.createdEventIds?.size).toBe(1);

  const pending = await handleRenderWeekImage(ctx, { week_start: '2026-11-16' });
  expect(pending.success).toBe(true);
  expect(pending.output).toBe(t('en').aiTools.meta.creationWeekPending);
  await ctx.imageDelivery!.whenIdle();
  expect(rendered).toHaveLength(0);
  expect(photos).toHaveLength(0);

  await flush();
  expect(rendered.map((job) => job.type)).toEqual(['weekly-overview']);
  const overview = rendered[0];
  if (overview?.type !== 'weekly-overview') throw new Error('Expected one weekly overview');
  expect(overview.data.days).toHaveLength(7);
  expect(overview.data.days[3]?.events.map((event) => event.title)).toEqual(['Thursday creation']);
  expect(weeklyEvents()).toEqual([expect.objectContaining({ title: 'Thursday creation', isHighlighted: true })]);
  expect(photos).toEqual(['week.png']);
});

test('an outside-week creation keeps its ordinary day preview', async () => {
  const { ctx } = fixture;
  await handleCreateEvent(ctx, { title: 'Next week', start_at: '2026-11-23T13:00:00Z' });
  await handleRenderDayImage(ctx, { date: '2026-11-23' });
  await ctx.imageDelivery!.whenIdle();
  expect(rendered.map((job) => job.type)).toEqual(['daily-agenda']);
});

test('an explicit unrelated day read is preserved alongside a current-week creation', async () => {
  const { ctx } = fixture;
  await handleCreateEvent(ctx, { title: 'Thursday', start_at: '2026-11-19T13:00:00Z' });
  await handleRenderDayImage(ctx, { date: '2026-11-25' });
  await ctx.imageDelivery!.whenIdle();
  expect(rendered.map((job) => job.type)).toEqual(['daily-agenda']);
});

test('an unrelated day inside the current week is delivered before the highlighted creation overview', async () => {
  const { ctx } = fixture;
  const photos: string[] = [];
  ctx.sender!.sendPhoto = async (_chatId, file) => {
    photos.push(file.name);
    return { message_id: photos.length + 1 };
  };
  ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Existing Wednesday',
    start_at: '2026-11-18T14:00:00Z',
    end_at: '2026-11-18T15:00:00Z',
    timezone: 'UTC',
  });
  await handleCreateEvent(ctx, { title: 'Created Thursday', start_at: '2026-11-19T13:00:00Z' });
  const requested = await handleRenderDayImage(ctx, { date: '2026-11-18' });
  await ctx.imageDelivery!.whenIdle();
  expect(requested.success).toBe(true);
  expect(rendered.map((job) => job.type)).toEqual(['daily-agenda']);
  const day = rendered[0];
  if (day?.type !== 'daily-agenda') throw new Error('Expected the unrelated Wednesday');
  expect(day.data.date).toBe('2026-11-18');
  expect(day.data.timedEvents.map((event) => event.title)).toEqual(['Existing Wednesday']);
  expect(photos).toEqual(['day.png']);
  await flush();
  expect(rendered.map((job) => job.type)).toEqual(['daily-agenda', 'weekly-overview']);
  expect(weeklyEvents().map((event) => [event.title, event.isHighlighted])).toEqual([
    ['Existing Wednesday', false],
    ['Created Thursday', true],
  ]);
  expect(photos).toEqual(['day.png', 'week.png']);
});

async function flush() {
  await flushCreationPreviews(fixture.ctx);
  await fixture.ctx.imageDelivery!.whenIdle();
}

function weeklyEvents() {
  const job = rendered.find((item) => item.type === 'weekly-overview');
  if (job?.type !== 'weekly-overview') throw new Error('Expected a weekly overview');
  return job.data.days.flatMap((day) => day.events);
}

test('a completed creation batch sends one weekly overview with all new events outlined', async () => {
  const { ctx } = fixture;
  const pins: number[] = [];
  ctx.imageDelivery!.attachTransport({
    sendImage: async () => 2,
    notify: async () => {},
    pinMessage: async (chatId, id) => {
      expect(chatId).toBe(ctx.chatId);
      pins.push(id);
      return true;
    },
    unpinMessage: async () => true,
  });
  ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Existing',
    start_at: '2026-11-19T09:00:00Z',
    timezone: 'UTC',
  });
  await handleCreateEvent(ctx, { title: 'New event', start_at: '2026-11-19T13:00:00Z' });
  await handleRenderDayImage(ctx, { date: '2026-11-19' });
  await handleCreateEvent(ctx, { title: 'Second event', start_at: '2026-11-20T13:00:00Z' });
  await flush();
  await flush();
  expect(rendered.map((job) => job.type)).toEqual(['weekly-overview']);
  expect(
    weeklyEvents()
      .filter((event) => event.isHighlighted)
      .map((event) => event.title),
  ).toEqual(['New event', 'Second event']);
  expect(weeklyEvents().find((event) => event.title === 'Existing')?.isHighlighted).toBe(false);
  expect(pins).toEqual([2]);
});

test('an already-existing retry is not treated as a newly created event', async () => {
  const { ctx } = fixture;
  const input = { title: 'One creation', start_at: '2026-11-19T13:00:00Z' };
  await handleCreateEvent(ctx, input);
  await flush();
  ctx.creationPreview = undefined;
  ctx.createdEventIds = undefined;
  await handleCreateEvent(ctx, input);
  await flush();
  expect(ctx.createdEventIds).toBeUndefined();
  expect(rendered).toHaveLength(1);
});

test('the recipient local Sunday belongs to this week even when UTC is already Monday', async () => {
  const { ctx } = fixture;
  ctx.user.timezone = 'America/Los_Angeles';
  await handleCreateEvent(ctx, { title: 'Local Sunday', start_at: '2026-11-23T07:30:00Z' });
  await flush();
  expect(weeklyEvents().map((event) => event.title)).toEqual(['Local Sunday']);
});

test('a newly added past event stays outlined and faded in the current week', async () => {
  await handleCreateEvent(fixture.ctx, {
    title: 'Monday record',
    start_at: '2026-11-16T09:00:00Z',
    end_at: '2026-11-16T10:00:00Z',
    force: true,
  });
  await flush();
  expect(weeklyEvents()).toEqual([
    expect.objectContaining({ title: 'Monday record', isPast: true, isHighlighted: true }),
  ]);
});

test('an event removed before the batch ends does not create an empty weekly preview', async () => {
  const { ctx } = fixture;
  await handleCreateEvent(ctx, { title: 'Undone', start_at: '2026-11-19T13:00:00Z' });
  const id = [...ctx.createdEventIds!][0]!;
  ctx.eventService.deleteEvent(id, ctx.user.telegram_id);
  await flush();
  expect(rendered).toHaveLength(0);
});

test('a group creation uses only that group calendar and its configured timezone', async () => {
  const { ctx, db } = fixture;
  const groups = new GroupChatRepository(db);
  groups.upsertGroup({ chat_id: -123, title: 'Synthetic group', added_by: ctx.user.telegram_id });
  groups.setTimezone(-123, 'America/Los_Angeles');
  const privateEvent = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Private',
    start_at: '2026-11-19T10:00:00Z',
    timezone: 'UTC',
  });
  const groupEvent = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Group Sunday',
    start_at: '2026-11-23T07:30:00Z',
    timezone: 'UTC',
    owner_type: 'group',
    group_id: -123,
    created_by: ctx.user.telegram_id,
  });
  await createCreationPreviewNotifier(
    ctx.eventService,
    ctx.imageDelivery,
    ctx.sender!,
    groups,
  )(ctx.user, -123, [privateEvent, groupEvent]);
  await ctx.imageDelivery!.whenIdle();
  expect(weeklyEvents().map((event) => event.title)).toEqual(['Group Sunday']);
});

test('a personal event created from a group context never posts a private week there', async () => {
  const { ctx, db } = fixture;
  const groups = new GroupChatRepository(db);
  groups.upsertGroup({ chat_id: -123, title: 'Synthetic group', added_by: ctx.user.telegram_id });
  groups.setTimezone(-123, 'UTC');
  const event = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Private',
    start_at: '2026-11-19T10:00:00Z',
    timezone: 'UTC',
  });
  await createCreationPreviewNotifier(
    ctx.eventService,
    ctx.imageDelivery,
    ctx.sender!,
    groups,
  )(ctx.user, -123, [event]);
  await ctx.imageDelivery!.whenIdle();
  expect(rendered).toHaveLength(0);
});

test('the immediate creation preview stays in its originating topic', async () => {
  const { ctx } = fixture;
  const topics: (number | undefined)[] = [];
  ctx.topicThreadId = 44;
  ctx.sender!.sendPhoto = async (_chatId, _file, topicThreadId) => {
    topics.push(topicThreadId);
    return { message_id: 2 };
  };
  await handleCreateEvent(ctx, { title: 'Topic event', start_at: '2026-11-19T13:00:00Z' });
  await flush();
  expect(topics).toEqual([44]);
});

test('an actual group recipient cannot receive a personal week when context flags are absent', async () => {
  const { ctx } = fixture;
  ctx.chatId = -100;
  ctx.isGroup = false;
  const event = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Private',
    start_at: '2026-11-19T13:00:00Z',
    timezone: ctx.user.timezone,
  });
  const groups = new GroupChatRepository(fixture.db);
  groups.upsertGroup({ chat_id: -100, title: 'Synthetic group', added_by: ctx.user.telegram_id });
  groups.setTimezone(-100, 'UTC');
  recordCreationPreview(ctx, event);
  await flushCreationPreviews({ ...ctx, group: { groupChatRepo: groups } });
  await ctx.imageDelivery!.whenIdle();
  expect(rendered).toHaveLength(0);
});

test('a group-calendar creation accepted in private never expands that group audience', async () => {
  const { ctx, db } = fixture;
  const groups = new GroupChatRepository(db);
  groups.upsertGroup({ chat_id: -100, title: 'Synthetic group', added_by: ctx.user.telegram_id });
  groups.setTimezone(-100, 'Europe/Belgrade');
  const event = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    owner_type: 'group',
    group_id: -100,
    title: 'Group only',
    start_at: '2026-11-19T13:00:00Z',
    timezone: ctx.user.timezone,
  });
  await createCreationPreviewNotifier(
    ctx.eventService,
    ctx.imageDelivery,
    ctx.sender!,
    groups,
  )(ctx.user, ctx.user.telegram_id, [event]);
  await ctx.imageDelivery!.whenIdle();
  expect(rendered).toHaveLength(0);
});

test.each([
  false,
  true,
])('a multi-owner batch sends both calendars with its newest target queued first=%s', async (newestFirst) => {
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
    start_at: '2026-11-19T13:00:00Z',
    timezone: ctx.user.timezone,
  });
  const managed = ctx.eventService.createEvent({
    user_id: 2,
    title: 'Managed event',
    start_at: '2026-11-19T13:00:00Z',
    timezone: 'UTC',
  });
  const ownRender = Promise.withResolvers<Buffer>();
  const managedRender = Promise.withResolvers<Buffer>();
  const pinned = Promise.withResolvers<void>();
  const pins: number[] = [];
  const delivery = makeImageDelivery(async (job) => {
    rendered.push(job);
    return job.userId === 2 ? managedRender.promise : ownRender.promise;
  }).delivery;
  delivery.attachTransport({
    sendImage: async () => 99,
    notify: async () => {},
    pinMessage: async (_chatId, id) => {
      pins.push(id);
      pinned.resolve();
      return true;
    },
    unpinMessage: async () => true,
  });
  ctx.imageDelivery = delivery;
  let messageId = 100;
  ctx.sender!.sendPhoto = async () => ({ message_id: ++messageId });
  for (const event of newestFirst ? [managed, own] : [own, managed]) recordCreationPreview(ctx, event);
  await flushCreationPreviews(ctx);
  managedRender.resolve(png());
  await pinned.promise;
  ownRender.resolve(png());
  await delivery.whenIdle();
  expect(messageId).toBe(102);
  expect(pins).toEqual([101]);
  expect(rendered).toHaveLength(2);
  for (const job of rendered) {
    if (job.type !== 'weekly-overview') throw new Error('Expected weekly overview');
    expect(job.data.days.flatMap((day) => day.events).map((event) => [event.title, event.isHighlighted])).toEqual([
      [job.userId === 2 ? 'Managed event' : 'Own event', true],
    ]);
  }
});

test.each([false, true])('private group preview respects the recipient membership window, left=%s', async (left) => {
  const { ctx, db } = fixture;
  const groups = new GroupChatRepository(db);
  const members = new GroupMemberRepository(db);
  for (const chatId of [-100, -200]) {
    groups.upsertGroup({ chat_id: chatId, title: 'Synthetic group', added_by: ctx.user.telegram_id });
    groups.setTimezone(chatId, 'UTC');
    members.upsert(chatId, ctx.user.telegram_id);
  }
  db.run("UPDATE group_members SET joined_at = '2026-11-01 00:00:00'");
  if (left) db.run("UPDATE group_members SET left_at = '2026-11-17 00:00:00' WHERE chat_id = -100");
  ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Private unrelated',
    start_at: '2026-11-19T12:00:00Z',
    timezone: 'UTC',
  });
  ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    owner_type: 'group',
    group_id: -200,
    title: 'Other group',
    start_at: '2026-11-19T12:00:00Z',
    timezone: 'UTC',
  });
  const event = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    owner_type: 'group',
    group_id: -100,
    title: 'Visible target group',
    start_at: '2026-11-19T13:00:00Z',
    timezone: 'UTC',
  });
  await createCreationPreviewNotifier(
    ctx.eventService,
    ctx.imageDelivery,
    ctx.sender!,
    groups,
  )(ctx.user, ctx.chatId, [event]);
  await ctx.imageDelivery!.whenIdle();
  if (left) expect(rendered).toHaveLength(0);
  else expect(weeklyEvents().map((item) => [item.title, item.isHighlighted])).toEqual([['Visible target group', true]]);
});
