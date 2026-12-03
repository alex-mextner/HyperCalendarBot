import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { CalendarProposalRepository } from '../../../src/database/repositories/calendar-proposal.repository.ts';
import { ImageDeliveryRepository } from '../../../src/database/repositories/image-delivery.repository.ts';
import { SecretaryRepository } from '../../../src/database/repositories/secretary.repository.ts';
import type { CalendarEvent } from '../../../src/database/types.ts';
import { flushCreationPreviews, recordCreationPreview } from '../../../src/services/image/creation-preview.ts';
import type { ImageDelivery } from '../../../src/services/image/image-delivery.ts';
import { imageLogger } from '../../../src/utils/logger.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture } from '../ai/tool-handlers/events-fixtures.ts';

let fixture: EventToolFixture;
let delivery: ImageDelivery | undefined;
const gates = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>();

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  fixture = createEventToolFixture();
  fixture.ctx.userRepo!.create({ telegram_id: 2, timezone: 'UTC' });
  const secretaryRepo = new SecretaryRepository(fixture.db);
  const relationship = secretaryRepo.upsert({
    owner_id: 2,
    secretary_id: fixture.ctx.user.telegram_id,
    permission: 'write',
  });
  expect(secretaryRepo.updateStatus(relationship.id, 'active')).toBe(true);
  fixture.ctx.secretary = {
    secretaryRepo,
    secretaryForLine: undefined,
    calendarProposalRepo: new CalendarProposalRepository(fixture.db),
  };
  delivery = undefined;
  gates.clear();
});

afterEach(async () => {
  for (const gate of gates.values()) gate.resolve();
  await delivery?.whenIdle();
  fixture.db.close();
  setSystemTime();
});

function event(owner: number, title: string): CalendarEvent {
  return fixture.ctx.eventService.createEvent({
    user_id: owner,
    title,
    start_at: '2026-11-19T13:00:00Z',
    timezone: 'UTC',
  });
}

function harness(durable: boolean) {
  const { ctx, db } = fixture;
  const own = ctx.user.telegram_id;
  gates.set(own, Promise.withResolvers<void>());
  gates.set(2, Promise.withResolvers<void>());
  const views = new Map<number, { owner: number; titles: string[]; highlighted: string[] }>();
  const sent: { messageId: number; owner: number; titles: string[]; highlighted: string[] }[] = [];
  const pins: { chatId: number; messageId: number }[] = [];
  const pinned = Promise.withResolvers<void>();
  const store = durable ? new ImageDeliveryRepository(db) : undefined;
  let marker = 0;
  delivery = makeImageDelivery(
    async (job) => {
      if (job.type !== 'weekly-overview') throw new Error('Expected weekly creation preview');
      const events = job.data.days.flatMap((day) => day.events);
      const id = ++marker;
      views.set(id, {
        owner: job.userId,
        titles: events.map((item) => item.title),
        highlighted: events.filter((item) => item.isHighlighted).map((item) => item.title),
      });
      await gates.get(job.userId)!.promise;
      return png(1080, 800 + id);
    },
    { store },
  ).delivery;
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage: async (chatId, messageId) => {
      pins.push({ chatId, messageId });
      pinned.resolve();
      return true;
    },
    unpinMessage: async () => true,
  });
  ctx.imageDelivery = delivery;
  ctx.sender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
    sendPhoto: async (_chatId, file) => {
      const bytes = Buffer.from(await file.arrayBuffer());
      const id = bytes.readUInt32BE(20) - 800;
      const view = views.get(id);
      if (!view) throw new Error('Unknown rendered view');
      const messageId = 100 + id;
      sent.push({ messageId, ...view });
      return { message_id: messageId };
    },
  };
  const batch = (events: CalendarEvent[]) => {
    const context = { ...ctx, creationPreview: undefined };
    for (const item of events) recordCreationPreview(context, item);
    return context;
  };
  return { own, batch, sent, pins, pinned, store, delivery };
}

test('an empty creation batch does not report unavailable preview infrastructure', async () => {
  const warn = spyOn(imageLogger, 'warn').mockImplementation(() => {});
  try {
    fixture.ctx.creationPreview = { now: new Date(), events: [], flushed: false };
    await flushCreationPreviews(fixture.ctx);
    expect(warn).not.toHaveBeenCalled();
    expect(fixture.ctx.creationPreview.flushed).toBe(true);
  } finally {
    warn.mockRestore();
  }
});

test.each([
  { durable: false, olderArrivesLast: false },
  { durable: false, olderArrivesLast: true },
  { durable: true, olderArrivesLast: false },
  { durable: true, olderArrivesLast: true },
])('separate creation batches keep both authorized calendar deliveries: %j', async ({ durable, olderArrivesLast }) => {
  const h = harness(durable);
  const ownEvent = event(h.own, 'Own event');
  const managedEvent = event(2, 'Managed event');
  const older = h.batch([ownEvent]);
  const newer = h.batch([managedEvent]);
  if (!olderArrivesLast) await flushCreationPreviews(older);
  await flushCreationPreviews(newer);
  if (olderArrivesLast) await flushCreationPreviews(older);
  gates.get(2)!.resolve();
  await h.pinned.promise;
  gates.get(h.own)!.resolve();
  await h.delivery.whenIdle();

  expect(h.sent).toHaveLength(2);
  expect(h.sent.map((view) => view.owner).sort((a, b) => a - b)).toEqual([2, h.own]);
  expect(h.sent.find((view) => view.owner === h.own)).toMatchObject({
    titles: ['Own event'],
    highlighted: ['Own event'],
  });
  expect(h.sent.find((view) => view.owner === 2)).toMatchObject({
    titles: ['Managed event'],
    highlighted: ['Managed event'],
  });
  expect(h.pins).toEqual([
    { chatId: fixture.ctx.chatId, messageId: h.sent.find((view) => view.owner === 2)!.messageId },
  ]);
});

test.each([
  false,
  true,
])('an older non-pinnable target cannot cancel a newer owner preview (durable=%s)', async (durable) => {
  const h = harness(durable);
  const olderOwn = event(h.own, 'Earlier own event');
  const olderManaged = event(2, 'Earlier managed event');
  const newestOwn = event(h.own, 'Newest own event');
  const older = h.batch([olderOwn, olderManaged]);
  const newer = h.batch([newestOwn]);
  await flushCreationPreviews(newer);
  await flushCreationPreviews(older);
  gates.get(h.own)!.resolve();
  gates.get(2)!.resolve();
  await h.delivery.whenIdle();

  expect(h.sent).toHaveLength(2);
  const ownView = h.sent.find((view) => view.owner === h.own)!;
  expect(ownView).toMatchObject({
    titles: ['Earlier own event', 'Newest own event'],
    highlighted: ['Newest own event'],
  });
  expect(h.sent.find((view) => view.owner === 2)).toMatchObject({ highlighted: ['Earlier managed event'] });
  expect(h.pins).toEqual([{ chatId: fixture.ctx.chatId, messageId: ownView.messageId }]);
});
