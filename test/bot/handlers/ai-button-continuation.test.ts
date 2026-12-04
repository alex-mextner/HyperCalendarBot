import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Scene } from '@gramio/scenes';
import { Bot, CallbackQueryContext, type TelegramUpdate } from 'gramio';
import { createAiButtonContinuation } from '../../../src/bot/handlers/agent-continuation.ts';
import { createCallbackHandler } from '../../../src/bot/handlers/callback.handler.ts';
import {
  buildAgentContextFactory,
  buildCallbackAgentContextFactory,
} from '../../../src/bot/handlers/message/agent-context.ts';
import { createChatLogging } from '../../../src/bot/middleware/chat-logging.ts';
import { ActionLogRepository } from '../../../src/database/repositories/action-log.repository.ts';
import { GroupSessionRepository } from '../../../src/database/repositories/group-session.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import { currentChatTurn } from '../../../src/services/ai/chat-turn-context.ts';
import type { StreamCallbacks, StreamRoundOptions, StreamRoundResult } from '../../../src/services/ai/streaming.ts';
import type { AgentContext } from '../../../src/services/ai/types.ts';
import { GroupSessionManager } from '../../../src/services/group/group-session.ts';
import { NotificationPreferencesService } from '../../../src/services/notification/preferences.ts';
import {
  type AgentRunFixture,
  createAgentRunFixture,
  fakeMetrics,
  isValidatorCall,
  makeStreamImpl,
  USER_ID,
} from '../../services/ai/agent-run-helpers.ts';

const GROUP_ID = -100200;
const GROUP_TOPIC = 71;
const OTHER_MEMBER = 789;
let callbackId = 0;

describe('ask_user callback preserves its saved conversation', () => {
  let fixture: AgentRunFixture;
  beforeEach(() => {
    fixture = createAgentRunFixture();
  });
  afterEach(() => fixture.db.close());

  function makeTap(chatType: 'private' | 'supergroup', actor = USER_ID, messageId?: number) {
    const { ctx } = fixture;
    const id = ++callbackId;
    const chatId = chatType === 'private' ? USER_ID : GROUP_ID;
    const user = ctx.userRepo.findByTelegramId(actor);
    if (!user) throw new Error('Missing fixture actor');
    const bot = new Bot('123:synthetic');
    bot.api.answerCallbackQuery = async () => true;
    bot.api.editMessageText = async () => true;
    const payload = {
      id: String(id),
      chat_instance: 'synthetic',
      from: { id: actor, is_bot: false, first_name: 'Synthetic' },
      data: chatType === 'private' ? 'ai_btn:No' : `ai_btn:${USER_ID}:No`,
      message: {
        message_id: messageId ?? id,
        date: 1,
        chat: { id: chatId, type: chatType, title: 'Synthetic group' },
        text: 'Should I invite another participant?',
        ...(chatType === 'supergroup' && { message_thread_id: GROUP_TOPIC, is_topic_message: true }),
      },
    };
    const update: TelegramUpdate = { update_id: id, callback_query: payload };
    const tap = Object.assign(new CallbackQueryContext({ bot, update, updateId: id, payload }), {
      dbUser: user,
      userTimezone: user.timezone,
      lang: 'en' as const,
      scene: { enter: async () => {} },
    });
    return { bot, tap, chatId };
  }

  test.each([
    ['private', 'private', false],
    ['group', 'supergroup', false],
    ['group after a rejected outsider tap', 'supergroup', true],
  ] as const)('%s button keeps its conversation and Telegram context', async (_label, chatType, rejectedTap) => {
    const { ctx, config, sender, db } = fixture;
    sender.sendButtons = mock(async () => ({ message_id: 42 }));
    const event = ctx.eventService.createEvent({
      user_id: USER_ID,
      title: 'Synthetic initial title',
      start_at: new Date(Date.now() + 86_400_000).toISOString(),
      timezone: 'UTC',
      ...(chatType === 'supergroup' && { owner_type: 'group' as const, group_id: GROUP_ID, created_by: USER_ID }),
    });
    const title = 'Synthetic group planning';
    const question = 'Should I invite another participant?';
    const reply = 'The event was already renamed to “Synthetic group planning”. I will not invite anyone else.';
    const script = makeStreamImpl([
      { kind: 'tool', callId: 'edit', name: 'update_event', input: { event_id: event.id, title } },
      { kind: 'tool', callId: 'ask', name: 'ask_user', input: { question, options: ['Yes', 'No'] } },
      ...Array.from({ length: 4 }, () => ({ kind: 'text' as const, text: reply })),
    ]);
    const validatorPrompts: string[] = [];
    const streamImpl = async (opts: StreamRoundOptions, callbacks?: StreamCallbacks): Promise<StreamRoundResult> => {
      if (!isValidatorCall(opts)) return script.impl(opts, callbacks);
      const content = opts.messages[1]?.content;
      const prompt = typeof content === 'string' ? content : '';
      validatorPrompts.push(prompt);
      const supported =
        prompt.includes('"tool":"update_event","status":"succeeded in previous turn"') &&
        prompt.includes(title) &&
        prompt.includes(question);
      const text = supported ? 'APPROVE' : 'REJECT: the preceding edit and question are missing';
      return {
        text,
        toolCalls: [],
        finishReason: 'stop',
        assistantMessage: { role: 'assistant', content: text },
        providerUsed: 'mock-validator',
        metrics: fakeMetrics('hf', 10, 2),
      };
    };
    const agent = new CalendarBotAgent(config, sender, { streamImpl });
    const chatHistoryIds = new Map<number, number>();
    const groupSessions = new GroupSessionManager(new GroupSessionRepository(db));
    const messageDeps = {
      agent,
      eventService: ctx.eventService,
      holidayService: ctx.holidayService,
      chatHistory: ctx.chatHistory,
      conversationLogger: ctx.conversationLogger,
      userRepo: ctx.userRepo,
      eventReminderRepo: ctx.eventReminderRepo,
      sceneStorage: { get: async () => undefined, delete: async () => {} },
      chatHistoryIds,
      groupSessions,
    };
    const buildContext = buildAgentContextFactory(messageDeps);
    const groupInfo = chatType === 'supergroup' ? { isGroup: true, groupChatId: GROUP_ID } : undefined;
    const { bot, tap, chatId } = makeTap(chatType);
    ctx.conversationLogger.logUserMessage(USER_ID, 'PRIVATE HISTORY SENTINEL');
    const previousRow = ctx.conversationLogger.logUserMessage(USER_ID, 'Rename the event', groupInfo?.groupChatId);
    chatHistoryIds.set(USER_ID, previousRow);
    const initial = await agent.run(buildContext(ctx.user, chatId, 'Rename the event', groupInfo));
    expect(initial.toolResults.every((result) => result.success)).toBe(true);

    const receivedContexts: AgentContext[] = [];
    const reservations: (number | undefined)[] = [];
    const pending: ReturnType<CalendarBotAgent['run']>[] = [];
    const onAiButtonClick = createAiButtonContinuation({
      userRepo: ctx.userRepo,
      buildContext: buildCallbackAgentContextFactory(messageDeps, tap),
      agent: {
        run: (continuation) => {
          receivedContexts.push({ ...continuation });
          reservations.push(currentChatTurn()?.rowId);
          const run = agent.run(continuation);
          pending.push(run);
          return run;
        },
      },
    });
    const handler = createCallbackHandler(
      ctx.eventService,
      new Scene('unused'),
      ctx.holidayService,
      new NotificationPreferencesService(new NotificationPreferencesRepository(db)),
      { onAiButtonClick },
    );
    const logging = createChatLogging({
      conversationLogger: ctx.conversationLogger,
      actionLog: new ActionLogRepository(db),
      chatHistoryIds,
      reserveChatTurn: (id, rowId) => agent.reserveChatTurn(id, rowId),
      isConnectWizardInput: () => false,
    });
    if (rejectedTap) {
      ctx.userRepo.create({ telegram_id: OTHER_MEMBER, timezone: 'UTC', language: 'en' });
      const beforeTap = ctx.chatHistory.getRecentByChat(GROUP_ID);
      const { tap: outsider } = makeTap('supergroup', OTHER_MEMBER, tap.message?.id);
      groupSessions.activate(GROUP_ID, OTHER_MEMBER, 17);
      groupSessions.tick(GROUP_ID);
      await logging(outsider, () => handler(outsider));
      expect(receivedContexts).toHaveLength(0);
      expect(ctx.chatHistory.getRecentByChat(GROUP_ID)).toEqual(beforeTap);
      expect(chatHistoryIds.has(OTHER_MEMBER)).toBe(false);
    }
    // The map belongs to the person, not the chat. Another chat can update it during a Telegram await.
    let laterRow = 0;
    bot.api.answerCallbackQuery = async () => {
      laterRow = ctx.conversationLogger.logUserMessage(
        USER_ID,
        'LATER OTHER CHAT SENTINEL',
        chatType === 'private' ? GROUP_ID : undefined,
      );
      chatHistoryIds.set(USER_ID, laterRow);
      return true;
    };
    await logging(tap, () => handler(tap));
    const completed = await Promise.all(pending);
    const rows = groupInfo ? ctx.chatHistory.getRecentByChat(GROUP_ID) : ctx.chatHistory.getRecent(USER_ID);
    const answerRows = rows.filter((row) => row.role === 'user' && row.content === 'No');
    expect(answerRows).toHaveLength(1);
    expect(receivedContexts).toHaveLength(1);
    const received = receivedContexts[0]!;
    expect(received.isGroup).toBe(chatType === 'supergroup');
    expect(received.groupChatId).toBe(groupInfo?.groupChatId);
    expect(received.groupTitle).toBe(chatType === 'supergroup' ? 'Synthetic group' : undefined);
    expect(received.topicThreadId).toBe(chatType === 'supergroup' ? GROUP_TOPIC : undefined);
    expect(received.chatHistoryId).toBe(answerRows[0]!.id);
    expect(received.chatHistoryId).not.toBe(laterRow);
    expect(reservations).toEqual([answerRows[0]!.id]);
    expect(currentChatTurn()).toBeUndefined();
    expect(completed[0]?.responseText).toBe(reply);
    expect(completed[0]?.toolCalls).toEqual([]);
    expect(validatorPrompts).toHaveLength(1);
    const finalRequest = JSON.stringify(script.calls.at(-1)?.messages);
    expect(finalRequest).toContain(question);
    expect(finalRequest).not.toContain('LATER OTHER CHAT SENTINEL');
    if (chatType === 'supergroup') {
      expect(finalRequest).not.toContain('PRIVATE HISTORY SENTINEL');
      expect(finalRequest).toContain('## Group Mode');
      expect(finalRequest).toContain('All group members can read everything the bot posts.');
      expect(finalRequest).toContain('Synthetic group');
      expect(groupSessions.getSession(GROUP_ID)).toMatchObject({
        activatedBy: rejectedTap ? OTHER_MEMBER : USER_ID,
        lastBotMessageId: 42,
        remainingMessages: 10,
      });
    } else {
      expect(finalRequest).not.toContain('## Group Mode');
      expect(groupSessions.hasActiveSession(GROUP_ID)).toBe(false);
    }
  });

  test('another group member cannot continue the question addressed to its initiator', async () => {
    const { ctx, db } = fixture;
    const other = 789;
    ctx.userRepo.create({ telegram_id: other, timezone: 'UTC', language: 'en' });
    const { tap } = makeTap('supergroup', other);
    const onAiButtonClick = mock(async () => {});
    const handler = createCallbackHandler(
      ctx.eventService,
      new Scene('unused'),
      ctx.holidayService,
      new NotificationPreferencesService(new NotificationPreferencesRepository(db)),
      { onAiButtonClick },
    );
    await handler(tap);
    expect(onAiButtonClick).not.toHaveBeenCalled();
  });
});
