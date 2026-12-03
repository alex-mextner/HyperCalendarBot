import { describe, expect, mock, test } from 'bun:test';
import { Keyboard } from 'gramio';
import { continueWithAgent } from '../../../src/bot/handlers/agent-continuation.ts';
import { beginPickerDelivery, runPickerBatchWithAck } from '../../../src/bot/handlers/picker-invitation.ts';
import { t } from '../../../src/config/constants.ts';
import { ChatHistoryRepository } from '../../../src/database/repositories/chat-history.repository.ts';
import { CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import type { StreamCallbacks, StreamRoundOptions, StreamRoundResult } from '../../../src/services/ai/streaming.ts';
import { handlePickUsers } from '../../../src/services/ai/tool-handlers/meta.ts';
import { handleSendInvitation } from '../../../src/services/ai/tool-handlers/sharing.ts';
import { createAgentRunFixture, isValidatorCall, setupInvitations, USER_ID } from './agent-run-helpers.ts';

const GROUP = -100456;
const INVITEE = 789;

function answer(text: string): StreamRoundResult {
  return {
    text,
    toolCalls: [],
    finishReason: 'stop',
    assistantMessage: { role: 'assistant', content: text },
    providerUsed: 'synthetic',
  };
}

describe('private picker keeps its originating dialogue', () => {
  test('unknown username from a group is delivered privately but revoked by group Cancel after restart', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const event = setupInvitations(db, ctx);
    const requests: { chatId: number; requestId: number }[] = [];
    const groupCtx = {
      ...ctx,
      chatId: GROUP,
      groupChatId: GROUP,
      isGroup: true,
      messageText: 'Invite @synthetic_missing',
      resolveUsername: async () => null,
      sender: {
        ...sender,
        sendUserPicker: async (chatId: number, _text: string, requestId: number) => {
          requests.push({ chatId, requestId });
          return { message_id: 71 };
        },
      },
    };
    try {
      const result = await handleSendInvitation(groupCtx, {
        event_id: event.id,
        invitee_username: 'synthetic_missing',
      });
      expect(result.awaitingInput).toEqual({ kind: 'chat' });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.chatId).toBe(USER_ID);
      new CalendarBotAgent(config, sender).cancelConversation(USER_ID, GROUP, ctx.chatHistory);
      const restarted = new ChatHistoryRepository(db);
      expect(restarted.takePickerRequest(USER_ID, USER_ID, requests[0]!.requestId)).toBeFalsy();
      expect(ctx.sharing!.invitationRepo.getByEvent(event.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('an old picker cannot claim a later picker for the same event', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const requests: number[] = [];
    ctx.sender = {
      ...sender,
      sendUserPicker: async (_chatId, _text, requestId) => {
        requests.push(requestId);
        return { message_id: 71 };
      },
    };
    try {
      await handlePickUsers(ctx, { event_id: 77, prompt: 'Old request' });
      new CalendarBotAgent(config, sender).cancelConversation(USER_ID, USER_ID, ctx.chatHistory);
      await handlePickUsers(ctx, { event_id: 77, prompt: 'New request for the same event' });
      expect(requests[0]).not.toBe(requests[1]);
      expect(requests.every((id) => id < 0)).toBe(true);
      // Even a legacy event id equal to the new row id cannot claim its negative token.
      expect(ctx.chatHistory.takePickerRequest(USER_ID, USER_ID, -requests[1]!)).toBeNull();
      const restarted = new ChatHistoryRepository(db);
      expect(restarted.takePickerRequest(USER_ID, USER_ID, requests[0]!)).toBeFalsy();
      expect(restarted.takePickerRequest(USER_ID, USER_ID, requests[1]!)).toEqual({
        eventId: 77,
        originChatId: USER_ID,
      });
      expect(restarted.takePickerRequest(USER_ID, USER_ID, requests[1]!)).toBeFalsy();
    } finally {
      db.close();
    }
  });

  test('pre-release pickers without origin ownership fail closed after restart', () => {
    const { db, ctx } = createAgentRunFixture();
    try {
      ctx.chatHistory.save(
        USER_ID,
        'assistant',
        JSON.stringify({ kind: 'picker_request', requestId: 77, active: true }),
      );
      expect(new ChatHistoryRepository(db).takePickerRequest(USER_ID, USER_ID, 77)).toBeFalsy();
    } finally {
      db.close();
    }
  });

  test('picker ownership rejects foreign actors and chats, while delivery-chat Cancel also revokes it', () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    ctx.userRepo.create({ telegram_id: USER_ID + 1, timezone: 'UTC' });
    const agent = new CalendarBotAgent(config, sender);
    try {
      const requestId = ctx.chatHistory.recordPickerRequest(USER_ID, USER_ID, 77, GROUP);
      agent.cancelConversation(USER_ID, GROUP - 1, ctx.chatHistory);
      expect(beginPickerDelivery(USER_ID + 1, USER_ID, requestId, ctx.chatHistory, agent)).toBeNull();
      expect(beginPickerDelivery(USER_ID, GROUP, requestId, ctx.chatHistory, agent)).toBeNull();
      const external = beginPickerDelivery(USER_ID, USER_ID, requestId, ctx.chatHistory, agent)!;
      expect(external.eventId).toBe(77);
      agent.cancelConversation(USER_ID + 1, GROUP, ctx.chatHistory);
      expect(external.signal.aborted).toBe(false);
      agent.cancelConversation(USER_ID, USER_ID, ctx.chatHistory);
      expect(external.signal.aborted).toBe(true);
      external.release();
      const another = ctx.chatHistory.recordPickerRequest(USER_ID, USER_ID, 77, GROUP);
      agent.cancelConversation(USER_ID, USER_ID, ctx.chatHistory);
      expect(new ChatHistoryRepository(db).takePickerRequest(USER_ID, USER_ID, another)).toBeNull();
    } finally {
      db.close();
    }
  });

  test('issuance stays in the signed 32-bit Telegram namespace and fails closed when exhausted', () => {
    const { db, ctx } = createAgentRunFixture();
    try {
      ctx.chatHistory.save(USER_ID, 'user', 'Seed history sequence');
      db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'chat_history'").run(2 ** 31 - 1);
      const requestId = ctx.chatHistory.recordPickerRequest(USER_ID, USER_ID, 77, GROUP);
      expect(requestId).toBe(-(2 ** 31));
      expect(JSON.stringify(new Keyboard().requestUsers('Synthetic picker', requestId))).toContain(
        '"request_id":-2147483648',
      );
      expect(
        JSON.stringify(new Keyboard().requestChat('Synthetic group picker', requestId, { chat_is_channel: false })),
      ).toContain('"request_id":-2147483648');
      expect(() => ctx.chatHistory.recordPickerRequest(USER_ID, USER_ID, 77, GROUP)).toThrow('signed 32-bit range');
      expect(ctx.chatHistory.takePickerRequest(USER_ID, USER_ID, requestId - 1)).toBeNull();
      expect(ctx.chatHistory.takePickerRequest(USER_ID, USER_ID, requestId)).toEqual({
        eventId: 77,
        originChatId: GROUP,
      });
    } finally {
      db.close();
    }
  });

  test('group Cancel during private picker acknowledgement prevents any invitation or delivery', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const event = setupInvitations(db, ctx);
    ctx.userRepo.create({ telegram_id: INVITEE, timezone: 'UTC' });
    const agent = new CalendarBotAgent(config, sender);
    const requestId = ctx.chatHistory.recordPickerRequest(USER_ID, USER_ID, event.id, GROUP);
    const external = beginPickerDelivery(USER_ID, USER_ID, requestId, ctx.chatHistory, agent)!;
    const entered = Promise.withResolvers<void>();
    const releaseAck = Promise.withResolvers<void>();
    const editAck = mock(async () => {});
    const clearKeyboard = mock(async () => {});
    const pending = runPickerBatchWithAck(
      {
        eventId: event.id,
        inviter: ctx.user,
        invitees: [{ userId: INVITEE, firstName: 'Synthetic invitee' }],
        lang: 'en',
        fallbackChatId: USER_ID,
      },
      {
        sender,
        eventService: ctx.eventService,
        userRepo: ctx.userRepo,
        invitationRepo: ctx.sharing!.invitationRepo,
        invitationService: ctx.sharing!.invitationService,
        signal: external.signal,
        isCancelled: () => external.signal.aborted,
      },
      {
        sendAck: async () => {
          entered.resolve();
          await releaseAck.promise;
          return { message_id: 72 };
        },
        editAck,
        clearKeyboard,
      },
    );
    try {
      await entered.promise;
      agent.cancelConversation(USER_ID, GROUP, ctx.chatHistory);
      releaseAck.resolve();
      const result = await pending;
      expect(result.receipts).toEqual([]);
      expect(ctx.sharing!.invitationRepo.getByEvent(event.id)).toEqual([]);
      expect(sender.sendMessage).not.toHaveBeenCalled();
      expect(editAck).toHaveBeenCalledTimes(1);
      expect(editAck).toHaveBeenCalledWith(72, t('en').cancelled);
      expect(clearKeyboard).not.toHaveBeenCalled();
    } finally {
      releaseAck.resolve();
      await pending;
      external.release();
      db.close();
    }
  });

  test('a private continuation keeps its origin-group cancellation while a provider is pending', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const delivered: string[] = [];
    sender.sendMessage = async (_chatId, text) => {
      delivered.push(text);
      return { message_id: 74 };
    };
    sender.editMessageText = async (_chatId, _id, text) => {
      delivered.push(text);
    };
    const stream = async (opts: StreamRoundOptions, callbacks: StreamCallbacks = {}): Promise<StreamRoundResult> => {
      if (isValidatorCall(opts)) return answer('APPROVE');
      entered.resolve();
      await finish.promise;
      callbacks.onTextDelta?.('FORBIDDEN OLD CONTINUATION');
      return answer('FORBIDDEN OLD CONTINUATION');
    };
    const agent = new CalendarBotAgent(config, sender, { streamImpl: stream });
    const requestId = ctx.chatHistory.recordPickerRequest(USER_ID, USER_ID, 77, GROUP);
    const owner = beginPickerDelivery(USER_ID, USER_ID, requestId, ctx.chatHistory, agent)!;
    const pending = continueWithAgent(
      ctx.user,
      'Report the recorded picker outcome',
      {
        agent,
        buildContext: () => ({ ...ctx, retryEnqueue: undefined }),
      },
      USER_ID,
      undefined,
      undefined,
      owner.signal,
    );
    try {
      await entered.promise;
      agent.cancelConversation(USER_ID, GROUP, ctx.chatHistory);
      finish.resolve();
      await pending;
      expect(delivered.some((text) => text.includes('FORBIDDEN OLD CONTINUATION'))).toBe(false);
    } finally {
      finish.resolve();
      await pending;
      owner.release();
      db.close();
    }
  });
});
