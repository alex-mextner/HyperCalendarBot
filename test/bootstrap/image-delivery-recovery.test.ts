// recoverImageDeliveries: after a restart the bot hands ImageDelivery its Telegram sender and the previous
// process's unfinished pictures are delivered once, expired with one note, or marked unknown and never
// re-sent. A real ImageDelivery over a real SQLite store; only Telegram and the render queue are fakes.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { type Bot, TelegramError } from 'gramio';
import { recoverImageDeliveries } from '../../src/bootstrap/image-render.ts';
import { t } from '../../src/config/constants.ts';
import { migrations } from '../../src/database/migrations.ts';
import { GroupChatRepository } from '../../src/database/repositories/group-chat.repository.ts';
import {
  ImageDeliveryRepository,
  type NewImageDelivery,
} from '../../src/database/repositories/image-delivery.repository.ts';
import { UserRepository } from '../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../src/database/schema.ts';
import { createTelegramSender } from '../../src/services/ai/telegram-sender.ts';
import type { TelegramSender } from '../../src/services/ai/types.ts';
import { ImageDelivery } from '../../src/services/image/image-delivery.ts';
import { configureTimeoutReporter, TimeoutReporter } from '../../src/services/incident/timeout-reporter.ts';
import { botLogger, imageLogger } from '../../src/utils/logger.ts';
import type { ImageRenderJob } from '../../src/worker/image-render.queue.ts';
import { getTheme } from '../../src/worker/templates/themes.ts';
import { png } from '../fixtures/png.ts';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const job = { type: 'daily-agenda', data: { date: '2026-11-02', theme: {}, locale: 'en' }, userId: 1 };
const stored = (overrides: Partial<NewImageDelivery> = {}): NewImageDelivery => ({
  id: 'img-1',
  chatId: 7,
  language: 'en',
  kind: 'day',
  label: '2026-11-02',
  jobType: 'daily-agenda',
  slot: 'day:user:1:2026-11-02:en',
  payloadHash: 'h',
  jobJson: JSON.stringify(job),
  createdAt: Date.now(),
  expiresAt: Date.now() + 150_000,
  ...overrides,
});

let db: Database;
let store: ImageDeliveryRepository;
let alerts: string[];
let errorSpy: ReturnType<typeof spyOn>;

function sender() {
  const sendMessage = mock(async (_chatId: number, _text: string) => ({ message_id: 1 }));
  const sendPhoto = mock(async (_chatId: number, _photo: File) => ({ message_id: 77 }));
  return { sendMessage, sendPhoto, telegram: { sendMessage, sendPhoto } as unknown as TelegramSender };
}

/** A fresh process: a renderer that has the finished picture ready, over the shared SQLite. */
function process2() {
  const renderDirect = mock(async (_job: ImageRenderJob) => png());
  return { delivery: new ImageDelivery({ renderer: { renderDirect }, store }), renderDirect };
}

const pinHint = 'Если дать мне права админа, я буду закреплять актуальный календарь автоматически 📌';

function storedWeek(overrides: Partial<NewImageDelivery> = {}): NewImageDelivery {
  const weeklyJob: ImageRenderJob = {
    type: 'weekly-overview',
    userId: 1,
    data: { weekLabel: 'Week', days: [], theme: getTheme(), locale: 'en' },
  };
  return stored({
    chatId: -7,
    kind: 'week',
    jobType: 'weekly-overview',
    slot: 'created-week:user:1:2026-11-02:en',
    jobJson: JSON.stringify(weeklyJob),
    weeklyPinGeneration: 1,
    ...overrides,
  });
}

function registeredGroup() {
  new UserRepository(db).create({ telegram_id: 1 });
  const groups = new GroupChatRepository(db);
  groups.upsertGroup({ chat_id: -7, added_by: 1 });
  return groups;
}

function pinRefusal(description = 'Bad Request: not enough rights to manage pinned messages', code = 400) {
  return new TelegramError({ ok: false, error_code: code, description }, 'pinChatMessage', {
    chat_id: -7,
    message_id: 77,
  });
}

function rejectingPinSender(error: unknown) {
  const sendMessage = mock(async (_params: { chat_id: number; text: string; message_thread_id?: number }) => ({
    message_id: 1,
  }));
  let messageId = 76;
  const sendPhoto = mock(async () => ({ message_id: ++messageId }));
  const pinChatMessage = mock(async () => {
    throw error;
  });
  const unpinChatMessage = mock(async () => true as const);
  const bot = { api: { sendMessage, sendPhoto, pinChatMessage, unpinChatMessage } } as unknown as Bot;
  return { sendMessage, sendPhoto, pinChatMessage, unpinChatMessage, telegram: createTelegramSender(bot) };
}

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, migrations);
  store = new ImageDeliveryRepository(db);
  alerts = [];
  configureTimeoutReporter(new TimeoutReporter((text) => alerts.push(text)));
  errorSpy = spyOn(botLogger, 'error').mockImplementation(() => {});
});

afterEach(() => {
  configureTimeoutReporter(null);
  errorSpy.mockRestore();
  db.close();
});

describe('recoverImageDeliveries', () => {
  test('a picture the previous process left rendering is delivered as a photo to its own chat, once', async () => {
    store.insert(stored());
    const { delivery, renderDirect } = process2();
    const tg = sender();

    recoverImageDeliveries(delivery, tg.telegram);
    await delivery.whenIdle();
    await flush();

    expect(renderDirect).toHaveBeenCalledTimes(1);
    expect(tg.sendPhoto).toHaveBeenCalledTimes(1);
    const [chatId, file] = tg.sendPhoto.mock.calls[0]!;
    expect(chatId).toBe(7);
    expect(file.type).toBe('image/png');
    expect(tg.sendMessage).not.toHaveBeenCalled();
    expect(store.get('img-1')).toMatchObject({ state: 'delivered', message_id: 77 });

    // A second start finds nothing left to do.
    const again = process2();
    const tg2 = sender();
    recoverImageDeliveries(again.delivery, tg2.telegram);
    await again.delivery.whenIdle();
    await flush();
    expect(tg2.sendPhoto).not.toHaveBeenCalled();
  });

  test('a recovered creation week uses the real Telegram transport to pin silently', async () => {
    const weeklyJob: ImageRenderJob = {
      type: 'weekly-overview',
      userId: 1,
      data: { weekLabel: 'Week', days: [], theme: getTheme(), locale: 'en' },
    };
    store.insert(
      stored({
        chatId: -7,
        kind: 'week',
        jobType: 'weekly-overview',
        slot: 'created-week:user:1:2026-11-02:en',
        jobJson: JSON.stringify(weeklyJob),
        weeklyPinGeneration: 1,
      }),
    );
    const sendMessage = mock(async () => ({ message_id: 1 }));
    const sendPhoto = mock(async () => ({ message_id: 77 }));
    const pinChatMessage = mock(async (_params: Parameters<Bot['api']['pinChatMessage']>[0]): Promise<true> => true);
    const unpinChatMessage = mock(async () => true as const);
    const bot = { api: { sendMessage, sendPhoto, pinChatMessage, unpinChatMessage } } as unknown as Bot;
    const { delivery, renderDirect } = process2();

    recoverImageDeliveries(delivery, createTelegramSender(bot));
    await delivery.whenIdle();
    await flush();

    expect(renderDirect).toHaveBeenCalledTimes(1);
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(pinChatMessage.mock.calls).toEqual([[{ chat_id: -7, message_id: 77, disable_notification: true }]]);
    expect(unpinChatMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(store.weekPin(-7)).toMatchObject({ generation: 1, pinned_generation: 1, message_id: 77 });
  });

  test.each([
    undefined,
    21,
  ])('a pin-rights refusal sends the existing hint once to the same group/topic %s', async (topicThreadId) => {
    const groups = registeredGroup();
    store.insert(storedWeek({ topicThreadId }));
    const tg = rejectingPinSender(pinRefusal());
    const { delivery } = process2();

    recoverImageDeliveries(delivery, tg.telegram, groups);
    await delivery.whenIdle();
    await flush();

    expect(tg.pinChatMessage).toHaveBeenCalledTimes(1);
    expect(tg.sendMessage.mock.calls).toEqual([
      [{ chat_id: -7, ...(topicThreadId ? { message_thread_id: topicThreadId } : {}), text: pinHint }],
    ]);
    expect(groups.findByChatId(-7)?.pin_hint_shown).toBe(1);

    const restarted = process2();
    recoverImageDeliveries(restarted.delivery, tg.telegram, groups);
    await restarted.delivery.whenIdle();
    await flush();

    expect(tg.pinChatMessage).toHaveBeenCalledTimes(2);
    expect(tg.sendPhoto).toHaveBeenCalledTimes(1);
    expect(tg.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('concurrent topic refusals atomically claim one group hint without blocking pin recovery', async () => {
    const groups = registeredGroup();
    store.insert(storedWeek({ id: 'week-11', topicThreadId: 11 }));
    store.insert(storedWeek({ id: 'week-22', topicThreadId: 22 }));
    const tg = rejectingPinSender(pinRefusal('Bad Request: CHAT_ADMIN_REQUIRED'));
    let release!: () => void;
    const pendingHint = new Promise<void>((resolve) => {
      release = resolve;
    });
    tg.sendMessage.mockImplementation(async () => {
      await pendingHint;
      return { message_id: 1 };
    });
    const { delivery } = process2();

    try {
      recoverImageDeliveries(delivery, tg.telegram, groups);
      await delivery.whenIdle();
      await flush();
      expect(tg.pinChatMessage).toHaveBeenCalledTimes(2);
      expect(tg.sendMessage).toHaveBeenCalledTimes(1);
      const hint = tg.sendMessage.mock.calls[0]![0];
      expect(hint.chat_id).toBe(-7);
      expect(hint.message_thread_id === 11 || hint.message_thread_id === 22).toBe(true);
      expect(hint.text).toBe(pinHint);
      expect(groups.findByChatId(-7)?.pin_hint_shown).toBe(1);
    } finally {
      release();
      await flush();
    }
  });

  test('a rejected pin-rights hint is contained and preserves the known weekly pin', async () => {
    const groups = registeredGroup();
    store.insert(storedWeek({ id: 'previous' }));
    store.finish('previous', 'delivered', Date.now(), 66);
    store.finishWeekPin(-7, 1, 66);
    store.insert(storedWeek({ weeklyPinGeneration: 2 }));
    const tg = rejectingPinSender(pinRefusal());
    const hintError = new Error('Synthetic hint send failure');
    tg.sendMessage.mockImplementation(async () => {
      throw hintError;
    });
    const warn = spyOn(imageLogger, 'warn').mockImplementation(() => {});
    const { delivery } = process2();
    try {
      recoverImageDeliveries(delivery, tg.telegram, groups);
      await delivery.whenIdle();
      await flush();
      expect(tg.sendMessage).toHaveBeenCalledTimes(1);
      expect(groups.findByChatId(-7)?.pin_hint_shown).toBe(1);
      expect(store.weekPin(-7)).toMatchObject({ generation: 2, pinned_generation: 1, message_id: 66 });
      expect(tg.unpinChatMessage).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        { err: hintError, chatId: -7 },
        'Weekly calendar pin failure notice could not be sent',
      );
    } finally {
      warn.mockRestore();
    }
  });

  test.each([
    { label: 'private chat', chatId: 7, error: pinRefusal() },
    { label: 'unregistered group', chatId: -8, error: pinRefusal() },
    { label: 'ambiguous timeout', chatId: -7, error: new Error('Telegram request timed out') },
    { label: 'untyped rights error', chatId: -7, error: new Error('CHAT_ADMIN_REQUIRED') },
    { label: 'removed bot', chatId: -7, error: pinRefusal('Forbidden: bot was kicked from the group chat', 403) },
    {
      label: 'unrelated rights refusal',
      chatId: -7,
      error: pinRefusal('Bad Request: not enough rights to send photos to the chat'),
    },
    { label: 'server error', chatId: -7, error: pinRefusal('not enough rights to manage pinned messages', 500) },
  ])('does not send or consume a pin hint for $label', async ({ chatId, error }) => {
    const groups = registeredGroup();
    store.insert(storedWeek({ chatId }));
    const tg = rejectingPinSender(error);
    const { delivery } = process2();

    recoverImageDeliveries(delivery, tg.telegram, groups);
    await delivery.whenIdle();
    await flush();

    expect(tg.pinChatMessage).toHaveBeenCalledTimes(1);
    expect(tg.sendMessage).not.toHaveBeenCalled();
    expect(groups.findByChatId(-7)?.pin_hint_shown).toBe(0);
  });

  test('a delivery past its bound earns one "the bot was restarting" note in its own chat, no timeout alert and no picture', async () => {
    store.insert(stored({ createdAt: Date.now() - 210_000, expiresAt: Date.now() - 60_000 })); // a deploy restart
    const { delivery, renderDirect } = process2();
    const tg = sender();

    recoverImageDeliveries(delivery, tg.telegram);
    await delivery.whenIdle();
    await flush();

    expect(renderDirect).not.toHaveBeenCalled();
    expect(tg.sendPhoto).not.toHaveBeenCalled();
    expect(tg.sendMessage.mock.calls).toEqual([[7, t('en').aiTools.meta.imageNoteInterrupted('2026-11-02')]]);
    expect(store.get('img-1')).toMatchObject({ state: 'expired', note_sent: 1 });
    expect(alerts).toEqual([]);
  });

  test('an upload that may have landed is marked unknown and never sent again, with no note', async () => {
    store.insert(stored());
    store.advance('img-1', 'sending', Date.now());
    const { delivery, renderDirect } = process2();
    const tg = sender();

    recoverImageDeliveries(delivery, tg.telegram);
    await delivery.whenIdle();
    await flush();

    expect(renderDirect).not.toHaveBeenCalled();
    expect(tg.sendPhoto).not.toHaveBeenCalled();
    expect(tg.sendMessage).not.toHaveBeenCalled();
    expect(store.get('img-1')?.state).toBe('unknown');
  });

  test('a reconciliation that fails is logged and never thrown out of start-up', async () => {
    const { delivery } = process2();
    store.unfinished = () => {
      throw new Error('database is locked');
    };

    expect(() => recoverImageDeliveries(delivery, sender().telegram)).not.toThrow();
    await flush();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[1]).toBe('Image delivery reconciliation failed');
  });
});
