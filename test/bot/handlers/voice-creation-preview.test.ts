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
import { TranscriptionService } from '../../../src/services/voice/transcription-service.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { disabledServiceTier } from '../../helpers/service-tier.ts';
import { createAgentRunFixture, makeStreamImpl, USER_ID } from '../../services/ai/agent-run-helpers.ts';

const GROUP_ID = -100456;
const TOPIC_ID = 77;
const PHOTO_ID = 701;
let fixture: ReturnType<typeof setup> | undefined;
let restoreFetch: (() => void) | undefined;

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('Unexpected live request in voice preview test'),
  );
  restoreFetch = () => fetch.mockRestore();
});
afterEach(async () => {
  try {
    if (fixture) {
      await fixture.delivery.whenIdle();
      fixture.restoreTranscription();
      fixture.db.close();
      fixture = undefined;
    }
  } finally {
    restoreFetch?.();
    setSystemTime();
  }
});

function incomingVoice(bot: Bot, user: User, chatId: number, isTopic: boolean): BotCommandContext {
  const payload: TelegramMessage = {
    message_id: 501,
    date: Math.floor(Date.now() / 1000),
    chat: { id: chatId, type: chatId < 0 ? 'supergroup' : 'private', title: 'Voice calendar' },
    from: { id: user.telegram_id, first_name: 'Voice tester', is_bot: false },
    voice: { file_id: 'voice-fixture', file_unique_id: 'voice-fixture', duration: 2 },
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
          throw new Error('An onboarded voice turn must not enter a scene');
        },
      },
    },
  );
}

function setup(chatId: number, isTopic: boolean, scope?: 'personal') {
  const { db, ctx, config } = createAgentRunFixture();
  ctx.userRepo.update(USER_ID, { onboarding_completed: 1, voice_response_enabled: 0 });
  const user = ctx.userRepo.findByTelegramId(USER_ID)!;
  const groupChatRepo = new GroupChatRepository(db);
  groupChatRepo.upsertGroup({ chat_id: GROUP_ID, title: 'Voice calendar', added_by: USER_ID });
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
  const photos: { chatId: number | string; topicThreadId: number | undefined }[] = [];
  const pins: { chatId: number | string; messageId: number; silent: boolean | undefined }[] = [];
  const unpins: number[] = [];
  const bot = new Bot('123:voice-preview-fixture');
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
  const sender = createTelegramSender(bot);
  recoverImageDeliveries(delivery, sender, groupChatRepo);
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const { impl } = makeStreamImpl([
    {
      kind: 'tool',
      callId: 'voice-create',
      name: 'create_event',
      input: { title: 'Voice event', start_at: start, scope },
    },
    { kind: 'text', text: 'Created Voice event.' },
  ]);
  const agent = new CalendarBotAgent(config, sender, { streamImpl: impl });
  const transcriptionService = new TranscriptionService('voice-fixture-key');
  const transcription = spyOn(transcriptionService, 'transcribe').mockResolvedValue(
    `Create Voice event at ${start}${scope ? ' in my personal calendar' : ''}.`,
  );
  const sceneValues = new Map<string, unknown>();
  const deps: MessageHandlerDeps = {
    agent,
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
    transcriptionService,
    downloadVoiceBuffer: async () => Buffer.from('synthetic voice audio'),
    botToken: '123:voice-preview-fixture',
  };
  const message = incomingVoice(bot, user, chatId, isTopic);
  return {
    db,
    ctx,
    delivery,
    store,
    rendered,
    photos,
    pins,
    unpins,
    run: () => createMessageHandler(deps)(message),
    restoreTranscription: () => transcription.mockRestore(),
  };
}

test('a voice creation sends and pins its current week in the originating forum topic', async () => {
  fixture = setup(GROUP_ID, true);
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEventForGroup(1, GROUP_ID)).toMatchObject({
    title: 'Voice event',
    owner_type: 'group',
    group_id: GROUP_ID,
  });
  expect(fixture.photos).toEqual([{ chatId: GROUP_ID, topicThreadId: TOPIC_ID }]);
  expect(fixture.pins).toEqual([{ chatId: GROUP_ID, messageId: PHOTO_ID, silent: true }]);
  expect(fixture.store.weekPin(GROUP_ID, TOPIC_ID)).toMatchObject({
    generation: 1,
    pinned_generation: 1,
    message_id: PHOTO_ID,
  });
  expect(fixture.store.weekPin(GROUP_ID)).toBeNull();
  expect(fixture.store.weekPin(GROUP_ID, 88)).toBeNull();
  expect(fixture.unpins).toEqual([]);
  expect(fixture.rendered.map((job) => job.type)).toEqual(['weekly-overview']);
  const week = fixture.rendered[0];
  if (week?.type !== 'weekly-overview') throw new Error('Expected the voice-created current week');
  expect(week.data.days).toHaveLength(7);
  expect(week.data.days[3]?.events).toEqual([expect.objectContaining({ title: 'Voice event', isHighlighted: true })]);
});

test('a voice reply in an ordinary group keeps chat-wide week ownership', async () => {
  fixture = setup(GROUP_ID, false);
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.photos).toEqual([{ chatId: GROUP_ID, topicThreadId: undefined }]);
  expect(fixture.store.weekPin(GROUP_ID)).toMatchObject({ message_id: PHOTO_ID });
  expect(fixture.store.weekPin(GROUP_ID, TOPIC_ID)).toBeNull();
});

test('a private voice creation keeps its personal week and no forum destination', async () => {
  fixture = setup(USER_ID, false);
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEvent(1, USER_ID)).toMatchObject({ owner_type: 'user', group_id: null });
  expect(fixture.photos).toEqual([{ chatId: USER_ID, topicThreadId: undefined }]);
  expect(fixture.store.weekPin(USER_ID)).toMatchObject({ message_id: PHOTO_ID });
  expect(fixture.store.weekPin(USER_ID, TOPIC_ID)).toBeNull();
});

test('an explicitly personal voice creation in a forum remains private and publishes no personal week', async () => {
  fixture = setup(GROUP_ID, true, 'personal');
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEvent(1, USER_ID)).toMatchObject({ owner_type: 'user', group_id: null });
  expect(fixture.photos).toEqual([]);
  expect(fixture.pins).toEqual([]);
  expect(fixture.store.weekPin(GROUP_ID, TOPIC_ID)).toBeNull();
  expect(fixture.store.weekPin(GROUP_ID)).toBeNull();
});
