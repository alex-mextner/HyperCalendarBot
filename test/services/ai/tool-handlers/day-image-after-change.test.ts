// A day picture sent after calendar changes must show a changed upcoming day, not a past one (#506).
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { t } from '../../../../src/config/constants.ts';
import { migrations } from '../../../../src/database/migrations.ts';
import { ChatHistoryRepository } from '../../../../src/database/repositories/chat-history.repository.ts';
import { EventRepository } from '../../../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../../../src/database/repositories/event-reminder.repository.ts';
import { HolidayRepository } from '../../../../src/database/repositories/holiday.repository.ts';
import { UserRepository } from '../../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../../src/database/schema.ts';
import { resolveTurnDayReferences } from '../../../../src/services/ai/day-reference-guard.ts';
import { approveDeletes } from '../../../../src/services/ai/delete-confirmation.ts';
import {
  handleCreateEvent,
  handleDeleteEvent,
  handleSnoozeEvent,
  handleUpdateEvent,
} from '../../../../src/services/ai/tool-handlers/events.ts';
import { handleRenderDayImage } from '../../../../src/services/ai/tool-handlers/render.ts';
import type { AgentContext } from '../../../../src/services/ai/types.ts';
import { ConversationLogger } from '../../../../src/services/conversation-logger.ts';
import { EventService } from '../../../../src/services/event/event-service.ts';
import { HolidayService } from '../../../../src/services/holiday/holiday-service.ts';
import { flushCreationPreviews } from '../../../../src/services/image/creation-preview.ts';
import type { ImageRenderJob } from '../../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../../fixtures/image-delivery.ts';
import { png } from '../../../fixtures/png.ts';

const USER_ID = 1001;
const TIMEZONE = 'Europe/Belgrade';

let db: Database;
beforeEach(() => {
  // Sunday 2026-09-27 23:12 in Belgrade: Tuesday 2026-09-29 is upcoming, Tuesday 2026-09-01 is past.
  setSystemTime(new Date('2026-09-27T21:12:00Z'));
  db = new Database(':memory:');
  runMigrations(db, migrations);
});
afterEach(() => {
  db.close();
  setSystemTime();
});

/**
 * A run for the user's message, with its named days resolved the way agent.run resolves them.
 * The default names no day, like the run after a delete-list tap: the day guard lets any date
 * through, so the picture's date is the model's own choice.
 */
function setup(timezone = TIMEZONE, messageText = 'cancel all my English lessons') {
  const users = new UserRepository(db);
  users.create({ telegram_id: USER_ID, first_name: 'Learner', timezone, language: 'en' });
  const eventService = new EventService({ eventRepo: new EventRepository(db) });
  const lesson = (startAt: string) =>
    eventService.createEvent({ user_id: USER_ID, title: 'English lesson', start_at: startAt, timezone });
  const renderedDates: string[] = [];
  const renderedJobs: ImageRenderJob[] = [];
  const chatHistory = new ChatHistoryRepository(db);
  chatHistory.save(USER_ID, 'user', messageText);
  const ctx: AgentContext = {
    user: users.findByTelegramId(USER_ID)!,
    chatId: USER_ID,
    isGroup: false,
    messageText,
    eventService,
    userRepo: users,
    holidayService: new HolidayService(new HolidayRepository(db)),
    chatHistory,
    conversationLogger: new ConversationLogger(chatHistory),
    eventReminderRepo: new EventReminderRepository(db),
    sender: {
      editMessageText: async () => {},
      sendMessage: async () => ({ message_id: 1 }),
      sendPhoto: async () => ({ message_id: 2 }),
    },
    imageDelivery: makeImageDelivery(async (job: ImageRenderJob) => {
      renderedJobs.push(job);
      if (job.type === 'daily-agenda') renderedDates.push(job.data.date);
      return png();
    }).delivery,
  };
  ctx.dayReferences = resolveTurnDayReferences(messageText, chatHistory.getRecent(USER_ID, 30), new Date(), timezone);
  return { ctx, lesson, renderedDates, renderedJobs };
}

/** delete_event as it runs after the user tapped the bot's delete list for this event. */
function deleteApproved(ctx: AgentContext, eventId: number) {
  approveDeletes(ctx.user.telegram_id, ctx.chatId, [eventId]);
  return handleDeleteEvent(ctx, { event_id: eventId });
}

test('after deleting a past and an upcoming lesson, a past-day picture shows the upcoming changed day', async () => {
  const { ctx, lesson, renderedDates } = setup();
  const pastTuesday = lesson('2026-09-01T16:00:00Z');
  const nextTuesday = lesson('2026-09-29T16:00:00Z');
  expect((await deleteApproved(ctx, pastTuesday.id)).success).toBe(true);
  expect((await deleteApproved(ctx, nextTuesday.id)).success).toBe(true);

  const result = await handleRenderDayImage(ctx, { date: '2026-09-01' });
  await ctx.imageDelivery!.whenIdle();

  expect(result.success).toBe(true);
  expect(renderedDates).toEqual(['2026-09-29']);
  expect(result.output).toContain('2026-09-29');
  expect(result.output).toContain('instead of the past day 2026-09-01');
});

test('create and update in the same run steer a past-day picture to the earliest upcoming changed day', async () => {
  const { ctx, lesson, renderedDates } = setup();
  const moved = lesson('2026-09-01T16:00:00Z');
  const created = await handleCreateEvent(ctx, { title: 'Speaking club', start_at: '2026-10-02T16:00:00Z' });
  expect(created.success).toBe(true);
  expect((await handleUpdateEvent(ctx, { event_id: moved.id, start_at: '2026-09-30T16:00:00Z' })).success).toBe(true);

  const result = await handleRenderDayImage(ctx, { date: '2026-09-01' });
  await ctx.imageDelivery!.whenIdle();

  expect(renderedDates).toEqual(['2026-09-30']);
  expect(result.output).toContain('2026-09-30');
});

test('a snoozed event counts as a change for the day picture', async () => {
  const { ctx, lesson, renderedDates } = setup();
  const lateLesson = lesson('2026-09-29T21:55:00Z'); // 23:55 in Belgrade, snoozed past midnight
  expect(handleSnoozeEvent(ctx, { event_id: lateLesson.id, minutes: 10 }).success).toBe(true);

  const result = await handleRenderDayImage(ctx, { date: '2026-09-01' });
  await ctx.imageDelivery!.whenIdle();

  expect(renderedDates).toEqual(['2026-09-29']);
  expect(result.output).toContain('2026-09-29');
});

test('a past-day picture in a run without changes renders the requested day', async () => {
  const { ctx, renderedDates } = setup();

  const result = await handleRenderDayImage(ctx, { date: '2026-09-01' });
  await ctx.imageDelivery!.whenIdle();

  expect(result.success).toBe(true);
  expect(renderedDates).toEqual(['2026-09-01']);
  expect(result.output).toBe(t('en').aiTools.meta.dayImageQueued('2026-09-01'));
});

test('a past-day picture after changes only on past days renders the requested day', async () => {
  const { ctx, lesson, renderedDates } = setup();
  const pastTuesday = lesson('2026-09-01T16:00:00Z');
  const earlierTuesday = lesson('2026-08-25T16:00:00Z');
  expect((await deleteApproved(ctx, pastTuesday.id)).success).toBe(true);
  expect((await deleteApproved(ctx, earlierTuesday.id)).success).toBe(true);

  const result = await handleRenderDayImage(ctx, { date: '2026-09-01' });
  await ctx.imageDelivery!.whenIdle();

  expect(renderedDates).toEqual(['2026-09-01']);
  expect(result.output).toBe(t('en').aiTools.meta.dayImageQueued('2026-09-01'));
});

test('an upcoming-day picture is never redirected by other changed days', async () => {
  const { ctx, lesson, renderedDates } = setup();
  const nextTuesday = lesson('2026-09-29T16:00:00Z');
  expect((await deleteApproved(ctx, nextTuesday.id)).success).toBe(true);

  await handleRenderDayImage(ctx, { date: '2026-10-05' });
  await ctx.imageDelivery!.whenIdle();

  expect(renderedDates).toEqual(['2026-10-05']);
});

test('an all-day change west of UTC counts for the day written, not the day before', async () => {
  // New York, Sunday 2026-09-27 17:12: a date-only start is that calendar day, not UTC midnight.
  const { ctx, renderedDates } = setup('America/New_York');
  const created = await handleCreateEvent(ctx, { title: 'Field trip', start_at: '2026-09-29', all_day: true });
  expect(created.success).toBe(true);

  const result = await handleRenderDayImage(ctx, { date: '2026-09-01' });
  await ctx.imageDelivery!.whenIdle();

  expect(renderedDates).toEqual(['2026-09-29']);
  expect(result.output).toContain('2026-09-29');
});

test('a past day the user named for the picture is shown as asked, not replaced by the changed day', async () => {
  // In a real run the day guard would let this picture through: the user named September 1.
  const { ctx, lesson, renderedDates } = setup(TIMEZONE, 'Cancel English on Tuesday and show me September 1');
  const nextTuesday = lesson('2026-09-29T16:00:00Z');
  expect((await deleteApproved(ctx, nextTuesday.id)).success).toBe(true);

  const result = await handleRenderDayImage(ctx, { date: '2026-09-01' });
  await ctx.imageDelivery!.whenIdle();

  expect(renderedDates).toEqual(['2026-09-01']);
  expect(result.output).toBe(t('en').aiTools.meta.dayImageQueued('2026-09-01'));
});

test('a past day the user named as the one to change still yields to the upcoming changed day', async () => {
  const { ctx, lesson, renderedDates } = setup(TIMEZONE, 'Move English from September 1 to Tuesday');
  const moved = lesson('2026-09-01T16:00:00Z');
  expect((await handleUpdateEvent(ctx, { event_id: moved.id, start_at: '2026-09-29T16:00:00Z' })).success).toBe(true);

  const result = await handleRenderDayImage(ctx, { date: '2026-09-01' });
  await ctx.imageDelivery!.whenIdle();

  expect(renderedDates).toEqual(['2026-09-29']);
  expect(result.output).toContain('instead of the past day 2026-09-01');
});

test('a clock time alone redirects a creation preview into its current-week overview', async () => {
  // 23:45 is still ahead at 23:12 in Belgrade, so the day guard reads the message as today.
  const { ctx, renderedDates, renderedJobs } = setup(TIMEZONE, '23:45 call mom');
  expect(ctx.dayReferences?.timeOnly).toBe(true);
  const created = await handleCreateEvent(ctx, { title: 'Call mom', start_at: '2026-09-27T21:45:00Z' });
  expect(created.success).toBe(true);

  const result = await handleRenderDayImage(ctx, { date: '2026-09-01' });
  await ctx.imageDelivery!.whenIdle();

  expect(renderedDates).toEqual([]);
  expect(result.output).toBe(t('en').aiTools.meta.creationWeekPending);
  await flushCreationPreviews(ctx);
  await ctx.imageDelivery!.whenIdle();
  expect(renderedJobs.map((job) => job.type)).toEqual(['weekly-overview']);
  const week = renderedJobs[0];
  if (week?.type !== 'weekly-overview') throw new Error('Expected the current-week preview');
  expect(week.data.days.flatMap((day) => day.events).map((event) => event.title)).toEqual(['Call mom']);
});

test('a newly created event outside the current week gets a delivered, unpinned day preview', async () => {
  const { ctx, renderedDates, renderedJobs } = setup(TIMEZONE, 'add a lesson and show that day');
  const pins: number[] = [];
  const unpins: number[] = [];
  const sent: { chatId: number; file: File }[] = [];
  const recordPin = async (_chatId: number, messageId: number): Promise<true> => {
    pins.push(messageId);
    return true;
  };
  ctx.sender!.pinChatMessage = recordPin;
  ctx.imageDelivery!.attachTransport({
    sendImage: async () => 99,
    notify: async () => {},
    pinMessage: recordPin,
    unpinMessage: async (_chatId, messageId) => {
      unpins.push(messageId);
      return true;
    },
  });
  ctx.sender!.sendPhoto = async (chatId, file) => {
    sent.push({ chatId, file });
    return { message_id: 42 };
  };
  const created = await handleCreateEvent(ctx, {
    title: 'Next-week lesson',
    start_at: '2026-09-29T09:00:00Z',
  });
  expect(created.success).toBe(true);
  const result = await handleRenderDayImage(ctx, { date: '2026-09-29' });
  await flushCreationPreviews(ctx);
  await ctx.imageDelivery!.whenIdle();
  expect(result.success).toBe(true);
  expect(renderedDates).toEqual(['2026-09-29']);
  expect(renderedJobs.map((job) => job.type)).toEqual(['daily-agenda']);
  const day = renderedJobs[0];
  if (day?.type !== 'daily-agenda') throw new Error('Expected the created event day');
  expect(day.data.timedEvents.map((event) => event.title)).toEqual(['Next-week lesson']);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.chatId).toBe(USER_ID);
  expect(sent[0]?.file.type).toBe('image/png');
  expect(pins).toEqual([]);
  expect(unpins).toEqual([]);
});
