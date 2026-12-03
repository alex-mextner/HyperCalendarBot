import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { Bot, MessageContext, type TelegramMessage } from 'gramio';
import { recoverImageDeliveries } from '../../../src/bootstrap/image-render.ts';
import { createAiAgentLayer } from '../../../src/bot/pipeline/ai-agent-layer.ts';
import { runPipeline } from '../../../src/bot/pipeline/pipeline.ts';
import type { PipelineLayer } from '../../../src/bot/pipeline/types.ts';
import { ImageDeliveryRepository } from '../../../src/database/repositories/image-delivery.repository.ts';
import { CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import { createTelegramSender } from '../../../src/services/ai/telegram-sender.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import {
  createAgentRunFixture,
  makeStreamImpl,
  type ScriptedRound,
  USER_ID,
} from '../../services/ai/agent-run-helpers.ts';

const TOPIC_ID = 44;
const PHOTO_ID = 701;
const TITLE = 'Supplement event';
const THIS_WEEK = '2026-11-19T09:00:00Z';
let fixture: ReturnType<typeof setup> | undefined;
let restoreFetch: (() => void) | undefined;

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected live request in supplement test'));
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

function setup(options: { start?: string; readOnly?: boolean; failReceipt?: boolean } = {}) {
  const { db, ctx, config } = createAgentRunFixture();
  const order: string[] = [];
  const texts: string[] = [];
  const edits: string[] = [];
  const photos: { chatId: number | string; topic: number | undefined }[] = [];
  const pins: { chatId: number | string; messageId: number }[] = [];
  const bot = new Bot('123:supplement-preview-fixture');
  const response = (id: number): TelegramMessage => ({
    message_id: id,
    date: Math.floor(Date.now() / 1000),
    chat: { id: USER_ID, type: 'private' },
  });
  bot.api.sendMessage = async (params) => {
    texts.push(String(params.text));
    order.push('receipt');
    if (options.failReceipt) throw new Error('Synthetic supplement receipt failure');
    return response(601);
  };
  bot.api.editMessageText = async (params) => {
    edits.push(String(params.text));
    return response(601);
  };
  bot.api.sendChatAction = async () => true;
  bot.api.setMessageReaction = async () => true;
  bot.api.sendPhoto = async (params) => {
    order.push('photo');
    photos.push({ chatId: params.chat_id, topic: params.message_thread_id });
    return response(PHOTO_ID);
  };
  bot.api.pinChatMessage = async (params) => {
    order.push('pin');
    pins.push({ chatId: params.chat_id, messageId: params.message_id });
    return true;
  };
  bot.api.unpinChatMessage = async () => true;
  const sender = createTelegramSender(bot);
  const store = new ImageDeliveryRepository(db);
  const rendered: ImageRenderJob[] = [];
  const { delivery } = makeImageDelivery(
    async (job) => {
      rendered.push(job);
      return png();
    },
    { store },
  );
  recoverImageDeliveries(delivery, sender);
  ctx.imageDelivery = delivery;
  ctx.topicThreadId = TOPIC_ID;
  const start = options.start ?? THIS_WEEK;
  const script: ScriptedRound[] = options.readOnly
    ? [{ kind: 'text', text: 'No additional changes.' }]
    : [
        { kind: 'tool', callId: 'supplement-create', name: 'create_event', input: { title: TITLE, start_at: start } },
        { kind: 'text', text: 'Created Supplement event.' },
      ];
  const { impl } = makeStreamImpl(script);
  const agent = new CalendarBotAgent(config, sender, { streamImpl: impl });
  const layer = createAiAgentLayer({
    agent,
    agentContextBuilder: (user, chatId, text) => {
      ctx.user = user;
      ctx.chatId = chatId;
      ctx.messageText = text;
      return ctx;
    },
  });
  const text = options.readOnly ? 'Show my events.' : `Create Supplement event at ${start}.`;
  const payload: TelegramMessage = {
    message_id: 501,
    date: Math.floor(Date.now() / 1000),
    chat: { id: USER_ID, type: 'private', first_name: 'Supplement tester' },
    from: { id: USER_ID, first_name: 'Supplement tester', is_bot: false },
    text,
    message_thread_id: TOPIC_ID,
    is_topic_message: true,
  };
  const message = Object.assign(
    new MessageContext({ bot, payload, update: { update_id: 901, message: payload }, updateId: 901 }),
    { dbUser: ctx.user, userTimezone: ctx.user.timezone, lang: 'en' as const, scene: { enter: async () => {} } },
  );
  const intent: PipelineLayer = async () => ({
    handled: true,
    needsSupplement: true,
    supplementAutoResponse: 'Automatic response already sent.',
  });
  return {
    db,
    ctx,
    store,
    delivery,
    rendered,
    texts,
    edits,
    photos,
    pins,
    order,
    run: () => runPipeline(message, text, [intent, layer], undefined, 501, true),
  };
}

test('a supplement creation pins its real weekly photo after the receipt in the same private topic', async () => {
  fixture = setup();
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEvent(1, USER_ID)).toMatchObject({ title: TITLE, start_at: THIS_WEEK });
  expect(fixture.texts).toHaveLength(1);
  expect(fixture.texts[0]).toContain(TITLE);
  expect(fixture.edits).toEqual([]);
  expect(fixture.order).toEqual(['receipt', 'photo', 'pin']);
  expect(fixture.photos).toEqual([{ chatId: USER_ID, topic: TOPIC_ID }]);
  expect(fixture.pins).toEqual([{ chatId: USER_ID, messageId: PHOTO_ID }]);
  expect(fixture.store.weekPin(USER_ID, TOPIC_ID)).toMatchObject({ message_id: PHOTO_ID, pinned_generation: 1 });
  expect(fixture.store.weekPin(USER_ID)).toBeNull();
  expect(fixture.rendered).toHaveLength(1);
  const job = fixture.rendered[0];
  if (job?.type !== 'weekly-overview') throw new Error('Expected the created current-week overview');
  expect(job.data.days.flatMap((day) => day.events)).toEqual([
    expect.objectContaining({ title: TITLE, isHighlighted: true }),
  ]);
});

test('a saved supplement event still gets its weekly photo when receipt delivery rejects', async () => {
  fixture = setup({ failReceipt: true });
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEvent(1, USER_ID)?.title).toBe(TITLE);
  expect(fixture.texts).toHaveLength(1);
  expect(fixture.order).toEqual(['receipt', 'photo', 'pin']);
  expect(fixture.photos).toEqual([{ chatId: USER_ID, topic: TOPIC_ID }]);
  expect(fixture.store.weekPin(USER_ID, TOPIC_ID)).toMatchObject({ message_id: PHOTO_ID });
  expect(fixture.pins).toEqual([{ chatId: USER_ID, messageId: PHOTO_ID }]);
});

test('a read-only supplement does not render or pin a calendar', async () => {
  fixture = setup({ readOnly: true });
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEvent(1, USER_ID)).toBeNull();
  expect(fixture.rendered).toEqual([]);
  expect(fixture.photos).toEqual([]);
  expect(fixture.pins).toEqual([]);
  expect(fixture.store.weekPin(USER_ID, TOPIC_ID)).toBeNull();
});

test('a supplement creation outside the current week does not create a weekly pin', async () => {
  fixture = setup({ start: '2026-11-26T09:00:00Z' });
  await fixture.run();
  await fixture.delivery.whenIdle();
  expect(fixture.ctx.eventService.getEvent(1, USER_ID)?.title).toBe(TITLE);
  expect(fixture.rendered).toEqual([]);
  expect(fixture.photos).toEqual([]);
  expect(fixture.pins).toEqual([]);
  expect(fixture.store.weekPin(USER_ID, TOPIC_ID)).toBeNull();
});
