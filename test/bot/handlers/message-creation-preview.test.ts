import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { Bot, MessageContext, type TelegramMessage } from 'gramio';
import { recoverImageDeliveries } from '../../../src/bootstrap/image-render.ts';
import { createMessageHandler, type MessageHandlerDeps } from '../../../src/bot/handlers/message.handler.ts';
import type { BotCommandContext } from '../../../src/bot/types.ts';
import { GroupChatRepository } from '../../../src/database/repositories/group-chat.repository.ts';
import { GroupMemberRepository } from '../../../src/database/repositories/group-member.repository.ts';
import { ImageDeliveryRepository } from '../../../src/database/repositories/image-delivery.repository.ts';
import type { User } from '../../../src/database/types.ts';
import { CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import { createTelegramSender } from '../../../src/services/ai/telegram-sender.ts';
import { GroupMemberService } from '../../../src/services/group/member-service.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { disabledServiceTier } from '../../helpers/service-tier.ts';
import { createAgentRunFixture, makeStreamImpl, USER_ID } from '../../services/ai/agent-run-helpers.ts';

const GROUP_ID = -100456;
const TOPIC_ID = 44;
const PHOTO_ID = 701;
let fixture: ReturnType<typeof setup> | undefined;
let restoreFetch: (() => void) | undefined;

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected live request in text preview test'));
  restoreFetch = () => fetch.mockRestore();
});

afterEach(async () => {
  try {
    if (fixture) {
      await fixture.delivery.whenIdle();
      fixture.db.close();
      fixture = undefined;
    }
  } finally {
    restoreFetch?.();
    setSystemTime();
  }
});

function incomingText(bot: Bot, user: User, chatId: number, isTopic: boolean, text: string): BotCommandContext {
  const chat: TelegramMessage['chat'] =
    chatId < 0
      ? { id: chatId, type: 'supergroup', title: 'Text calendar', is_forum: isTopic ? true : undefined }
      : { id: chatId, type: 'private', first_name: 'Text tester' };
  const payload: TelegramMessage = {
    message_id: 501,
    date: Math.floor(Date.now() / 1000),
    chat,
    from: { id: user.telegram_id, first_name: 'Text tester', is_bot: false },
    text,
    message_thread_id: TOPIC_ID,
    is_topic_message: isTopic ? true : undefined,
  };
  return Object.assign(
    new MessageContext({ bot, payload, update: { update_id: 901, message: payload }, updateId: 901 }),
    {
      dbUser: user,
      userTimezone: user.timezone,
      lang: 'en' as const,
      scene: {
        enter: async () => {
          throw new Error('An onboarded text turn must not enter a scene');
        },
      },
    },
  );
}

function telegramBoundary(chatId: number) {
  const photos: { chatId: number | string; topicThreadId: number | undefined }[] = [];
  const pins: { chatId: number | string; messageId: number; silent: boolean | undefined }[] = [];
  const unpins: number[] = [];
  const bot = new Bot('123:text-preview-fixture');
  const response = (messageId: number): TelegramMessage => ({
    message_id: messageId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' },
  });
  bot.api.sendMessage = async () => response(601);
  bot.api.editMessageText = async () => response(601);
  bot.api.sendChatAction = async () => true;
  bot.api.setMessageReaction = async () => true;
  bot.api.sendPhoto = async (params) => {
    photos.push({ chatId: params.chat_id, topicThreadId: params.message_thread_id });
    return response(PHOTO_ID);
  };
  bot.api.pinChatMessage = async (params) => {
    pins.push({ chatId: params.chat_id, messageId: params.message_id, silent: params.disable_notification });
    return true;
  };
  bot.api.unpinChatMessage = async (params) => {
    if (params.message_id !== undefined) unpins.push(params.message_id);
    return true;
  };
  return { bot, photos, pins, unpins };
}

function setup(chatId: number, isTopic: boolean) {
  const { db, ctx, config } = createAgentRunFixture();
  ctx.userRepo.update(USER_ID, { onboarding_completed: 1 });
  const user = ctx.userRepo.findByTelegramId(USER_ID)!;
  const groupChatRepo = new GroupChatRepository(db);
  groupChatRepo.upsertGroup({ chat_id: GROUP_ID, title: 'Text calendar', added_by: USER_ID });
  groupChatRepo.setTimezone(GROUP_ID, 'UTC');
  const groupMemberRepo = new GroupMemberRepository(db);
  groupMemberRepo.upsert(GROUP_ID, USER_ID);
  const store = new ImageDeliveryRepository(db);
  const rendered: ImageRenderJob[] = [];
  const { delivery } = makeImageDelivery(
    async (job) => {
      rendered.push(job);
      return png();
    },
    { store },
  );
  const boundary = telegramBoundary(chatId);
  const sender = createTelegramSender(boundary.bot);
  recoverImageDeliveries(delivery, sender, groupChatRepo);
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const { impl } = makeStreamImpl([
    { kind: 'tool', callId: 'text-create', name: 'create_event', input: { title: 'Text event', start_at: start } },
    { kind: 'text', text: 'Created Text event.' },
  ]);
  const sceneValues = new Map<string, unknown>();
  const deps: MessageHandlerDeps = {
    agent: new CalendarBotAgent(config, sender, { streamImpl: impl }),
    eventService: ctx.eventService,
    holidayService: ctx.holidayService,
    chatHistory: ctx.chatHistory,
    conversationLogger: ctx.conversationLogger,
    userRepo: ctx.userRepo,
    eventReminderRepo: ctx.eventReminderRepo,
    groupChatRepo,
    groupMemberRepo,
    groupMemberService: new GroupMemberService(groupMemberRepo, ctx.userRepo, disabledServiceTier),
    checkGroupMembership: async (groupId, userId) => groupMemberRepo.getMembership(groupId, userId)?.left_at === null,
    sceneStorage: { get: async (key) => sceneValues.get(key), delete: (key) => sceneValues.delete(key) },
    imageDelivery: delivery,
    botUsername: 'calendar_preview_fixture',
  };
  const message = incomingText(
    boundary.bot,
    user,
    chatId,
    isTopic,
    `@calendar_preview_fixture Create Text event at ${start}.`,
  );
  return { db, ctx, delivery, store, rendered, ...boundary, run: () => createMessageHandler(deps)(message) };
}

test('a private text topic keeps the creation photo and weekly pin in that topic', async () => {
  fixture = setup(USER_ID, true);
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEvent(1, USER_ID)).toMatchObject({
    title: 'Text event',
    owner_type: 'user',
    group_id: null,
  });
  expect({
    photos: fixture.photos,
    topicPin: fixture.store.weekPin(USER_ID, TOPIC_ID),
    chatWidePin: fixture.store.weekPin(USER_ID),
  }).toEqual({
    photos: [{ chatId: USER_ID, topicThreadId: TOPIC_ID }],
    topicPin: expect.objectContaining({ generation: 1, pinned_generation: 1, message_id: PHOTO_ID }),
    chatWidePin: null,
  });
  expect(fixture.pins).toEqual([{ chatId: USER_ID, messageId: PHOTO_ID, silent: true }]);
  expect(fixture.store.weekPin(USER_ID, 88)).toBeNull();
  expect(fixture.unpins).toEqual([]);
  expect(fixture.ctx.chatHistory.getRecent(USER_ID)).toEqual(
    expect.arrayContaining([expect.objectContaining({ role: 'assistant', chat_id: null })]),
  );
  expect(fixture.ctx.chatHistory.getRecentByChat(USER_ID)).toEqual([]);
  expect(fixture.rendered.map((job) => job.type)).toEqual(['weekly-overview']);
});

test('an ordinary private text reply keeps chat-wide ownership and private history', async () => {
  fixture = setup(USER_ID, false);
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEvent(1, USER_ID)).toMatchObject({ owner_type: 'user', group_id: null });
  expect(fixture.photos).toEqual([{ chatId: USER_ID, topicThreadId: undefined }]);
  expect(fixture.store.weekPin(USER_ID)).toMatchObject({ message_id: PHOTO_ID });
  expect(fixture.store.weekPin(USER_ID, TOPIC_ID)).toBeNull();
  expect(fixture.ctx.chatHistory.getRecent(USER_ID)).toEqual(
    expect.arrayContaining([expect.objectContaining({ role: 'assistant', chat_id: null })]),
  );
  expect(fixture.ctx.chatHistory.getRecentByChat(USER_ID)).toEqual([]);
});

test('a text creation in a group forum keeps its group calendar and topic pin', async () => {
  fixture = setup(GROUP_ID, true);
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEventForGroup(1, GROUP_ID)).toMatchObject({
    title: 'Text event',
    owner_type: 'group',
    group_id: GROUP_ID,
  });
  expect(fixture.photos).toEqual([{ chatId: GROUP_ID, topicThreadId: TOPIC_ID }]);
  expect(fixture.pins).toEqual([{ chatId: GROUP_ID, messageId: PHOTO_ID, silent: true }]);
  expect(fixture.store.weekPin(GROUP_ID, TOPIC_ID)).toMatchObject({ message_id: PHOTO_ID });
  expect(fixture.store.weekPin(GROUP_ID)).toBeNull();
  expect(fixture.ctx.chatHistory.getRecentByChat(GROUP_ID)).toEqual(
    expect.arrayContaining([expect.objectContaining({ role: 'assistant', chat_id: GROUP_ID })]),
  );
  expect(fixture.ctx.chatHistory.getRecent(USER_ID)).toEqual([]);
});
