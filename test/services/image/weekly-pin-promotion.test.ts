import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { TelegramError } from 'gramio';
import { migrations } from '../../../src/database/migrations.ts';
import { ImageDeliveryRepository } from '../../../src/database/repositories/image-delivery.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { ImageDeliveryRequest, ImageTransport } from '../../../src/services/image/image-delivery.ts';
import { getTheme } from '../../../src/worker/templates/themes.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';

let db: Database;
beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, migrations);
});
afterEach(() => db.close());

function request(generation: number, send: () => Promise<number>): ImageDeliveryRequest {
  return {
    chatId: 1,
    language: 'en',
    kind: 'week',
    label: 'week',
    slot: 'created-week:1',
    requestId: `created:${generation}`,
    weeklyPinGeneration: generation,
    buildJob: () => ({
      type: 'weekly-overview',
      userId: 1,
      data: { weekLabel: `week:${generation}`, days: [], theme: getTheme(), locale: 'en' },
    }),
    send,
    notify: async () => {},
  };
}

function transport(pinned: Set<number>) {
  return {
    sendImage: mock(async () => 999),
    notify: mock(async () => {}),
    pinMessage: mock(async (_chatId: number, id: number): Promise<true> => {
      pinned.add(id);
      return true;
    }),
    unpinMessage: mock(async (_chatId: number, id: number): Promise<true> => {
      pinned.delete(id);
      return true;
    }),
  } satisfies ImageTransport;
}

test.each([
  undefined,
  'CHAT_NOT_MODIFIED',
  'Bad Request: CHAT_NOT_MODIFIED',
])('a confirmed pin survives failed promotion and restart response %s without another image upload', async (replayResponse) => {
  const store = new ImageDeliveryRepository(db);
  const initial = makeImageDelivery(async () => png(), { store });
  const pinned = new Set([700]);
  const api = transport(pinned);
  initial.delivery.attachTransport(api);
  const send = mock(async () => 101);
  initial.delivery.enqueue(request(1, send));
  await initial.delivery.whenIdle();
  const commit = spyOn(store, 'finishWeekPin').mockImplementation(() => {
    throw new Error('Synthetic SQLITE_BUSY during pin promotion');
  });
  const secondSend = mock(async () => 102);
  initial.delivery.enqueue(request(2, secondSend));
  await initial.delivery.whenIdle();
  await initial.delivery.reconcile();
  await initial.delivery.whenIdle();

  expect(pinned).toEqual(new Set([700, 101, 102]));
  expect(store.weekPin(1)?.message_id).toBe(101);
  expect(store.pendingWeekUnpins(1)).toEqual([102]);
  expect(api.unpinMessage).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  expect(secondSend).toHaveBeenCalledTimes(1);
  expect(initial.renderer.renderDirect).toHaveBeenCalledTimes(2);
  commit.mockRestore();

  const restartedDb = Database.deserialize(db.serialize());
  try {
    const restartedStore = new ImageDeliveryRepository(restartedDb);
    const restarted = makeImageDelivery(async () => png(), { store: restartedStore });
    const recoveryApi = transport(pinned);
    if (replayResponse)
      recoveryApi.pinMessage.mockImplementation(async () => {
        throw pinError(400, replayResponse);
      });
    restarted.delivery.attachTransport(recoveryApi);
    await restarted.delivery.reconcile();
    await restarted.delivery.whenIdle();
    expect(pinned).toEqual(new Set([700, 102]));
    expect(restartedStore.weekPin(1)?.message_id).toBe(102);
    expect(restartedStore.pendingWeekUnpins(1)).toEqual([]);
    expect(restarted.renderer.renderDirect).not.toHaveBeenCalled();
    expect(recoveryApi.sendImage).not.toHaveBeenCalled();
    expect(recoveryApi.pinMessage.mock.calls).toEqual([[1, 102]]);
    expect(recoveryApi.unpinMessage.mock.calls).toEqual([[1, 101]]);
  } finally {
    restartedDb.close();
  }
});

function pinError(code: number, description: string) {
  return new TelegramError({ ok: false, error_code: code, description }, 'pinChatMessage', {
    chat_id: 1,
    message_id: 102,
  });
}

test.each([
  new Error('CHAT_NOT_MODIFIED'),
  pinError(400, 'MESSAGE_NOT_MODIFIED'),
  pinError(500, 'CHAT_NOT_MODIFIED'),
  pinError(403, 'CHAT_NOT_MODIFIED'),
  pinError(400, 'Bad Request: CHAT_NOT_MODIFIED with unrelated detail'),
  pinError(400, 'message is already pinned'),
])('only the documented typed pin no-change status is an acknowledgement: %s', async (error) => {
  const store = new ImageDeliveryRepository(db);
  const { delivery } = makeImageDelivery(async () => png(), { store });
  const api = transport(new Set([700]));
  api.pinMessage.mockImplementation(async () => {
    throw error;
  });
  delivery.attachTransport(api);
  delivery.enqueue(request(1, async () => 102));
  await delivery.whenIdle();
  expect(api.pinMessage).toHaveBeenCalledTimes(1);
  expect(store.weekPin(1)).toMatchObject({ generation: 1, pinned_generation: 0, message_id: null });
});

test('failure of the newest generation preserves the known pin while an older upload completes late', async () => {
  // Pin eligibility belongs to the newest accepted generation. Its failure preserves the
  // confirmed pin; a late older upload must not promote a superseded request.
  const store = new ImageDeliveryRepository(db);
  const { delivery } = makeImageDelivery(
    async (job) => {
      if (job.type === 'weekly-overview' && job.data.weekLabel === 'week:3')
        throw new Error('Synthetic new render failure');
      return png();
    },
    { store },
  );
  const pinned = new Set([700]);
  const api = transport(pinned);
  delivery.attachTransport(api);
  delivery.enqueue(request(1, async () => 101));
  await delivery.whenIdle();
  const uploading = Promise.withResolvers<void>();
  const uploaded = Promise.withResolvers<number>();
  delivery.enqueue(
    request(2, () => {
      uploading.resolve();
      return uploaded.promise;
    }),
  );
  await uploading.promise;
  const newestSend = mock(async () => 103);
  delivery.enqueue(request(3, newestSend));
  uploaded.resolve(102);
  await delivery.whenIdle();

  expect(pinned).toEqual(new Set([700, 101]));
  expect(store.weekPin(1)).toMatchObject({ generation: 3, pinned_generation: 1, message_id: 101 });
  expect(api.pinMessage.mock.calls).toEqual([[1, 101]]);
  expect(api.unpinMessage).not.toHaveBeenCalled();
  expect(newestSend).not.toHaveBeenCalled();
});

test('an acknowledged pin survives failed promotion and a newer refusal until another pin succeeds', async () => {
  const store = new ImageDeliveryRepository(db);
  const { delivery, renderer } = makeImageDelivery(async () => png(), { store });
  const pinned = new Set([700]);
  const api = transport(pinned);
  const actions: string[] = [];
  api.pinMessage.mockImplementation(async (chatId, messageId): Promise<true> => {
    actions.push(`pin:${messageId}`);
    if (messageId === 103)
      throw new TelegramError(
        { ok: false, error_code: 400, description: 'Bad Request: not enough rights to manage pinned messages' },
        'pinChatMessage',
        { chat_id: chatId, message_id: messageId },
      );
    pinned.add(messageId);
    return true;
  });
  api.unpinMessage.mockImplementation(async (_chatId, messageId): Promise<true> => {
    actions.push(`unpin:${messageId}`);
    pinned.delete(messageId);
    return true;
  });
  delivery.attachTransport(api);
  const sendA = mock(async () => 101);
  const sendB = mock(async () => 102);
  const sendC = mock(async () => 103);
  const sendD = mock(async () => 104);

  expect(delivery.enqueue(request(1, sendA)).status).toBe('queued');
  await delivery.whenIdle();
  const commit = spyOn(store, 'finishWeekPin').mockImplementation(() => {
    throw new Error('Synthetic SQLITE_BUSY during pin promotion');
  });
  try {
    expect(delivery.enqueue(request(2, sendB)).status).toBe('queued');
    await delivery.whenIdle();
    expect(commit).toHaveBeenCalledTimes(1);
  } finally {
    commit.mockRestore();
  }
  expect(pinned).toEqual(new Set([700, 101, 102]));
  expect(store.weekPin(1)).toEqual({ generation: 2, pinned_generation: 1, message_id: 101 });
  expect(store.pendingWeekUnpins(1)).toEqual([102]);

  expect(delivery.enqueue(request(3, sendC)).status).toBe('queued');
  await delivery.whenIdle();
  expect(pinned).toEqual(new Set([700, 101, 102]));
  expect(store.weekPin(1)).toEqual({ generation: 3, pinned_generation: 1, message_id: 101 });
  expect(store.pendingWeekUnpins(1)).toEqual([102]);
  expect(api.unpinMessage).not.toHaveBeenCalled();

  // A second cleanup must retain the acknowledgement too, without uploading another image.
  await delivery.reconcile();
  await delivery.whenIdle();
  expect(pinned).toEqual(new Set([700, 101, 102]));
  expect(store.pendingWeekUnpins(1)).toEqual([102]);
  expect(api.unpinMessage).not.toHaveBeenCalled();
  expect(api.pinMessage.mock.calls).toEqual([
    [1, 101],
    [1, 102],
    [1, 103],
    [1, 103],
  ]);
  expect(renderer.renderDirect).toHaveBeenCalledTimes(3);
  expect(api.sendImage).not.toHaveBeenCalled();

  expect(delivery.enqueue(request(4, sendD)).status).toBe('queued');
  await delivery.whenIdle();
  expect(pinned).toEqual(new Set([700, 104]));
  expect(store.weekPin(1)).toEqual({ generation: 4, pinned_generation: 4, message_id: 104 });
  expect(store.pendingWeekUnpins(1)).toEqual([]);
  expect(api.unpinMessage.mock.calls.map(([, id]) => id).sort((a, b) => a - b)).toEqual([101, 102]);
  expect(actions.indexOf('pin:104')).toBeLessThan(actions.indexOf('unpin:101'));
  expect(actions.indexOf('pin:104')).toBeLessThan(actions.indexOf('unpin:102'));
  expect(renderer.renderDirect).toHaveBeenCalledTimes(4);
  for (const send of [sendA, sendB, sendC, sendD]) expect(send).toHaveBeenCalledTimes(1);
  expect(api.sendImage).not.toHaveBeenCalled();
});
