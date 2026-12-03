import { describe, expect, mock, test } from 'bun:test';
import { t } from '../../../src/config/constants.ts';
import { senderForTurn } from '../../../src/services/ai/agent/turn-writer.ts';
import { CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import { withChatTurn } from '../../../src/services/ai/chat-turn-context.ts';
import {
  approveDeletes,
  cancelDeleteConfirmations,
  consumeDeleteApproval,
  issueDeleteConfirmation,
  takeDeleteConfirmation,
} from '../../../src/services/ai/delete-confirmation.ts';
import { confirmRecipientApproval, issueRecipientApproval } from '../../../src/services/ai/recipient-confirmation.ts';
import type { StreamCallbacks, StreamRoundOptions, StreamRoundResult } from '../../../src/services/ai/streaming.ts';
import { handlePickUsers } from '../../../src/services/ai/tool-handlers/meta.ts';
import type { AgentContext } from '../../../src/services/ai/types.ts';
import { SyntheticPipelineRunner } from '../../../src/worker/ai-messages-queue.ts';
import { createAgentRunFixture, isValidatorCall, makeStreamImpl, USER_ID } from './agent-run-helpers.ts';

function turn(ctx: AgentContext, text: string): AgentContext {
  return { ...ctx, messageText: text, chatHistoryId: ctx.chatHistory.save(USER_ID, 'user', text) };
}

function answer(text: string): StreamRoundResult {
  return {
    text,
    toolCalls: [],
    finishReason: 'stop',
    assistantMessage: { role: 'assistant', content: text },
    providerUsed: 'synthetic',
  };
}

describe('user cancellation owns the dialogue lifetime', () => {
  test.each([
    'Отмена',
    '/cancel',
    '/cancel@CalendarStageBot',
    'Cancel',
    'Забей',
  ])('%s finishes without any model or validator call', async (text) => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const stream = mock(async () => answer('This should never be generated.'));
    try {
      const result = await new CalendarBotAgent(config, sender, { streamImpl: stream }).run(turn(ctx, text));
      expect(stream).not.toHaveBeenCalled();
      expect(result.responseText).toBe(t('en').cancelled);
      expect(result.toolCalls).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('Cancel invalidates pending occurrence deletion and existing grants only in its own dialogue', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const otherChat = -987001;
    const target = {
      eventId: 73001,
      scope: 'personal' as const,
      occurrenceStartAt: '2026-11-25T10:30:00.000Z',
      title: 'Synthetic recurrence',
      startAt: '2026-11-26T10:30:00.000Z',
      endAt: null,
      allDay: false,
      recurring: true,
      past: false,
    };
    const pending = issueDeleteConfirmation(USER_ID, USER_ID, [target]);
    const otherPending = issueDeleteConfirmation(USER_ID, otherChat, [target]);
    approveDeletes(USER_ID, USER_ID, [target, target.eventId]);
    approveDeletes(USER_ID, otherChat, [target]);
    approveDeletes(USER_ID + 1, USER_ID, [target]);
    const agent = new CalendarBotAgent(config, sender, { streamImpl: makeStreamImpl([]).impl });
    try {
      await agent.run(turn(ctx, '/cancel'));
      expect(takeDeleteConfirmation(pending, USER_ID, USER_ID)).toBeNull();
      expect(consumeDeleteApproval(USER_ID, USER_ID, target.eventId, Date.now(), target.occurrenceStartAt)).toBe(false);
      expect(consumeDeleteApproval(USER_ID, USER_ID, target.eventId)).toBe(false);
      expect(takeDeleteConfirmation(otherPending, USER_ID, otherChat)).toEqual([target]);
      expect(consumeDeleteApproval(USER_ID, otherChat, target.eventId, Date.now(), target.occurrenceStartAt)).toBe(
        true,
      );
      expect(consumeDeleteApproval(USER_ID + 1, USER_ID, target.eventId, Date.now(), target.occurrenceStartAt)).toBe(
        true,
      );
    } finally {
      cancelDeleteConfirmations(USER_ID, USER_ID);
      cancelDeleteConfirmations(USER_ID, otherChat);
      cancelDeleteConfirmations(USER_ID + 1, USER_ID);
      db.close();
    }
  });

  test('cancel aborts an active provider immediately and late tool calls cannot write or send a fallback', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const retry = mock(async () => true);
    const delivered: string[] = [];
    sender.sendMessage = async (_chatId, text) => {
      delivered.push(text);
      return { message_id: 42 };
    };
    sender.editMessageText = async (_chatId, _messageId, text) => {
      delivered.push(text);
    };
    const stream = async (options: StreamRoundOptions, callbacks: StreamCallbacks = {}): Promise<StreamRoundResult> => {
      if (isValidatorCall(options)) return answer('APPROVE');
      started.resolve();
      await late.promise;
      callbacks.onTextDelta?.('LATE CANCELLED ANSWER');
      const input = { title: 'Forbidden late write', start_at: new Date(Date.now() + 86400000).toISOString() };
      return {
        text: '',
        toolCalls: [{ id: 'late-write', name: 'create_event', arguments: JSON.stringify(input) }],
        finishReason: 'tool_calls',
        assistantMessage: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'late-write',
              type: 'function',
              function: { name: 'create_event', arguments: JSON.stringify(input) },
            },
          ],
        },
        providerUsed: 'synthetic',
      };
    };
    const agent = new CalendarBotAgent(config, sender, { streamImpl: stream });
    const activeCtx = { ...turn(ctx, 'Create a synthetic event'), retryEnqueue: retry };
    const active = agent.run(activeCtx);
    await started.promise;
    const cancelled = agent.run(turn(ctx, '/cancel'));
    try {
      expect(activeCtx.requestSignal?.aborted).toBe(true);
      await cancelled;
    } finally {
      late.resolve();
      await active;
      await cancelled;
    }
    try {
      expect(
        ctx.eventService.getEventsInRange(
          USER_ID,
          new Date().toISOString(),
          new Date(Date.now() + 7 * 86400000).toISOString(),
        ),
      ).toEqual([]);
      expect(retry).not.toHaveBeenCalled();
      expect(delivered.some((text) => text.includes('LATE CANCELLED ANSWER'))).toBe(false);
      expect(delivered.filter((text) => text === t('en').cancelled)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('an explicit replacement task runs once with no cancelled question in its model context', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const script = makeStreamImpl([{ kind: 'text', text: 'The new request is answered.' }]);
    const agent = new CalendarBotAgent(config, sender, { streamImpl: script.impl });
    ctx.chatHistory.save(USER_ID, 'user', 'OLD PENDING REQUEST');
    ctx.conversationLogger.logBotResponse(USER_ID, 'OLD PENDING QUESTION');
    try {
      await agent.run(turn(ctx, 'Забей\nДругая задача\nShow my free time'));
      expect(script.calls).toHaveLength(1);
      const messages = JSON.stringify(script.calls[0]?.messages);
      expect(messages).not.toContain('OLD PENDING REQUEST');
      expect(messages).not.toContain('OLD PENDING QUESTION');
      expect(messages).toContain('Show my free time');
    } finally {
      db.close();
    }
  });

  test('an ordinary calendar request containing cancel still reaches the agent', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const script = makeStreamImpl([{ kind: 'text', text: 'Which event do you mean?' }]);
    try {
      await new CalendarBotAgent(config, sender, { streamImpl: script.impl }).run(turn(ctx, 'Cancel tomorrow’s event'));
      expect(script.calls).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe('cancelled delivery and durable retries', () => {
  test('a late output callback cannot send text, photos or a fallback after Cancel', async () => {
    const { db, ctx, sender } = createAgentRunFixture();
    const abort = new AbortController();
    const photo = mock(async () => ({ message_id: 78 }));
    sender.sendPhoto = photo;
    const guarded = senderForTurn({ ...ctx, userCancelSignal: abort.signal }, sender);
    abort.abort();
    try {
      await expect(guarded.sendMessage(USER_ID, 'Late fallback')).rejects.toThrow();
      await expect(guarded.sendPhoto!(USER_ID, new File([], 'synthetic.png'))).rejects.toThrow();
      expect(sender.sendMessage).not.toHaveBeenCalled();
      expect(photo).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  test('a retry stored before cancellation is discarded before intent routing after a restart', async () => {
    const { db, ctx } = createAgentRunFixture();
    const intentRun = mock(async () => ({ handled: false }));
    const agentRun = mock(async () => {});
    const job = {
      userId: USER_ID,
      message: 'OLD RETRY',
      source: 'trigger' as const,
      retryAttempt: 1,
      retryCancellationId: 0,
    };
    ctx.chatHistory.recordCancellation(USER_ID);
    try {
      const restartedRunner = new SyntheticPipelineRunner({ contextBuilder: () => ({ ...ctx }), intentRun, agentRun });
      await restartedRunner.run(ctx.user, job);
      expect(intentRun).not.toHaveBeenCalled();
      expect(agentRun).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  test('a new retry created after cancellation belongs to the new dialogue', async () => {
    const { db, ctx } = createAgentRunFixture();
    const boundary = ctx.chatHistory.recordCancellation(USER_ID);
    const intentRun = mock(async () => ({ handled: false }));
    const agentRun = mock(async () => {});
    try {
      await new SyntheticPipelineRunner({ contextBuilder: () => ({ ...ctx }), intentRun, agentRun }).run(ctx.user, {
        userId: USER_ID,
        message: 'NEW RETRY',
        source: 'trigger',
        retryAttempt: 1,
        retryCancellationId: boundary,
      });
      expect(intentRun).toHaveBeenCalledTimes(1);
      expect(agentRun).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });
});

describe('pending actions cannot outlive their dialogue', () => {
  test('Cancel revokes an unconsumed recipient approval', () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const token = issueRecipientApproval(USER_ID, 77, 9001);
    try {
      new CalendarBotAgent(config, sender).cancelConversation(USER_ID, USER_ID, ctx.chatHistory);
      expect(confirmRecipientApproval(token, USER_ID, USER_ID)).toBeNull();
    } finally {
      db.close();
    }
  });

  test('a picker issued before Cancel cannot invite after restart, while a new picker can', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const requestIds: number[] = [];
    ctx.sender = {
      ...sender,
      sendUserPicker: async (_chatId, _text, requestId) => {
        requestIds.push(requestId);
        return { message_id: 71 };
      },
    };
    try {
      await handlePickUsers(ctx, { event_id: 77, prompt: 'Synthetic selection' });
      new CalendarBotAgent(config, sender).cancelConversation(USER_ID, USER_ID, ctx.chatHistory);
      expect(ctx.chatHistory.takePickerRequest(USER_ID, USER_ID, requestIds[0]!)).toBeNull();
      await handlePickUsers(ctx, { event_id: 77, prompt: 'New synthetic selection' });
      expect(ctx.chatHistory.takePickerRequest(USER_ID, USER_ID, requestIds[1]!)).toEqual({
        eventId: 77,
        originChatId: USER_ID,
      });
      expect(ctx.chatHistory.takePickerRequest(USER_ID, USER_ID, requestIds[1]!)).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe('cancel races retain committed facts', () => {
  test('Cancel releases a queued reserved turn without reordering its history or starting another request', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const started = Promise.withResolvers<void>();
    const producerFinish = Promise.withResolvers<void>();
    let providerCalls = 0;
    const stream = async (): Promise<StreamRoundResult> => {
      providerCalls += 1;
      started.resolve();
      await producerFinish.promise;
      return answer('Old producer finally settled');
    };
    const agent = new CalendarBotAgent(config, sender, { streamImpl: stream });
    const running = agent.run(turn(ctx, 'First request'));
    await started.promise;
    const queuedCtx = turn(ctx, 'Queued request that must never start');
    const rowId = queuedCtx.chatHistoryId!;
    const reservation = agent.reserveChatTurn(USER_ID, rowId);
    const queued = withChatTurn(reservation, () => agent.run(queuedCtx));
    ctx.chatHistory.save(USER_ID, 'assistant', 'Existing response after the queued row');
    const row = () =>
      db
        .query<{ content: string; turn_order: number | null }, [number]>(
          'SELECT content, turn_order FROM chat_history WHERE id = ?',
        )
        .get(rowId);
    const before = row();
    try {
      expect(before).toEqual({ content: 'Queued request that must never start', turn_order: null });
      agent.cancelConversation(USER_ID, USER_ID, ctx.chatHistory);
      const result = await queued;
      expect(row()).toEqual(before);
      expect(result).toEqual({ responseText: '', toolCalls: [], toolResults: [] });
      expect(queuedCtx.turnStartedAt).toBeUndefined();
      expect(queuedCtx.requestSignal).toBeUndefined();
      expect(queuedCtx.dayReferences).toBeUndefined();
      expect(providerCalls).toBe(1);
      expect(
        ctx.eventService.getEventsInRange(
          USER_ID,
          new Date().toISOString(),
          new Date(Date.now() + 7 * 86400000).toISOString(),
        ),
      ).toEqual([]);
    } finally {
      producerFinish.resolve();
      await Promise.all([running, queued]);
      reservation.release();
      db.close();
    }
  });

  test('a provider ignoring abort cannot block the next task or release its gate when it finishes late', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const oldStarted = Promise.withResolvers<void>();
    const oldFinish = Promise.withResolvers<void>();
    const oldProducerDone = Promise.withResolvers<void>();
    const newStarted = Promise.withResolvers<void>();
    const newFinish = Promise.withResolvers<void>();
    let calls = 0;
    let thirdStarted = false;
    const stream = async (options: StreamRoundOptions, callbacks: StreamCallbacks = {}): Promise<StreamRoundResult> => {
      if (isValidatorCall(options)) return answer('APPROVE');
      const call = ++calls;
      if (call === 1) {
        oldStarted.resolve();
        await oldFinish.promise;
        callbacks.onTextDelta?.('OLD LATE OUTPUT');
        oldProducerDone.resolve();
        return answer('OLD LATE OUTPUT');
      }
      if (call === 2) {
        newStarted.resolve();
        await newFinish.promise;
        callbacks.onTextDelta?.('NEW ANSWER');
        return answer('NEW ANSWER');
      }
      thirdStarted = true;
      callbacks.onTextDelta?.('THIRD ANSWER');
      return answer('THIRD ANSWER');
    };
    const agent = new CalendarBotAgent(config, sender, { streamImpl: stream });
    const old = agent.run(turn(ctx, 'Old request'));
    await oldStarted.promise;
    await agent.run(turn(ctx, '/cancel'));
    const freshCtx = turn(ctx, 'New request');
    const fresh = agent.run(freshCtx);
    await newStarted.promise;
    const third = agent.run(turn(ctx, 'Following request'));
    try {
      oldFinish.resolve();
      await oldProducerDone.promise;
      await old;
      expect(freshCtx.requestSignal?.aborted).toBe(false);
      expect(thirdStarted).toBe(false);
    } finally {
      newFinish.resolve();
      oldFinish.resolve();
    }
    try {
      expect((await fresh).responseText).toBe('NEW ANSWER');
      expect((await third).responseText).toBe('THIRD ANSWER');
      expect(calls).toBe(3);
    } finally {
      db.close();
    }
  });

  test('a delayed old Cancel message cannot cancel a newer run', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const oldCancel = turn(ctx, 'Отмена');
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const stream = async (options: StreamRoundOptions, callbacks: StreamCallbacks = {}) => {
      if (isValidatorCall(options)) return answer('APPROVE');
      started.resolve();
      await finish.promise;
      callbacks.onTextDelta?.('New task answered');
      return answer('New task answered');
    };
    const agent = new CalendarBotAgent(config, sender, { streamImpl: stream });
    await agent.run(oldCancel);
    const freshCtx = turn(ctx, 'New user request');
    const fresh = agent.run(freshCtx);
    await started.promise;
    try {
      await agent.run(oldCancel);
      expect(freshCtx.requestSignal?.aborted).toBe(false);
    } finally {
      finish.resolve();
    }
    try {
      expect((await fresh).responseText).toContain('New task answered');
    } finally {
      db.close();
    }
  });

  test('Cancel aborts the validator and never runs its corrective tools', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const validating = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    let calls = 0;
    let validatorSignal: AbortSignal | undefined;
    const stream = async (options: StreamRoundOptions): Promise<StreamRoundResult> => {
      calls += 1;
      if (!isValidatorCall(options)) return answer('Synthetic answer');
      validatorSignal = options.signal;
      validating.resolve();
      await late.promise;
      return answer('REJECT: run get_events');
    };
    const agent = new CalendarBotAgent(config, sender, { streamImpl: stream });
    const active = agent.run(turn(ctx, 'Synthetic question'));
    await validating.promise;
    try {
      await agent.run(turn(ctx, '/cancel'));
      expect(validatorSignal?.aborted).toBe(true);
    } finally {
      late.resolve();
    }
    try {
      const result = await active;
      expect(result.metrics?.termination).toBe('cancelled');
      expect(calls).toBe(2);
      expect(result.toolCalls).toEqual([]);
      expect(result.responseText).toBe('');
    } finally {
      db.close();
    }
  });

  test('a committed event survives Cancel, the next task starts before old question delivery settles', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    const waiting = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    sender.sendButtons = async () => {
      waiting.resolve();
      await late.promise;
      return { message_id: 72 };
    };
    const script = makeStreamImpl([
      {
        kind: 'tool',
        callId: 'create',
        name: 'create_event',
        input: { title: 'Confirmed before Cancel', start_at: new Date(Date.now() + 86400000).toISOString() },
      },
      {
        kind: 'tool',
        callId: 'question',
        name: 'ask_user',
        input: { question: 'Continue the old task?', options: ['Yes'] },
      },
      { kind: 'text', text: 'New task answered.' },
    ]);
    const agent = new CalendarBotAgent(config, sender, { streamImpl: script.impl });
    const old = agent.run(turn(ctx, 'Create a synthetic event'));
    await waiting.promise;
    try {
      await agent.run(turn(ctx, '/cancel'));
      const fresh = await agent.run(turn(ctx, 'What is my timezone?'));
      expect(fresh.responseText).toContain('New task answered.');
      expect(script.calls).toHaveLength(3);
      expect(agent.isQuestionActive(USER_ID, USER_ID, 72)).toBe(false);
    } finally {
      late.resolve();
    }
    try {
      const result = await old;
      const events = ctx.eventService.getEventsInRange(
        USER_ID,
        new Date().toISOString(),
        new Date(Date.now() + 7 * 86400000).toISOString(),
      );
      expect(events.map((event) => event.event.title)).toEqual(['Confirmed before Cancel']);
      expect(result.toolResults[0]?.success).toBe(true);
      expect(
        ctx.chatHistory
          .getRecent(USER_ID, 30)
          .some((row) => row.role === 'tool' && row.content.includes('Confirmed before Cancel')),
      ).toBe(true);
      expect(agent.isQuestionActive(USER_ID, USER_ID, 72)).toBe(false);
    } finally {
      db.close();
    }
  });
});
