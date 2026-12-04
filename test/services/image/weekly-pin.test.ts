import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { TelegramError } from 'gramio';
import { migrations } from '../../../src/database/migrations.ts';
import { ImageDeliveryRepository } from '../../../src/database/repositories/image-delivery.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { ImageDeliveryRequest } from '../../../src/services/image/image-delivery.ts';
import { getTheme } from '../../../src/worker/templates/themes.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';

let db: Database;
beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, migrations);
});
afterEach(() => db.close());

function setup(render: () => Promise<Buffer> = async () => png()) {
  const actions: string[] = [];
  let failPin = false;
  const store = new ImageDeliveryRepository(db);
  const { delivery } = makeImageDelivery(render, { store });
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async (_chatId, messageId) => {
      actions.push(`pin:${messageId}`);
      if (failPin) throw new Error('synthetic pin refusal');
      return true;
    },
    unpinMessage: async (_chatId, messageId) => {
      actions.push(`unpin:${messageId}`);
      return true;
    },
  });
  const request = (generation: number, messageId: number): ImageDeliveryRequest => ({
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
    send: async () => {
      actions.push(`send:${messageId}`);
      return messageId;
    },
    notify: async () => {},
  });
  return {
    delivery,
    request,
    actions,
    store,
    fail: () => {
      failPin = true;
    },
  };
}

test('replacement pins the delivered weekly picture before removing only its known previous pin', async () => {
  const { delivery, request, actions } = setup();
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  delivery.enqueue(request(2, 102));
  await delivery.whenIdle();
  expect(actions).toEqual(['send:101', 'pin:101', 'send:102', 'pin:102', 'unpin:101']);
});

test('pin failure preserves the old weekly pin after the new image was delivered', async () => {
  const { delivery, request, actions, fail } = setup();
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  fail();
  delivery.enqueue(request(2, 102));
  await delivery.whenIdle();
  expect(actions).toEqual(['send:101', 'pin:101', 'send:102', 'pin:102', 'unpin:102']);
});

test('ordinary weekly and day pictures stay unpinned', async () => {
  const { delivery, request, actions, store } = setup();
  delivery.enqueue({ ...request(1, 101), weeklyPinGeneration: undefined });
  await delivery.whenIdle();
  delivery.enqueue({ ...request(2, 102), kind: 'day', weeklyPinGeneration: undefined });
  await delivery.whenIdle();
  expect(actions).toEqual(['send:101', 'send:102']);
  expect(store.weekPin(1)).toBeNull();
});

test('repeating an already delivered creation batch never sends or pins it again', async () => {
  const { delivery, request, actions } = setup();
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  expect(delivery.enqueue(request(1, 101)).status).toBe('settled');
  await delivery.whenIdle();
  expect(actions).toEqual(['send:101', 'pin:101']);
});

test('an older render finishing last cannot send or replace the latest weekly pin', async () => {
  const slow = Promise.withResolvers<Buffer>();
  let renders = 0;
  const { delivery, request, actions, store } = setup(() => (++renders === 1 ? slow.promise : Promise.resolve(png())));
  delivery.enqueue(request(1, 101));
  delivery.enqueue(request(2, 102));
  await Bun.sleep(0);
  slow.resolve(png());
  await delivery.whenIdle();
  expect(actions).toEqual(['send:102', 'pin:102']);
  expect(store.weekPin(1)?.message_id).toBe(102);
});

test('an earlier upload completing after the next creation does not pin its stale week', async () => {
  const uploading = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<number>();
  const { delivery, request, actions, store } = setup();
  delivery.enqueue({
    ...request(1, 101),
    send: () => {
      uploading.resolve();
      return sent.promise;
    },
  });
  await uploading.promise;
  delivery.enqueue(request(2, 102));
  await Bun.sleep(0);
  sent.resolve(101);
  await delivery.whenIdle();
  expect(actions).toEqual(['send:102', 'pin:102']);
  expect(store.weekPin(1)?.message_id).toBe(102);
});

test('a failed new upload keeps the last successful weekly pin', async () => {
  const { delivery, request, actions, store } = setup();
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  delivery.enqueue({
    ...request(2, 102),
    send: async () => {
      throw new Error('synthetic upload interrupted');
    },
  });
  await delivery.whenIdle();
  expect(actions).toEqual(['send:101', 'pin:101']);
  expect(store.weekPin(1)?.message_id).toBe(101);
});

test('restart retries only the known delivered pin after a pin failure, without resending the image', async () => {
  const { delivery, request, actions, store, fail } = setup();
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  fail();
  delivery.enqueue(request(2, 102));
  await delivery.whenIdle();
  const render = mock(async () => png());
  const sendImage = mock(async () => 999);
  const pinMessage = mock(async (_chatId: number, id: number) => {
    actions.push(`recovered-pin:${id}`);
    return true as const;
  });
  const unpinMessage = mock(async (_chatId: number, id: number) => {
    actions.push(`recovered-unpin:${id}`);
    return true as const;
  });
  const restored = makeImageDelivery(render, { store }).delivery;
  restored.attachTransport({ sendImage, notify: async () => {}, pinMessage, unpinMessage });
  await restored.reconcile();
  await restored.whenIdle();
  await restored.reconcile();
  await restored.whenIdle();
  expect(render).not.toHaveBeenCalled();
  expect(sendImage).not.toHaveBeenCalled();
  expect(pinMessage.mock.calls).toEqual([[1, 102]]);
  expect(unpinMessage.mock.calls).toEqual([[1, 101]]);
  expect(actions).toEqual([
    'send:101',
    'pin:101',
    'send:102',
    'pin:102',
    'unpin:102',
    'recovered-pin:102',
    'recovered-unpin:101',
  ]);
  expect(store.weekPin(1)?.message_id).toBe(102);
});

test('a newer creation arriving during pinning removes only the stale new pin before pinning the newest', async () => {
  const { delivery, request, actions, store } = setup();
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  const pinStarted = Promise.withResolvers<void>();
  const pinFinished = Promise.withResolvers<true>();
  const pinned = new Set([700, 101]); // 700 is an unrelated user pin.
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async (chatId, id) => {
      expect(chatId).toBe(1);
      actions.push(`pin:${id}`);
      if (id === 102) {
        pinStarted.resolve();
        await pinFinished.promise;
      }
      pinned.add(id);
      return true;
    },
    unpinMessage: async (chatId, id) => {
      expect(chatId).toBe(1);
      actions.push(`unpin:${id}`);
      pinned.delete(id);
      return true;
    },
  });
  delivery.enqueue(request(2, 102));
  await pinStarted.promise;
  delivery.enqueue(request(3, 103));
  pinFinished.resolve(true);
  await delivery.whenIdle();
  expect(pinned).toEqual(new Set([700, 103]));
  expect(store.weekPin(1)?.message_id).toBe(103);
  expect(actions).toContain('unpin:102');
  expect(actions.indexOf('unpin:102')).toBeLessThan(actions.indexOf('pin:103'));
  expect(actions.indexOf('pin:103')).toBeLessThan(actions.indexOf('unpin:101'));
});

test('a queued creation week resumes after restart and replaces the tracked previous pin once', async () => {
  const slow = Promise.withResolvers<Buffer>();
  let renders = 0;
  const { delivery, request, actions, store } = setup(() => (++renders === 2 ? slow.promise : Promise.resolve(png())));
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  delivery.enqueue(request(2, 102));
  await delivery.close(0);
  slow.resolve(png());
  await delivery.whenIdle();
  expect(store.unfinished()).toHaveLength(1);
  const restored = makeImageDelivery(async () => png(), { store }).delivery;
  restored.attachTransport({
    sendImage: async () => {
      actions.push('recovered-send:202');
      return 202;
    },
    notify: async () => {},
    pinMessage: async (chatId, id) => {
      expect(chatId).toBe(1);
      actions.push(`recovered-pin:${id}`);
      return true;
    },
    unpinMessage: async (chatId, id) => {
      expect(chatId).toBe(1);
      actions.push(`recovered-unpin:${id}`);
      return true;
    },
  });
  await restored.reconcile();
  await restored.whenIdle();
  await restored.reconcile();
  await restored.whenIdle();
  expect(actions).toEqual(['send:101', 'pin:101', 'recovered-send:202', 'recovered-pin:202', 'recovered-unpin:101']);
});

test('a delayed older batch cannot cancel a newer render already in flight', async () => {
  const slow = Promise.withResolvers<Buffer>();
  const { delivery, request, actions } = setup(() => slow.promise);
  delivery.enqueue(request(2, 102));
  delivery.enqueue(request(1, 101));
  slow.resolve(png());
  await delivery.whenIdle();
  expect(actions).toEqual(['send:102', 'pin:102']);
});

test('failed cleanup survives multiple replacements and restart without touching unrelated pins', async () => {
  const { delivery, request, store } = setup();
  const pinned = new Set([700]);
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async (chatId, id) => {
      expect(chatId).toBe(1);
      pinned.add(id);
      return true;
    },
    unpinMessage: async (chatId, id) => {
      expect(chatId).toBe(1);
      if (id === 101) throw new Error('synthetic unpin refusal');
      pinned.delete(id);
      return true;
    },
  });
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  delivery.enqueue(request(2, 102));
  await delivery.whenIdle();
  delivery.enqueue(request(3, 103));
  await delivery.whenIdle();
  expect(pinned).toEqual(new Set([700, 101, 103]));
  const render = mock(async () => png());
  const sendImage = mock(async () => 999);
  const pinMessage = mock(async () => true as const);
  const unpinMessage = mock(async (_chatId: number, id: number) => {
    pinned.delete(id);
    return true as const;
  });
  const restored = makeImageDelivery(render, { store }).delivery;
  restored.attachTransport({ sendImage, notify: async () => {}, pinMessage, unpinMessage });
  await restored.reconcile();
  await restored.whenIdle();
  expect(render).not.toHaveBeenCalled();
  expect(sendImage).not.toHaveBeenCalled();
  expect(pinMessage).not.toHaveBeenCalled();
  expect(unpinMessage.mock.calls).toEqual([[1, 101]]);
  expect(pinned).toEqual(new Set([700, 103]));
});

test('weekly pin ownership is independent between forum topics in the same chat', async () => {
  const { delivery, request, actions, store } = setup();
  delivery.enqueue({ ...request(2, 202), topicThreadId: 22 });
  await delivery.whenIdle();
  delivery.enqueue({ ...request(1, 101), topicThreadId: 11 });
  await delivery.whenIdle();
  expect(actions).toEqual(['send:202', 'pin:202', 'send:101', 'pin:101']);
  delivery.enqueue({ ...request(3, 103), topicThreadId: 11 });
  await delivery.whenIdle();
  expect(actions).toEqual(['send:202', 'pin:202', 'send:101', 'pin:101', 'send:103', 'pin:103', 'unpin:101']);
  expect(store.weekPin(1, 11)).toEqual({ generation: 3, pinned_generation: 3, message_id: 103 });
  expect(store.weekPin(1, 22)).toEqual({ generation: 2, pinned_generation: 2, message_id: 202 });
  expect(store.pendingWeekUnpins(1, 11)).toEqual([]);
  expect(store.pendingWeekUnpins(1, 22)).toEqual([]);
});

test('a recovered creation picture retains its original forum topic', async () => {
  const slow = Promise.withResolvers<Buffer>();
  const { delivery, request, store } = setup(() => slow.promise);
  delivery.enqueue({ ...request(1, 101), topicThreadId: 77 });
  await delivery.close(0);
  slow.resolve(png());
  await delivery.whenIdle();
  const restored = makeImageDelivery(async () => png(), { store }).delivery;
  const topics: (number | undefined)[] = [];
  restored.attachTransport({
    sendImage: async (chatId, image, language, topicThreadId) => {
      expect(chatId).toBe(1);
      expect(image.length).toBeGreaterThan(0);
      expect(language).toBe('en');
      topics.push(topicThreadId);
      return 101;
    },
    notify: async () => {},
    pinMessage: async () => true,
    unpinMessage: async () => true,
  });
  await restored.reconcile();
  await restored.whenIdle();
  expect(topics).toEqual([77]);
  expect(store.weekPin(1, 77)).toEqual({ generation: 1, pinned_generation: 1, message_id: 101 });
  expect(store.weekPin(1)).toBeNull();
});

test('restart cleans a stale pin applied immediately before its acknowledgement was lost', async () => {
  const newestRender = Promise.withResolvers<Buffer>();
  let renders = 0;
  const { delivery, request } = setup(() => (++renders === 3 ? newestRender.promise : Promise.resolve(png())));
  const applied = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<true>();
  const pinned = new Set([700]);
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async (_chatId, id) => {
      pinned.add(id);
      if (id === 102) {
        applied.resolve();
        return acknowledge.promise;
      }
      return true;
    },
    unpinMessage: async (_chatId, id) => {
      pinned.delete(id);
      return true;
    },
  });
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  delivery.enqueue(request(2, 102));
  await applied.promise;
  delivery.enqueue(request(3, 103));
  // Snapshot the durable state at the exact crash boundary, before Telegram's response returns.
  const recoveredDb = Database.deserialize(db.serialize());
  const recoveredPins = new Set(pinned);
  acknowledge.resolve(true);
  await delivery.close(0);
  newestRender.resolve(png());
  await delivery.whenIdle();
  try {
    const restored = makeImageDelivery(async () => png(), { store: new ImageDeliveryRepository(recoveredDb) }).delivery;
    restored.attachTransport({
      sendImage: async () => 103,
      notify: async () => {},
      pinMessage: async (_chatId, id) => {
        recoveredPins.add(id);
        return true;
      },
      unpinMessage: async (_chatId, id) => {
        recoveredPins.delete(id);
        return true;
      },
    });
    await restored.reconcile();
    await restored.whenIdle();
    expect(recoveredPins).toEqual(new Set([700, 103]));
  } finally {
    recoveredDb.close();
  }
});

test('definite first-attempt pin refusals do not accumulate cleanup rows or unpin calls', async () => {
  const { delivery, request, store } = setup();
  let unpins = 0;
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async (chatId, messageId) => {
      throw new TelegramError(
        { ok: false, error_code: 400, description: 'Bad Request: not enough rights to manage pinned messages' },
        'pinChatMessage',
        { chat_id: chatId, message_id: messageId },
      );
    },
    unpinMessage: async () => {
      unpins++;
      return true;
    },
  });
  for (const generation of [1, 2, 3]) {
    delivery.enqueue(request(generation, 100 + generation));
    await delivery.whenIdle();
  }
  expect(unpins).toBe(0);
  expect(store.pendingWeekUnpins(1)).toEqual([]);
  expect(store.weekPin(1)?.message_id).toBeNull();
});

test('a message confirmed gone is removed from cleanup while permission failures retain ownership', async () => {
  const { delivery, request, store } = setup();
  let gone = false;
  let attempts = 0;
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async () => true,
    unpinMessage: async (chatId, messageId) => {
      attempts++;
      throw new TelegramError(
        {
          ok: false,
          error_code: 400,
          description: gone
            ? 'Bad Request: message to unpin not found'
            : 'Bad Request: not enough rights to manage pinned messages',
        },
        'unpinChatMessage',
        { chat_id: chatId, message_id: messageId },
      );
    },
  });
  delivery.enqueue(request(1, 101));
  await delivery.whenIdle();
  delivery.enqueue(request(2, 102));
  await delivery.whenIdle();
  expect(store.pendingWeekUnpins(1)).toEqual([101]);
  gone = true;
  await delivery.reconcile();
  expect(store.pendingWeekUnpins(1)).toEqual([]);
  await delivery.reconcile();
  expect(attempts).toBe(2);
  expect(store.weekPin(1)?.message_id).toBe(102);
});
