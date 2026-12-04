import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { t } from '../../../../src/config/constants.ts';
import { GroupChatRepository } from '../../../../src/database/repositories/group-chat.repository.ts';
import { GroupMemberRepository } from '../../../../src/database/repositories/group-member.repository.ts';
import { handleCreateEvent } from '../../../../src/services/ai/tool-handlers/events/create.ts';
import { handleRenderDayImage, handleRenderWeekImage } from '../../../../src/services/ai/tool-handlers/render.ts';
import { GroupMemberService } from '../../../../src/services/group/member-service.ts';
import { flushCreationPreviews } from '../../../../src/services/image/creation-preview.ts';
import type { ImageRenderJob } from '../../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../../fixtures/image-delivery.ts';
import { png } from '../../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture } from './events-fixtures.ts';

let fixture: EventToolFixture;
const rendered: ImageRenderJob[] = [];
const photos: string[] = [];
const pins: number[] = [];

beforeEach(() => {
  setSystemTime(new Date('2026-11-23T07:00:00Z'));
  fixture = createEventToolFixture();
  rendered.length = 0;
  photos.length = 0;
  pins.length = 0;
  const { ctx, db } = fixture;
  ctx.user.language = 'en';
  ctx.chatId = -123;
  ctx.groupChatId = -123;
  ctx.isGroup = true;
  const groups = new GroupChatRepository(db);
  const members = new GroupMemberRepository(db);
  groups.upsertGroup({ chat_id: -123, title: 'Synthetic group', added_by: ctx.user.telegram_id });
  groups.setTimezone(-123, 'America/Los_Angeles');
  ctx.group = {
    groupChatRepo: groups,
    groupMemberRepo: members,
    groupMemberService: new GroupMemberService(members, ctx.userRepo, {
      enabled: false,
      reason: 'service_user_id_unset',
    }),
    checkGroupMembership: async (chatId, userId) =>
      members.getActiveMembers(chatId).some((member) => member.user_id === userId),
  };
  ctx.sender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
    sendPhoto: async (_chatId, file) => {
      photos.push(file.name);
      return { message_id: 100 + photos.length };
    },
  };
  ctx.imageDelivery = makeImageDelivery(async (job) => {
    rendered.push(job);
    return png();
  }).delivery;
  ctx.imageDelivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async (_chatId, messageId) => {
      pins.push(messageId);
      return true;
    },
    unpinMessage: async () => true,
  });
});

afterEach(async () => {
  await fixture.ctx.imageDelivery!.whenIdle();
  fixture.db.close();
  setSystemTime();
});

function seedGroup(title: string, start_at: string, end_at: string) {
  const { ctx } = fixture;
  return ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    owner_type: 'group',
    group_id: -123,
    title,
    start_at,
    end_at,
    timezone: 'America/Los_Angeles',
  });
}

async function createSunday() {
  const result = await handleCreateEvent(fixture.ctx, {
    title: 'Created Sunday',
    start_at: '2026-11-23T07:30:00Z',
    end_at: '2026-11-23T07:45:00Z',
    scope: 'group',
  });
  expect(result.success).toBe(true);
}

test('a group Sunday creation coalesces its day and current week while the caller is already on Monday', async () => {
  const { ctx } = fixture;
  await createSunday();
  expect([...ctx.changedDays!]).toEqual(['2026-11-23']);
  const day = await handleRenderDayImage(ctx, { date: '2026-11-22', scope: 'group' });
  const week = await handleRenderWeekImage(ctx, { week_start: '2026-11-16', scope: 'group' });
  await ctx.imageDelivery!.whenIdle();
  expect([day.output, week.output]).toEqual([
    t('en').aiTools.meta.creationWeekPending,
    t('en').aiTools.meta.creationWeekPending,
  ]);
  expect(rendered).toHaveLength(0);
  await flushCreationPreviews(ctx);
  await ctx.imageDelivery!.whenIdle();
  expect(rendered.map((job) => job.type)).toEqual(['weekly-overview']);
  const job = rendered[0];
  if (job?.type !== 'weekly-overview') throw new Error('Expected a weekly overview');
  expect(job.data.days[0]?.dayNumber).toBe(16);
  expect(job.data.days[6]?.events).toEqual([
    expect.objectContaining({ title: 'Created Sunday', startMinutes: 1410, isHighlighted: true }),
  ]);
  expect(photos).toEqual(['week.png']);
  expect(pins).toEqual([101]);
});

test('a group day reads its local boundaries and renders local clock times', async () => {
  const { ctx } = fixture;
  seedGroup('Previous local day', '2026-11-22T07:30:00Z', '2026-11-22T07:45:00Z');
  seedGroup('Local Sunday', '2026-11-23T07:30:00Z', '2026-11-23T07:45:00Z');
  ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Private distractor',
    start_at: '2026-11-23T07:30:00Z',
    end_at: '2026-11-23T07:45:00Z',
    timezone: 'UTC',
  });
  const result = await handleRenderDayImage(ctx, { date: '2026-11-22', scope: 'group' });
  await ctx.imageDelivery!.whenIdle();
  expect(result.success).toBe(true);
  const job = rendered[0];
  if (job?.type !== 'daily-agenda') throw new Error('Expected a daily agenda');
  expect(job.data.date).toBe('2026-11-22');
  expect(job.data.currentTimeMinutes).toBe(1380);
  expect(job.data.timedEvents.map((event) => [event.title, event.startMinutes])).toEqual([['Local Sunday', 1410]]);
  expect(photos).toEqual(['day.png']);
  expect(pins).toEqual([]);
});

test('a group week excludes the preceding local Sunday and includes its final local Sunday', async () => {
  const { ctx } = fixture;
  seedGroup('Prior Sunday', '2026-11-16T07:30:00Z', '2026-11-16T07:45:00Z');
  seedGroup('Monday early', '2026-11-16T08:30:00Z', '2026-11-16T08:45:00Z');
  seedGroup('Sunday late', '2026-11-23T07:30:00Z', '2026-11-23T07:45:00Z');
  seedGroup('Next Monday', '2026-11-23T08:30:00Z', '2026-11-23T08:45:00Z');
  const result = await handleRenderWeekImage(ctx, { week_start: '2026-11-16', scope: 'group' });
  await ctx.imageDelivery!.whenIdle();
  expect(result.success).toBe(true);
  const job = rendered[0];
  if (job?.type !== 'weekly-overview') throw new Error('Expected a weekly overview');
  expect(job.data.days[0]?.events.map((event) => [event.title, event.startMinutes])).toEqual([['Monday early', 30]]);
  expect(job.data.days[6]?.events.map((event) => [event.title, event.startMinutes])).toEqual([['Sunday late', 1410]]);
  expect(job.data.days.flatMap((day) => day.events.map((event) => event.title))).toEqual([
    'Monday early',
    'Sunday late',
  ]);
  expect(job.data.todayIndex).toBe(6);
  expect(pins).toEqual([]);
});

test('an explicit next-week group read remains separate from the current group Sunday creation', async () => {
  const { ctx } = fixture;
  seedGroup('Next Monday', '2026-11-23T09:00:00Z', '2026-11-23T09:30:00Z');
  await createSunday();
  const result = await handleRenderWeekImage(ctx, { week_start: '2026-11-23', scope: 'group' });
  await ctx.imageDelivery!.whenIdle();
  expect(result.success).toBe(true);
  expect(result.output).not.toBe(t('en').aiTools.meta.creationWeekPending);
  const nextWeek = rendered[0];
  if (nextWeek?.type !== 'weekly-overview') throw new Error('Expected next week');
  expect(nextWeek.data.days[0]?.dayNumber).toBe(23);
  expect(nextWeek.data.days[0]?.events.map((event) => [event.title, event.startMinutes])).toEqual([
    ['Next Monday', 60],
  ]);
  expect(pins).toEqual([]);
  await flushCreationPreviews(ctx);
  await ctx.imageDelivery!.whenIdle();
  const currentWeek = rendered[1];
  if (currentWeek?.type !== 'weekly-overview') throw new Error('Expected current week');
  expect(currentWeek.data.days[0]?.dayNumber).toBe(16);
  expect(currentWeek.data.days[6]?.events.map((event) => [event.title, event.isHighlighted])).toEqual([
    ['Created Sunday', true],
  ]);
  expect(photos).toEqual(['week.png', 'week.png']);
  expect(pins).toEqual([102]);
});

test('explicit personal reads keep the caller timezone even with group capabilities present', async () => {
  const { ctx } = fixture;
  ctx.chatId = ctx.user.telegram_id;
  ctx.isGroup = false;
  ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Caller Monday',
    start_at: '2026-11-23T07:30:00Z',
    end_at: '2026-11-23T07:45:00Z',
    timezone: 'UTC',
  });
  seedGroup('Group distractor', '2026-11-23T07:30:00Z', '2026-11-23T07:45:00Z');
  await handleRenderDayImage(ctx, { date: '2026-11-23', scope: 'personal' });
  await ctx.imageDelivery!.whenIdle();
  const day = rendered[0];
  if (day?.type !== 'daily-agenda') throw new Error('Expected personal day');
  expect(day.data.timedEvents.map((event) => [event.title, event.startMinutes])).toEqual([['Caller Monday', 450]]);
  await handleRenderWeekImage(ctx, { week_start: '2026-11-23', scope: 'personal' });
  await ctx.imageDelivery!.whenIdle();
  const week = rendered[1];
  if (week?.type !== 'weekly-overview') throw new Error('Expected personal week');
  expect(week.data.days[0]?.events.map((event) => [event.title, event.startMinutes])).toEqual([['Caller Monday', 450]]);
  expect(week.data.todayIndex).toBe(0);
  expect(pins).toEqual([]);
});
