import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { buildAgentContextFactory } from '../../../src/bot/handlers/message/agent-context.ts';
import { ChatHistoryRepository } from '../../../src/database/repositories/chat-history.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../../src/database/repositories/event-reminder.repository.ts';
import { HolidayRepository } from '../../../src/database/repositories/holiday.repository.ts';
import { IntentRepository } from '../../../src/database/repositories/intent.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { WorkflowSessionRepository } from '../../../src/database/repositories/workflow-session.repository.ts';
import { CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import { _resetToolThrottleForTest, executeTool } from '../../../src/services/ai/tool-executor.ts';
import type { AgentContext, TelegramSender } from '../../../src/services/ai/types.ts';
import { ConversationLogger } from '../../../src/services/conversation-logger.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import { HolidayService } from '../../../src/services/holiday/holiday-service.ts';
import { flushCreationPreviews } from '../../../src/services/image/creation-preview.ts';
import type { ImageDelivery } from '../../../src/services/image/image-delivery.ts';
import { IntentExecutor } from '../../../src/services/intent/intent-executor.ts';
import { IntentMatcher } from '../../../src/services/intent/intent-matcher.ts';
import { adminFromTelegram, IntentRevisionService } from '../../../src/services/intent/revision-service.ts';
import type { JsonValue } from '../../../src/services/intent/rule-fingerprint.ts';
import { seedIntents } from '../../../src/services/intent/seed-catalog.ts';
import { runSyntheticIntent } from '../../../src/services/intent/synthetic-intent-run.ts';
import { SyntheticPipelineRunner } from '../../../src/worker/ai-messages-queue.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { installSeed, openTempRegistry, type TempRegistry } from '../../helpers/intent-registry.ts';

const USER_ID = 890030102;
const MESSAGE = 'scheduled preview';
let registry: TempRegistry;
let deliveries: ImageDelivery[];

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  _resetToolThrottleForTest();
  registry = openTempRegistry();
  deliveries = [];
});

afterEach(async () => {
  for (const delivery of deliveries) await delivery.whenIdle();
  registry.close();
  setSystemTime();
});

function fixture(receiptFails = false, readOnly = false) {
  const db = registry.db;
  installSeed(db, [seedIntents.find((seed) => seed.canonical_name === 'basis.time.now')!]);
  const users = new UserRepository(db);
  const user = users.create({ telegram_id: USER_ID, timezone: 'UTC', language: 'en' });
  const intents = new IntentRepository(db);
  const revisions = new IntentRevisionService(db, { sessions: new WorkflowSessionRepository(db) });
  const admin = adminFromTelegram(42, 42)!;
  const steps: JsonValue[] = [
    readOnly
      ? { call: 'get_events', input: { start_date: '2026-11-19', end_date: '2026-11-19' } }
      : {
          call: 'create_event',
          input: {
            title: 'Scheduled Thursday',
            start_at: '2026-11-19T13:00:00Z',
            end_at: '2026-11-19T14:00:00Z',
          },
        },
    { respond: readOnly ? 'Checked.' : 'Saved.' },
  ];
  const proposed = revisions.propose(
    {
      type: 'operations',
      summary: 'Add the scheduled preview regression rule',
      operations: [
        {
          kind: 'create',
          sourceNames: [],
          reason: 'scheduled use',
          intents: [
            {
              canonical_name: 'manual.scheduled_preview',
              pattern: '^scheduled preview$',
              workflow: { version: 2, steps },
              phrases: [MESSAGE],
              trigger_words: ['preview'],
              source_message: MESSAGE,
            },
          ],
        },
      ],
    },
    { kind: 'manual', principal: admin },
  );
  if (proposed.status !== 'created' || proposed.revision.status !== 'validated')
    throw new Error('Expected a validated scheduled creation rule');
  const { id, bodyHash, baseRevisionId } = proposed.revision;
  if (revisions.approve(admin, { id, bodyHash, baseRevisionId: baseRevisionId! }).status !== 'active')
    throw new Error('Expected an active scheduled creation rule');
  const matcher = new IntentMatcher();
  matcher.load(intents.getApproved());

  const receipts: { chatId: number; text: string }[] = [];
  const photos: { chatId: number; filename: string }[] = [];
  const pins: { chatId: number; id: number }[] = [];
  const order: string[] = [];
  const rendered: ImageRenderJob[] = [];
  const { delivery } = makeImageDelivery(async (job) => {
    rendered.push(job);
    order.push('render');
    return png();
  });
  deliveries.push(delivery);
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async (chatId, messageId) => {
      pins.push({ chatId, id: messageId });
      return true;
    },
    unpinMessage: async () => true,
  });
  const sender: TelegramSender = {
    sendMessage: async (chatId, text) => {
      receipts.push({ chatId, text });
      order.push('receipt');
      if (receiptFails) throw new Error('Synthetic receipt refused');
      return { message_id: 11 };
    },
    editMessageText: async () => {},
    sendPhoto: async (chatId, file) => {
      photos.push({ chatId, filename: file.name });
      return { message_id: 777 };
    },
  };
  const agent = new CalendarBotAgent({}, sender);
  const history = new ChatHistoryRepository(db);
  const events = new EventService({ eventRepo: new EventRepository(db) });
  const buildContext = buildAgentContextFactory({
    agent,
    eventService: events,
    holidayService: new HolidayService(new HolidayRepository(db)),
    chatHistory: history,
    conversationLogger: new ConversationLogger(history),
    userRepo: users,
    eventReminderRepo: new EventReminderRepository(db),
    sceneStorage: { get: async () => undefined, delete: async () => {} },
    imageDelivery: delivery,
  });
  const contexts: AgentContext[] = [];
  const getSender = mock(() => agent.getSender());
  const fallback = mock(async () => {});
  const runner = new SyntheticPipelineRunner({
    contextBuilder: (owner, chatId, message) => {
      const ctx = buildContext(owner, chatId, message);
      expect(ctx.sender).toBeUndefined();
      contexts.push(ctx);
      return ctx;
    },
    intentRun: (ctx, message) =>
      runSyntheticIntent(
        { matcher, intentRepo: intents, executor: new IntentExecutor(), executeTool, getSender },
        ctx,
        message,
      ),
    agentRun: fallback,
  });
  return {
    run: (message = MESSAGE) => runner.run(user, { userId: USER_ID, message, source: 'scheduled' }),
    events,
    contexts,
    delivery,
    getSender,
    fallback,
    receipts,
    photos,
    pins,
    order,
    rendered,
  };
}

test.each([
  false,
  true,
])('a synthetic creation delivers one week after the receipt attempt (receiptFails=%s)', async (fails) => {
  const f = fixture(fails);
  await f.run();
  await f.delivery.whenIdle();
  expect(f.fallback).not.toHaveBeenCalled();
  expect(f.getSender).toHaveBeenCalledTimes(1);
  expect(f.receipts).toEqual([{ chatId: USER_ID, text: 'Saved.' }]);
  expect(f.order.slice(0, 2)).toEqual(['receipt', 'render']);
  expect(f.events.getEventsForWeek(USER_ID, new Date(), 'UTC').map((occ) => occ.event.title)).toEqual([
    'Scheduled Thursday',
  ]);
  expect(f.rendered.map((job) => job.type)).toEqual(['weekly-overview']);
  const week = f.rendered[0];
  if (week?.type !== 'weekly-overview') throw new Error('Expected the saved event current week');
  expect(week.data.days.flatMap((day) => day.events).map((event) => [event.title, event.isHighlighted])).toEqual([
    ['Scheduled Thursday', true],
  ]);
  expect(f.photos).toEqual([{ chatId: USER_ID, filename: 'week.png' }]);
  expect(f.pins).toEqual([{ chatId: USER_ID, id: 777 }]);
  const ctx = f.contexts[0];
  if (!ctx) throw new Error('Expected the real factory context');
  expect(ctx.chatId).toBe(USER_ID);
  expect(ctx.isGroup).toBe(false);
  expect(ctx.groupChatId).toBeUndefined();
  await flushCreationPreviews(ctx);
  await f.delivery.whenIdle();
  expect(f.photos).toHaveLength(1);
  expect(f.pins).toHaveLength(1);
  expect(f.receipts).toHaveLength(1);
});

test('a synthetic unmatched message has no creation preview', async () => {
  const f = fixture();
  await f.run('an unmatched request');
  await f.delivery.whenIdle();
  expect(f.fallback).toHaveBeenCalledTimes(1);
  expect(f.getSender).not.toHaveBeenCalled();
  expect(f.receipts).toEqual([]);
  expect(f.rendered).toEqual([]);
  expect(f.photos).toEqual([]);
  expect(f.pins).toEqual([]);
});

test('a matched synthetic read sends only its existing response', async () => {
  const f = fixture(false, true);
  await f.run();
  await f.delivery.whenIdle();
  expect(f.fallback).not.toHaveBeenCalled();
  expect(f.receipts).toEqual([{ chatId: USER_ID, text: 'Checked.' }]);
  expect(f.rendered).toEqual([]);
  expect(f.photos).toEqual([]);
  expect(f.pins).toEqual([]);
});
