import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { Scene } from '@gramio/scenes';
import { Bot, CallbackQueryContext } from 'gramio';
import { createCallbackHandler } from '../../../src/bot/handlers/callback.handler.ts';
import { buildAgentContextFactory } from '../../../src/bot/handlers/message/agent-context.ts';
import type { MessageHandlerDeps } from '../../../src/bot/handlers/message/types.ts';
import { GroupChatRepository } from '../../../src/database/repositories/group-chat.repository.ts';
import { GroupMemberRepository } from '../../../src/database/repositories/group-member.repository.ts';
import { ImageDeliveryRepository } from '../../../src/database/repositories/image-delivery.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { aiFailureNotices, CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import { issueDeleteConfirmation } from '../../../src/services/ai/delete-confirmation.ts';
import type { StreamCallbacks, StreamRoundOptions, StreamRoundResult } from '../../../src/services/ai/streaming.ts';
import { createTelegramSender } from '../../../src/services/ai/telegram-sender.ts';
import { _resetToolThrottleForTest } from '../../../src/services/ai/tool-executor.ts';
import type { AgentContext } from '../../../src/services/ai/types.ts';
import { GroupMemberService } from '../../../src/services/group/member-service.ts';
import { NotificationPreferencesService } from '../../../src/services/notification/preferences.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { createEventToolFixture } from '../../services/ai/tool-handlers/events-fixtures.ts';

const NOW = new Date('2026-11-18T12:00:00Z');
const GROUP_CHAT = -100500;
const TOPIC = 44;
const PHOTO_ID = 900;
const GENERAL_PIN = 501;
const TOPIC_PIN = 502;

beforeEach(() => {
  setSystemTime(NOW);
  _resetToolThrottleForTest();
  aiFailureNotices.reset();
});
afterEach(() => setSystemTime());

function creationStream(scope: 'personal' | 'group') {
  let requested = false;
  return async (opts: StreamRoundOptions, callbacks: StreamCallbacks = {}): Promise<StreamRoundResult> => {
    const system = opts.messages[0]?.content;
    const validator = typeof system === 'string' && system.includes('strict QA validator');
    if (!validator && !requested) {
      requested = true;
      const args = JSON.stringify({
        title: 'Remaining Thursday creation',
        start_at: '2026-11-19T13:00:00Z',
        end_at: '2026-11-19T14:00:00Z',
        scope,
      });
      callbacks.onToolCallStart?.('create_event');
      return {
        text: '',
        toolCalls: [{ id: 'create-after-delete', name: 'create_event', arguments: args }],
        finishReason: 'tool_calls',
        assistantMessage: {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'create-after-delete', type: 'function', function: { name: 'create_event', arguments: args } },
          ],
        },
        providerUsed: 'mock',
      };
    }
    const text = validator ? 'APPROVE' : 'Created the remaining Thursday event.';
    callbacks.onTextDelta?.(text);
    return {
      text,
      toolCalls: [],
      finishReason: 'stop',
      assistantMessage: { role: 'assistant', content: text },
      providerUsed: 'mock',
    };
  };
}

const ROUTES = [
  { name: 'a real forum topic', inGroup: true, threadId: TOPIC, isTopic: true, expectedTopic: TOPIC },
  { name: 'an ordinary group reply thread', inGroup: true, threadId: TOPIC, isTopic: false, expectedTopic: undefined },
  { name: 'a private forum topic', inGroup: false, threadId: TOPIC, isTopic: true, expectedTopic: TOPIC },
  { name: 'a private chat', inGroup: false, threadId: undefined, isTopic: false, expectedTopic: undefined },
];

type PreviewRoute = (typeof ROUTES)[number];

function setupDeleteContinuation(route: PreviewRoute) {
  const fixture = createEventToolFixture();
  const { db } = fixture;
  const user = fixture.ctx.user;
  const chatId = route.inGroup ? GROUP_CHAT : user.telegram_id;
  const scope: 'personal' | 'group' = route.inGroup ? 'group' : 'personal';
  const groups = new GroupChatRepository(db);
  const members = new GroupMemberRepository(db);
  if (route.inGroup) {
    groups.upsertGroup({ chat_id: chatId, title: 'Synthetic forum', added_by: user.telegram_id });
    groups.setTimezone(chatId, 'UTC');
    members.upsert(chatId, user.telegram_id);
  }
  const store = new ImageDeliveryRepository(db);
  const rendered: ImageRenderJob[] = [];
  const { delivery } = makeImageDelivery(
    async (job) => {
      rendered.push(job);
      return png();
    },
    { store },
  );
  const photos: { chatId: number; topicThreadId?: number }[] = [];
  const pins: { chatId: number; messageId: number; silent?: boolean }[] = [];
  const unpins: number[] = [];
  const bot = new Bot('123:test');
  const message = {
    message_id: 50,
    date: 0,
    chat: { id: chatId, type: route.inGroup ? ('supergroup' as const) : ('private' as const) },
    text: 'Delete the old event, then create the remaining Thursday event.',
    ...(route.threadId === undefined ? {} : { message_thread_id: route.threadId }),
    ...(route.isTopic ? { is_topic_message: true as const } : {}),
  };
  bot.api.answerCallbackQuery = async () => true;
  bot.api.editMessageText = async () => message;
  bot.api.sendMessage = async () => ({ ...message, message_id: 60 });
  bot.api.sendChatAction = async () => true;
  bot.api.sendPhoto = async (input) => {
    photos.push({ chatId: Number(input.chat_id), topicThreadId: input.message_thread_id });
    return { ...message, message_id: PHOTO_ID };
  };
  bot.api.pinChatMessage = async (input) => {
    pins.push({ chatId: Number(input.chat_id), messageId: input.message_id, silent: input.disable_notification });
    return true;
  };
  bot.api.unpinChatMessage = async (input) => {
    if (input.message_id !== undefined) unpins.push(input.message_id);
    return true;
  };
  const sender = createTelegramSender(bot);
  delivery.attachTransport({
    sendImage: async () => {
      throw new Error('The live request must use its sender');
    },
    notify: async () => {},
    pinMessage: (target, id) => sender.pinChatMessage!(target, id, { disable_notification: true }),
    unpinMessage: (target, id) => sender.unpinChatMessage!(target, id),
  });
  const agent = new CalendarBotAgent({}, sender, { streamImpl: creationStream(scope) });
  const deps: MessageHandlerDeps = {
    agent,
    eventService: fixture.ctx.eventService,
    holidayService: fixture.ctx.holidayService,
    chatHistory: fixture.ctx.chatHistory,
    conversationLogger: fixture.ctx.conversationLogger,
    userRepo: fixture.ctx.userRepo!,
    eventReminderRepo: fixture.ctx.eventReminderRepo!,
    sceneStorage: { get: async () => null, delete: async () => {} },
    imageDelivery: delivery,
    groupChatRepo: groups,
    groupMemberRepo: members,
    groupMemberService: new GroupMemberService(members, fixture.ctx.userRepo!, {
      enabled: false,
      reason: 'service_user_id_unset',
    }),
    checkGroupMembership: async () => true,
  };
  const factory = buildAgentContextFactory(deps);
  const contexts: AgentContext[] = [];
  const contextMetadata: unknown[] = [];
  const handler = createCallbackHandler(
    deps.eventService,
    new Scene('unused'),
    deps.holidayService,
    new NotificationPreferencesService(new NotificationPreferencesRepository(db)),
    {
      agentContinuation: {
        agent,
        buildContext: (...args) => {
          contextMetadata.push(args[3]);
          const context = factory(...args);
          contexts.push(context);
          return context;
        },
      },
    },
  );
  return {
    db,
    user,
    chatId,
    scope,
    store,
    rendered,
    delivery,
    photos,
    pins,
    unpins,
    bot,
    message,
    deps,
    contexts,
    contextMetadata,
    handler,
  };
}

function seedDeleteCallback(route: PreviewRoute, setup: ReturnType<typeof setupDeleteContinuation>) {
  const { db, user, chatId, scope, bot, message, deps } = setup;
  const old = deps.eventService.createEvent({
    user_id: user.telegram_id,
    title: 'Confirmed old event',
    start_at: '2026-11-19T09:00:00Z',
    timezone: 'UTC',
    ...(route.inGroup ? { owner_type: 'group' as const, group_id: chatId } : {}),
  });
  const token = issueDeleteConfirmation(
    user.telegram_id,
    chatId,
    [
      {
        eventId: old.id,
        scope,
        title: old.title,
        startAt: old.start_at,
        endAt: old.end_at,
        allDay: false,
        recurring: false,
        past: false,
      },
    ],
    Date.now(),
  );
  for (const [topic, id] of route.inGroup || route.isTopic
    ? [
        [0, GENERAL_PIN],
        [TOPIC, TOPIC_PIN],
      ]
    : [[0, GENERAL_PIN]]) {
    db.query(
      'INSERT INTO weekly_calendar_pins (chat_id, topic_thread_id, generation, pinned_generation, message_id) VALUES (?, ?, 0, 0, ?)',
    ).run(chatId, topic!, id!);
  }
  deps.conversationLogger.logUserMessage(user.telegram_id, message.text, route.inGroup ? chatId : undefined);
  const press = Object.assign(
    new CallbackQueryContext({
      bot,
      update: { update_id: 1 },
      updateId: 1,
      payload: {
        id: 'delete-callback',
        chat_instance: 'test',
        from: { id: user.telegram_id, is_bot: false, first_name: 'Owner' },
        data: `dlc:${token}:a`,
        message,
      },
    }),
    { dbUser: user, userTimezone: user.timezone, lang: 'en' as const, scene: { enter: async () => {} } },
  );
  return { old, press };
}

test.each(ROUTES)('delete continuation keeps creation preview and pin routing for $name', async (route) => {
  const setup = setupDeleteContinuation(route);
  const { db, user, chatId, store, rendered, delivery, photos, pins, unpins, contexts, contextMetadata, handler } =
    setup;
  try {
    const { old, press } = seedDeleteCallback(route, setup);
    await handler(press);
    await delivery.whenIdle();

    expect(photos).toEqual([{ chatId, topicThreadId: route.expectedTopic }]);
    expect(contexts.map((context) => context.topicThreadId)).toEqual([route.expectedTopic, route.expectedTopic]);
    expect(contexts.map((context) => context.isGroup)).toEqual([route.inGroup, route.inGroup]);
    if (!route.inGroup && route.expectedTopic === undefined) expect(contextMetadata).toEqual([undefined, undefined]);
    expect(
      db.query("SELECT chat_id FROM chat_history WHERE role = 'user' AND content LIKE '[Delete confirmation]%'").all(),
    ).toEqual([{ chat_id: route.inGroup ? chatId : null }]);
    expect(
      db
        .query('SELECT user_id, owner_type, group_id FROM events WHERE title = ? AND is_deleted = 0')
        .all('Remaining Thursday creation'),
    ).toEqual([
      {
        user_id: user.telegram_id,
        owner_type: route.inGroup ? 'group' : 'user',
        group_id: route.inGroup ? chatId : null,
      },
    ]);
    expect(rendered.map((job) => job.type)).toEqual(['weekly-overview']);
    const overview = rendered[0];
    if (overview?.type !== 'weekly-overview') throw new Error('Expected the real continuation creation preview');
    expect(overview.data.days.flatMap((day) => day.events)).toEqual([
      expect.objectContaining({ title: 'Remaining Thursday creation', isHighlighted: true }),
    ]);
    expect(
      db.query<{ is_deleted: number }, [number]>('SELECT is_deleted FROM events WHERE id = ?').get(old.id)?.is_deleted,
    ).toBe(1);
    expect(pins).toEqual([{ chatId, messageId: PHOTO_ID, silent: true }]);
    expect(unpins).toEqual([route.expectedTopic === TOPIC ? TOPIC_PIN : GENERAL_PIN]);
    expect(store.weekPin(chatId, route.expectedTopic ?? 0)?.message_id).toBe(PHOTO_ID);
    expect(db.query('SELECT topic_thread_id, state, message_id FROM image_deliveries').all()).toEqual([
      { topic_thread_id: route.expectedTopic ?? 0, state: 'delivered', message_id: PHOTO_ID },
    ]);
    if (route.inGroup || route.isTopic) {
      const untouchedTopic = route.expectedTopic === TOPIC ? 0 : TOPIC;
      expect(store.weekPin(chatId, untouchedTopic)?.message_id).toBe(untouchedTopic === 0 ? GENERAL_PIN : TOPIC_PIN);
    }
  } finally {
    await delivery.whenIdle();
    db.close();
  }
});
