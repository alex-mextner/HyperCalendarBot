import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { TelegramMessage } from 'gramio';
import { recoverImageDeliveries } from '../../../src/bootstrap/image-render.ts';
import { createBot } from '../../../src/bot/index.ts';
import { DatabaseService } from '../../../src/database/index.ts';
import { aiFailureNotices, CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import { createTelegramSender } from '../../../src/services/ai/telegram-sender.ts';
import { _resetToolThrottleForTest } from '../../../src/services/ai/tool-executor.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { disabledServiceTier } from '../../helpers/service-tier.ts';
import { makeStreamImpl } from '../../services/ai/agent-run-helpers.ts';

const USER_ID = 700001;
const INVITEE_ID = 700002;
const OTHER_CHAT_ID = -700003;
const TOPIC_ID = 77;
const PHOTO_ID = 980;
let fixture: ReturnType<typeof setup> | undefined;
let restoreFetch: (() => void) | undefined;

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  aiFailureNotices.reset();
  _resetToolThrottleForTest();
  const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected live request in users_shared test'));
  restoreFetch = () => fetch.mockRestore();
});
afterEach(async () => {
  try {
    if (fixture) await fixture.close();
    fixture = undefined;
  } finally {
    restoreFetch?.();
    setSystemTime();
  }
});

function setup(incomingChatId: number, isTopic: boolean) {
  const db = new DatabaseService(':memory:');
  for (const userId of [USER_ID, INVITEE_ID]) {
    db.users.create({ telegram_id: userId, timezone: 'UTC', language: 'en' });
    db.users.update(userId, { onboarding_completed: 1 });
  }
  db.groupChats.upsertGroup({ chat_id: OTHER_CHAT_ID, title: 'Other chat', added_by: USER_ID });
  db.groupMembers.upsert(OTHER_CHAT_ID, USER_ID);
  const rendered: ImageRenderJob[] = [];
  const { delivery } = makeImageDelivery(
    async (job) => {
      rendered.push(job);
      return png();
    },
    { store: db.imageDeliveries },
  );
  const app = createBot(
    '123:users-shared-fixture',
    db,
    {},
    { serviceTier: disabledServiceTier, imageDelivery: delivery },
  );
  app.bot.info = { id: 123, is_bot: true, first_name: 'Test', username: 'UsersSharedFixtureBot' };
  let outgoingId = 100;
  const response = (chatId: number, messageId: number): TelegramMessage => ({
    message_id: messageId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' },
  });
  const photos: { chatId: number | string; topicThreadId: number | undefined }[] = [];
  const pins: { chatId: number | string; messageId: number }[] = [];
  app.bot.api.sendMessage = async (params) => response(Number(params.chat_id), outgoingId++);
  app.bot.api.editMessageText = async (params) => response(Number(params.chat_id), params.message_id ?? outgoingId++);
  app.bot.api.deleteMessage = async () => true;
  app.bot.api.sendChatAction = async () => true;
  app.bot.api.setMessageReaction = async () => true;
  app.bot.api.sendPhoto = async (params) => {
    photos.push({ chatId: params.chat_id, topicThreadId: params.message_thread_id });
    return response(Number(params.chat_id), PHOTO_ID);
  };
  app.bot.api.pinChatMessage = async (params) => {
    pins.push({ chatId: params.chat_id, messageId: params.message_id });
    return true;
  };
  app.bot.api.unpinChatMessage = async () => true;
  const sender = createTelegramSender(app.bot);
  recoverImageDeliveries(delivery, sender, db.groupChats);
  const original = app.eventService.createEvent({
    user_id: USER_ID,
    title: 'Original invitation',
    start_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    timezone: 'UTC',
  });
  const { impl } = makeStreamImpl([
    {
      kind: 'tool',
      callId: 'picker-create',
      name: 'create_event',
      input: { title: 'Picker follow-up', start_at: new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString() },
    },
    { kind: 'text', text: 'Created Picker follow-up.' },
  ]);
  const scriptedAgent = new CalendarBotAgent({}, sender, { streamImpl: impl });
  let continuation: ReturnType<CalendarBotAgent['run']> | undefined;
  // The registered handler keeps its real context factory; only the provider comes from the scripted agent.
  const run = spyOn(app.agent, 'run').mockImplementation((ctx) => {
    continuation = scriptedAgent.run(ctx);
    return continuation;
  });
  const errors: Error[] = [];
  app.bot.onError((ctx) => {
    errors.push(ctx.error);
  });

  return {
    db,
    app,
    delivery,
    rendered,
    photos,
    pins,
    dispatch: async () => {
      await app.bot.updates.handleUpdate({
        update_id: 901,
        message: {
          message_id: 501,
          date: Math.floor(Date.now() / 1000),
          chat: { id: incomingChatId, type: incomingChatId < 0 ? 'supergroup' : 'private' },
          from: { id: USER_ID, first_name: 'Picker tester', is_bot: false },
          message_thread_id: TOPIC_ID,
          is_topic_message: isTopic ? true : undefined,
          users_shared: { request_id: original.id, users: [{ user_id: INVITEE_ID, first_name: 'Guest' }] },
        },
      });
      expect(errors).toEqual([]);
      if (!continuation) throw new Error('The registered users_shared handler did not continue with the agent');
      await continuation;
      await delivery.whenIdle();
    },
    close: async () => {
      try {
        await app.bot.stop();
        await scriptedAgent.drain(1000);
        await app.agent.drain(1000);
        await delivery.close();
      } finally {
        run.mockRestore();
        // SQLite storage starts an unexposed zero-delay sweep. Let it run while the DB is open.
        const swept = Promise.withResolvers<void>();
        setTimeout(swept.resolve);
        await swept.promise;
        db.close();
      }
    },
  };
}

test('the accepted picker result keeps its private forum topic for a newly created weekly pin', async () => {
  fixture = setup(USER_ID, true);
  await fixture.dispatch();
  expect(fixture.app.eventService.getEvent(2, USER_ID)).toMatchObject({
    title: 'Picker follow-up',
    owner_type: 'user',
    group_id: null,
  });
  expect(fixture.photos).toEqual([{ chatId: USER_ID, topicThreadId: TOPIC_ID }]);
  expect(fixture.pins).toEqual([{ chatId: USER_ID, messageId: PHOTO_ID }]);
  expect(fixture.db.imageDeliveries.weekPin(USER_ID, TOPIC_ID)).toMatchObject({
    generation: 2,
    pinned_generation: 2,
    message_id: PHOTO_ID,
  });
  expect(fixture.db.imageDeliveries.weekPin(USER_ID)).toBeNull();
  const week = fixture.rendered[0];
  if (week?.type !== 'weekly-overview') throw new Error('Expected the picker-created current week');
  expect(week.data.days.flatMap((day) => day.events).filter((event) => event.isHighlighted)).toEqual([
    expect.objectContaining({ title: 'Picker follow-up' }),
  ]);
});

test('an ordinary private picker response ignores its nonforum reply thread', async () => {
  fixture = setup(USER_ID, false);
  await fixture.dispatch();
  expect(fixture.photos).toEqual([{ chatId: USER_ID, topicThreadId: undefined }]);
  expect(fixture.db.imageDeliveries.weekPin(USER_ID)).toMatchObject({ message_id: PHOTO_ID });
  expect(fixture.db.imageDeliveries.weekPin(USER_ID, TOPIC_ID)).toBeNull();
});

test('a picker update from another chat preserves the actor DM destination without borrowing its topic', async () => {
  fixture = setup(OTHER_CHAT_ID, true);
  await fixture.dispatch();
  expect(fixture.photos).toEqual([{ chatId: USER_ID, topicThreadId: undefined }]);
  expect(fixture.db.imageDeliveries.weekPin(USER_ID)).toMatchObject({ message_id: PHOTO_ID });
  expect(fixture.db.imageDeliveries.weekPin(USER_ID, TOPIC_ID)).toBeNull();
  expect(fixture.db.imageDeliveries.weekPin(OTHER_CHAT_ID, TOPIC_ID)).toBeNull();
  expect(fixture.db.imageDeliveries.weekPin(OTHER_CHAT_ID)).toBeNull();
});
