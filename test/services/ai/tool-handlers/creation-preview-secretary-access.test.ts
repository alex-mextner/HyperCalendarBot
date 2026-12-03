import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { CalendarProposalRepository } from '../../../../src/database/repositories/calendar-proposal.repository.ts';
import { SecretaryRepository } from '../../../../src/database/repositories/secretary.repository.ts';
import { handleCreateEvent } from '../../../../src/services/ai/tool-handlers/events/create.ts';
import { flushCreationPreviews } from '../../../../src/services/image/creation-preview.ts';
import type { ImageRenderJob } from '../../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../../fixtures/image-delivery.ts';
import { png } from '../../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture } from './events-fixtures.ts';

const OWNER_ID = 456;
let fixture: EventToolFixture;
let secretaryRepo: SecretaryRepository;
let relationshipId: number;
let delivery: ReturnType<typeof makeImageDelivery>['delivery'];
let rendered: ImageRenderJob[];
let held = Promise.withResolvers<Buffer>();
let renderStarted = Promise.withResolvers<void>();
let holdRender = false;
const sendPhoto = mock(async () => ({ message_id: 2 }));
const sendDocument = mock(async () => ({ message_id: 3 }));
const pinMessage = mock(async () => true as const);

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  fixture = createEventToolFixture();
  fixture.ctx.userRepo!.create({ telegram_id: OWNER_ID, timezone: 'UTC' });
  secretaryRepo = new SecretaryRepository(fixture.db);
  const relationship = secretaryRepo.upsert({
    owner_id: OWNER_ID,
    secretary_id: fixture.ctx.user.telegram_id,
    permission: 'write',
  });
  relationshipId = relationship.id;
  expect(secretaryRepo.updateStatus(relationshipId, 'active')).toBe(true);
  fixture.ctx.secretary = {
    secretaryRepo,
    secretaryForLine: undefined,
    calendarProposalRepo: new CalendarProposalRepository(fixture.db),
  };
  sendPhoto.mockClear();
  sendDocument.mockClear();
  pinMessage.mockClear();
  fixture.ctx.sender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
    sendPhoto,
    sendDocument,
  };
  rendered = [];
  held = Promise.withResolvers<Buffer>();
  renderStarted = Promise.withResolvers<void>();
  holdRender = false;
  delivery = makeImageDelivery(async (job) => {
    rendered.push(job);
    renderStarted.resolve();
    return holdRender ? held.promise : png();
  }).delivery;
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage,
    unpinMessage: async () => true,
  });
  fixture.ctx.imageDelivery = delivery;
});

afterEach(async () => {
  held.resolve(png());
  await delivery.whenIdle();
  fixture.db.close();
  setSystemTime();
});

async function createForOwner() {
  const created = await handleCreateEvent(fixture.ctx, {
    title: 'Delegated creation',
    start_at: '2026-11-19T13:00:00Z',
    end_at: '2026-11-19T14:00:00Z',
    owner_id: OWNER_ID,
  });
  expect(created.success).toBe(true);
  const stored = fixture.db
    .query<{ user_id: number }, [string]>('SELECT user_id FROM events WHERE title = ?')
    .get('Delegated creation');
  expect(stored?.user_id).toBe(OWNER_ID);
}

test('revocation before automatic preview flush prevents reading the delegated owner week', async () => {
  await createForOwner();
  const weekReads = spyOn(fixture.ctx.eventService, 'getEventsForWeek');
  try {
    expect(secretaryRepo.updateStatus(relationshipId, 'revoked')).toBe(true);
    await flushCreationPreviews(fixture.ctx);
    await delivery.whenIdle();
    expect(weekReads.mock.calls.filter(([ownerId]) => ownerId === OWNER_ID)).toHaveLength(0);
    expect(rendered).toHaveLength(0);
    expect(sendPhoto).not.toHaveBeenCalled();
    expect(sendDocument).not.toHaveBeenCalled();
    expect(pinMessage).not.toHaveBeenCalled();
  } finally {
    weekReads.mockRestore();
  }
});

test('revocation while the delegated week renders prevents sending the already built image', async () => {
  holdRender = true;
  await createForOwner();
  await flushCreationPreviews(fixture.ctx);
  await renderStarted.promise;
  expect(rendered).toHaveLength(1);
  expect(rendered[0]).toMatchObject({ type: 'weekly-overview', userId: OWNER_ID });
  expect(secretaryRepo.updateStatus(relationshipId, 'revoked')).toBe(true);
  held.resolve(png());
  await delivery.whenIdle();
  expect(sendPhoto).not.toHaveBeenCalled();
  expect(sendDocument).not.toHaveBeenCalled();
  expect(pinMessage).not.toHaveBeenCalled();
});

import { Database } from 'bun:sqlite';
import { ImageDeliveryRepository } from '../../../../src/database/repositories/image-delivery.repository.ts';

function recoveryFor(db: Database) {
  const store = new ImageDeliveryRepository(db);
  const render = mock(async () => png());
  const sendImage = mock(async () => 901);
  const pin = mock(async () => true as const);
  const recovered = makeImageDelivery(render, { store }).delivery;
  recovered.attachTransport({
    sendImage,
    notify: async () => {},
    pinMessage: pin,
    unpinMessage: async () => true,
  });
  return { store, render, sendImage, pin, delivery: recovered };
}

async function pendingWeekSnapshot(delegated: boolean, rebuild: boolean) {
  const store = new ImageDeliveryRepository(fixture.db);
  const firstGate = held;
  const firstStarted = Promise.withResolvers<void>();
  const rebuiltStarted = Promise.withResolvers<void>();
  delivery = makeImageDelivery(
    async (job) => {
      rendered.push(job);
      if (rendered.length === 1) {
        firstStarted.resolve();
        return firstGate.promise;
      }
      rebuiltStarted.resolve();
      return held.promise;
    },
    { store },
  ).delivery;
  fixture.ctx.imageDelivery = delivery;
  const ownerId = delegated ? OWNER_ID : fixture.ctx.user.telegram_id;
  if (delegated) {
    await createForOwner();
  } else {
    delete fixture.ctx.secretary;
    const created = await handleCreateEvent(fixture.ctx, {
      title: 'Own creation',
      start_at: '2026-11-19T13:00:00Z',
      end_at: '2026-11-19T14:00:00Z',
    });
    expect(created.success).toBe(true);
  }
  await flushCreationPreviews(fixture.ctx);
  await firstStarted.promise;
  expect(rendered[0]).toMatchObject({ type: 'weekly-overview', userId: ownerId });
  if (rebuild) {
    const changed = fixture.db.run('UPDATE events SET title = ? WHERE user_id = ? AND title = ?', [
      'Owner changed the title',
      ownerId,
      delegated ? 'Delegated creation' : 'Own creation',
    ]);
    expect(changed.changes).toBe(1);
    delivery.eventsChanged(ownerId);
    held = Promise.withResolvers<Buffer>();
    firstGate.resolve(png());
    await rebuiltStarted.promise;
    expect(rendered).toHaveLength(2);
  }
  const rows = store.unfinished();
  expect(rows).toHaveLength(1);
  const pending = rows[0];
  if (!pending) throw new Error('Expected a real pending image delivery');
  expect(pending.rebuilds).toBe(rebuild ? 1 : 0);
  const snapshot = Database.deserialize(fixture.db.serialize());
  await delivery.close(0);
  firstGate.resolve(png());
  held.resolve(png());
  await delivery.whenIdle();
  return { snapshot, pending };
}

test('an active secretary still receives and pins the delegated creation week', async () => {
  await createForOwner();
  await flushCreationPreviews(fixture.ctx);
  await delivery.whenIdle();
  expect(rendered).toHaveLength(1);
  expect(rendered[0]).toMatchObject({ type: 'weekly-overview', userId: OWNER_ID });
  expect(sendPhoto).toHaveBeenCalledTimes(1);
  expect(sendDocument).not.toHaveBeenCalled();
  expect(pinMessage).toHaveBeenCalledTimes(1);
});

test('revocation while an oversized delegated week renders prevents document delivery', async () => {
  holdRender = true;
  await createForOwner();
  await flushCreationPreviews(fixture.ctx);
  await renderStarted.promise;
  expect(secretaryRepo.updateStatus(relationshipId, 'revoked')).toBe(true);
  held.resolve(png(1080, 9000));
  await delivery.whenIdle();
  expect(sendPhoto).not.toHaveBeenCalled();
  expect(sendDocument).not.toHaveBeenCalled();
  expect(pinMessage).not.toHaveBeenCalled();
});

test('a revoked delegated rebuild cannot read the owner week or send its earlier PNG', async () => {
  holdRender = true;
  await createForOwner();
  const weekReads = spyOn(fixture.ctx.eventService, 'getEventsForWeek');
  const accessReads = spyOn(secretaryRepo, 'findByOwnerAndSecretary');
  try {
    await flushCreationPreviews(fixture.ctx);
    await renderStarted.promise;
    const ownerReadsBefore = weekReads.mock.calls.filter(([ownerId]) => ownerId === OWNER_ID).length;
    const accessReadsBefore = accessReads.mock.calls.length;
    expect(ownerReadsBefore).toBeGreaterThan(0);
    expect(secretaryRepo.updateStatus(relationshipId, 'revoked')).toBe(true);
    delivery.eventsChanged(OWNER_ID);
    held.resolve(png());
    await delivery.whenIdle();
    expect(weekReads.mock.calls.filter(([ownerId]) => ownerId === OWNER_ID)).toHaveLength(ownerReadsBefore);
    expect(accessReads.mock.calls.length).toBeGreaterThanOrEqual(accessReadsBefore + 2);
    expect(rendered).toHaveLength(1);
    expect(sendPhoto).not.toHaveBeenCalled();
    expect(sendDocument).not.toHaveBeenCalled();
    expect(pinMessage).not.toHaveBeenCalled();
  } finally {
    weekReads.mockRestore();
    accessReads.mockRestore();
  }
});

test.each([
  false,
  true,
])('a delegated pending week cannot resume after revocation and restart; rebuilt=%s', async (rebuild) => {
  const { snapshot, pending } = await pendingWeekSnapshot(true, rebuild);
  try {
    const restartedSecretaries = new SecretaryRepository(snapshot);
    expect(restartedSecretaries.updateStatus(relationshipId, 'revoked')).toBe(true);
    const recovered = recoveryFor(snapshot);
    await recovered.delivery.reconcile();
    await recovered.delivery.whenIdle();
    expect(recovered.render).not.toHaveBeenCalled();
    expect(recovered.sendImage).not.toHaveBeenCalled();
    expect(recovered.pin).not.toHaveBeenCalled();
    expect(pending.job_json).toBeNull();
    expect(recovered.store.get(pending.id)?.state).toBe('expired');
  } finally {
    snapshot.close();
  }
});

test('the current user own pending week remains recoverable without a secretary context', async () => {
  const { snapshot, pending } = await pendingWeekSnapshot(false, false);
  try {
    expect(typeof pending.job_json).toBe('string');
    const recovered = recoveryFor(snapshot);
    await recovered.delivery.reconcile();
    await recovered.delivery.whenIdle();
    expect(recovered.render).toHaveBeenCalledTimes(1);
    expect(recovered.sendImage).toHaveBeenCalledTimes(1);
    expect(recovered.pin).toHaveBeenCalledTimes(1);
    expect(recovered.store.get(pending.id)?.state).toBe('delivered');
  } finally {
    snapshot.close();
  }
});
