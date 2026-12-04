import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { migrations } from '../../../src/database/migrations.ts';
import {
  type ImageDeliveryEndState,
  ImageDeliveryRepository,
} from '../../../src/database/repositories/image-delivery.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { ImageTransport } from '../../../src/services/image/image-delivery.ts';
import { getTheme } from '../../../src/worker/templates/themes.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';

const chatId = -10042;
const topicThreadId = 17;
let db: Database;
let now: number;

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, migrations);
  now = Date.now();
});
afterEach(() => db.close());

function insertSelected(store: ImageDeliveryRepository, id: string, generation: number): void {
  expect(
    store.insert({
      id,
      chatId,
      topicThreadId,
      language: 'en',
      kind: 'week',
      label: 'week',
      jobType: 'weekly-overview',
      slot: 'created-week:1',
      payloadHash: `synthetic:${id}`,
      jobJson: JSON.stringify({
        type: 'weekly-overview',
        userId: 1,
        data: { weekLabel: `week:${generation}`, days: [], theme: getTheme(), locale: 'en' },
      }),
      createdAt: now,
      expiresAt: now + 60_000,
      creationGeneration: generation,
      weeklyPinGeneration: generation,
    }),
  ).toBe(true);
}

function seedPendingReplacement(): ImageDeliveryRepository {
  const store = new ImageDeliveryRepository(db);
  insertSelected(store, 'previous', 1);
  expect(store.finish('previous', 'delivered', now, 101)).toBe(true);
  expect(store.finishWeekPin(chatId, 1, 101, topicThreadId)).toBe(true);
  insertSelected(store, 'replacement', 2);
  return store;
}

async function recoverSnapshot() {
  const restartedDb = Database.deserialize(db.serialize());
  try {
    const store = new ImageDeliveryRepository(restartedDb);
    const restarted = makeImageDelivery(undefined, { store });
    const pinned = new Set([700, 101]);
    const actions: { kind: 'pin' | 'unpin'; chatId: number; messageId: number }[] = [];
    let uploads = 0;
    const api: ImageTransport = {
      sendImage: async () => {
        uploads++;
        return 999;
      },
      notify: async () => {},
      pinMessage: async (targetChat, messageId): Promise<true> => {
        actions.push({ kind: 'pin', chatId: targetChat, messageId });
        pinned.add(messageId);
        return true;
      },
      unpinMessage: async (targetChat, messageId): Promise<true> => {
        actions.push({ kind: 'unpin', chatId: targetChat, messageId });
        pinned.delete(messageId);
        return true;
      },
    };
    restarted.delivery.attachTransport(api);
    await restarted.delivery.reconcile();
    await restarted.delivery.whenIdle();
    expect(uploads).toBe(0);
    expect(restarted.renderer.renderDirect).not.toHaveBeenCalled();
    return {
      pinned,
      actions,
      pin: store.weekPin(chatId, topicThreadId),
      replacement: store.get('replacement'),
      pendingPins: store.pendingWeekPins(),
      pendingUnpins: store.pendingWeekUnpins(chatId, topicThreadId),
    };
  } finally {
    restartedDb.close();
  }
}

test('rollback recovery preserves the topic pin when an old writer finishes its pending replacement', async () => {
  seedPendingReplacement();
  // Exact finish SQL from ea49f978: the old sender omits the topic, and the old
  // writer preserves the new columns while recording that General-topic message.
  db.run(
    "UPDATE image_deliveries SET state = ?, message_id = ?, job_json = NULL, updated_at = ?\n     WHERE id = ? AND state IN ('queued','rendered','sending')",
    ['delivered', 102, now, 'replacement'],
  );

  const recovered = await recoverSnapshot();
  expect(recovered.pinned).toEqual(new Set([700, 101]));
  expect(recovered.actions).toEqual([]);
  expect(recovered.pin).toMatchObject({ generation: 2, pinned_generation: 1, message_id: 101 });
  expect(recovered.replacement).toMatchObject({
    state: 'delivered',
    message_id: 102,
    topic_thread_id: topicThreadId,
  });
  expect(recovered.pendingPins).toEqual([]);
  expect(recovered.pendingUnpins).toEqual([]);
});

test('a new writer confirmed delivery still promotes after a database restart without another upload', async () => {
  const store = seedPendingReplacement();
  expect(store.finish('replacement', 'delivered', now, 102)).toBe(true);

  const recovered = await recoverSnapshot();
  expect(recovered.pinned).toEqual(new Set([700, 102]));
  expect(recovered.actions).toEqual([
    { kind: 'pin', chatId, messageId: 102 },
    { kind: 'unpin', chatId, messageId: 101 },
  ]);
  expect(recovered.pin).toMatchObject({ generation: 2, pinned_generation: 2, message_id: 102 });
  expect(recovered.pendingPins).toEqual([]);
  expect(recovered.pendingUnpins).toEqual([]);
});

const ineligibleOutcomes: { label: string; state: ImageDeliveryEndState; messageId?: number }[] = [
  { label: 'failed', state: 'failed', messageId: 102 },
  { label: 'unknown', state: 'unknown', messageId: 102 },
  { label: 'delivered without a message id', state: 'delivered' },
];

test.each(ineligibleOutcomes)('$label cannot replace the known topic pin after restart', async ({
  state,
  messageId,
}) => {
  const store = seedPendingReplacement();
  expect(store.finish('replacement', state, now, messageId)).toBe(true);

  const recovered = await recoverSnapshot();
  expect(recovered.pinned).toEqual(new Set([700, 101]));
  expect(recovered.actions).toEqual([]);
  expect(recovered.pin).toMatchObject({ generation: 2, pinned_generation: 1, message_id: 101 });
  expect(recovered.replacement?.state).toBe(state);
  expect(recovered.pendingPins).toEqual([]);
  expect(recovered.pendingUnpins).toEqual([]);
});
