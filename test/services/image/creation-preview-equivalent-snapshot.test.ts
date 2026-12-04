import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { ImageDeliveryRepository } from '../../../src/database/repositories/image-delivery.repository.ts';
import { flushCreationPreviews, recordCreationPreview } from '../../../src/services/image/creation-preview.ts';
import type { ImageDelivery } from '../../../src/services/image/image-delivery.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture } from '../ai/tool-handlers/events-fixtures.ts';

let fixture: EventToolFixture;
let delivery: ImageDelivery | undefined;
let renderGate: ReturnType<typeof Promise.withResolvers<void>>;

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  fixture = createEventToolFixture();
  delivery = undefined;
  renderGate = Promise.withResolvers<void>();
});

afterEach(async () => {
  renderGate.resolve();
  await delivery?.whenIdle();
  fixture.db.close();
  setSystemTime();
});

test('an equivalent timestamp update refreshes the upload snapshot without rendering the same week again', async () => {
  const { ctx, db } = fixture;
  const store = new ImageDeliveryRepository(db);
  const renderedPng = png(1080, 800);
  const sent: Buffer[] = [];
  const notes: string[] = [];
  const pins: number[] = [];
  const h = makeImageDelivery(
    async () => {
      await renderGate.promise;
      return renderedPng;
    },
    { store },
  );
  delivery = h.delivery;
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async (_chatId, messageId) => {
      pins.push(messageId);
      return true;
    },
    unpinMessage: async () => true,
  });
  ctx.imageDelivery = delivery;
  ctx.sender = {
    sendMessage: async (_chatId, text) => {
      notes.push(text);
      return { message_id: 1 };
    },
    editMessageText: async () => {},
    sendPhoto: async (_chatId, file) => {
      sent.push(Buffer.from(await file.arrayBuffer()));
      return { message_id: 102 };
    },
  };

  const event = ctx.eventService.createEvent({
    user_id: ctx.user.telegram_id,
    title: 'Equivalent instant',
    start_at: '2026-11-19T13:00:00Z',
    end_at: '2026-11-19T14:00:00Z',
    timezone: 'UTC',
  });
  recordCreationPreview(ctx, event);
  await flushCreationPreviews(ctx);
  expect(h.renderer.renderDirect).toHaveBeenCalledTimes(1);
  const rows = store.unfinished();
  expect(rows).toHaveLength(1);
  const pending = rows[0]!;
  expect(pending.state).toBe('queued');
  expect(pending.job_json).not.toBeNull();

  const updated = ctx.eventService.updateEvent(event.id, ctx.user.telegram_id, {
    start_at: '2026-11-19T13:00:00.000Z',
    end_at: '2026-11-19T14:00:00.000Z',
  });
  expect(updated).not.toBeNull();
  expect(updated?.start_at).not.toBe(event.start_at);
  expect(Date.parse(updated!.start_at)).toBe(Date.parse(event.start_at));
  expect(Date.parse(updated!.end_at!)).toBe(Date.parse(event.end_at!));
  expect(ctx.eventService.getEventsForWeek(ctx.user.telegram_id, new Date(), 'UTC')[0]?.occurrence_start).toBe(
    updated!.start_at,
  );
  // This public signal is what the production calendar-domain subscription forwards after the write.
  delivery.eventsChanged(ctx.user.telegram_id);
  renderGate.resolve();
  await delivery.whenIdle();

  expect(sent).toHaveLength(1);
  expect(sent[0]).toEqual(renderedPng);
  expect(notes).toEqual([]);
  expect(pins).toEqual([102]);
  expect(h.renderer.renderDirect).toHaveBeenCalledTimes(1);
  expect(store.get(pending.id)).toMatchObject({
    state: 'delivered',
    message_id: 102,
    rebuilds: 0,
    topic_aware_delivery: 1,
  });
});
