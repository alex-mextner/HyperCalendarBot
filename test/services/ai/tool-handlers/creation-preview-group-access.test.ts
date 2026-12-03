import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import { EventRepository } from '../../../../src/database/repositories/event.repository.ts';
import { GroupChatRepository } from '../../../../src/database/repositories/group-chat.repository.ts';
import { GroupMemberRepository } from '../../../../src/database/repositories/group-member.repository.ts';
import { ImageDeliveryRepository } from '../../../../src/database/repositories/image-delivery.repository.ts';
import { ParticipantRepository } from '../../../../src/database/repositories/participant.repository.ts';
import { EventService } from '../../../../src/services/event/event-service.ts';
import { createCreationPreviewNotifier } from '../../../../src/services/image/creation-preview.ts';
import type { ImageRenderJob } from '../../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../../fixtures/image-delivery.ts';
import { png } from '../../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture } from './events-fixtures.ts';

type Delivery = ReturnType<typeof makeImageDelivery>['delivery'];
const GROUP_ID = -100;
const sendPhoto = mock(async () => ({ message_id: 2 }));
const sendDocument = mock(async () => ({ message_id: 3 }));
const pinMessage = mock(async (_chatId: number, _messageId: number) => true as const);
let fixture: EventToolFixture;
let groups: GroupChatRepository;
let store: ImageDeliveryRepository;
let deliveries: Set<Delivery>;
let snapshots: Database[];
let gates: Array<{ resolve(value: Buffer): void }>;
let jobs: ImageRenderJob[];

function renderGate() {
  const gate = Promise.withResolvers<Buffer>();
  gates.push(gate);
  return gate;
}

function installDelivery(render: (job: ImageRenderJob) => Promise<Buffer>): Delivery {
  const delivery = makeImageDelivery(
    async (job) => {
      jobs.push(job);
      return render(job);
    },
    { store },
  ).delivery;
  delivery.attachTransport({
    sendImage: async () => 999,
    notify: async () => {},
    pinMessage,
    unpinMessage: async () => true,
  });
  fixture.ctx.imageDelivery = delivery;
  deliveries.add(delivery);
  return delivery;
}

function createGroupEvent(title: string) {
  return fixture.ctx.eventService.createEvent({
    user_id: fixture.ctx.user.telegram_id,
    owner_type: 'group',
    group_id: GROUP_ID,
    title,
    start_at: '2026-11-19T13:00:00Z',
    end_at: '2026-11-19T14:00:00Z',
    timezone: 'UTC',
  });
}

async function queueCreated(event: ReturnType<EventService['createEvent']>) {
  const { ctx } = fixture;
  await createCreationPreviewNotifier(
    ctx.eventService,
    ctx.imageDelivery!,
    ctx.sender!,
    groups,
  )(ctx.user, ctx.chatId, [event]);
}

function leaveGroup(db: Database = fixture.db): void {
  db.run("UPDATE group_members SET left_at = '2026-11-18 12:00:00' WHERE chat_id = ? AND user_id = ?", [
    GROUP_ID,
    fixture.ctx.user.telegram_id,
  ]);
}

function pendingDelivery() {
  const rows = store.unfinished();
  expect(rows).toHaveLength(1);
  const pending = rows[0];
  if (!pending) throw new Error('Expected a real pending group preview');
  return pending;
}

function deliveryState(db: Database, id: string): string | undefined {
  return db.query<{ state: string }, [string]>('SELECT state FROM image_deliveries WHERE id = ?').get(id)?.state;
}

async function snapshotPending(rebuild: boolean) {
  const first = renderGate();
  const second = renderGate();
  const firstStarted = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  let calls = 0;
  const delivery = installDelivery(async () => {
    calls++;
    if (calls === 1) {
      firstStarted.resolve();
      return first.promise;
    }
    secondStarted.resolve();
    return second.promise;
  });
  const event = createGroupEvent('Private group restart snapshot');
  await queueCreated(event);
  await firstStarted.promise;
  if (rebuild) {
    fixture.db.run('UPDATE events SET title = ? WHERE id = ?', ['Rebuilt private group snapshot', event.id]);
    delivery.eventsChanged(fixture.ctx.user.telegram_id);
    first.resolve(png());
    await secondStarted.promise;
  }
  const pending = pendingDelivery();
  expect(pending.rebuilds).toBe(rebuild ? 1 : 0);
  const snapshot = Database.deserialize(fixture.db.serialize());
  snapshots.push(snapshot);
  await delivery.close(0);
  first.resolve(png());
  second.resolve(png());
  await delivery.whenIdle();
  deliveries.delete(delivery);
  return { snapshot, pending };
}

beforeEach(() => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  fixture = createEventToolFixture();
  deliveries = new Set();
  snapshots = [];
  gates = [];
  jobs = [];
  sendPhoto.mockClear();
  sendDocument.mockClear();
  pinMessage.mockClear();
  const { ctx, db } = fixture;
  groups = new GroupChatRepository(db);
  const members = new GroupMemberRepository(db);
  groups.upsertGroup({ chat_id: GROUP_ID, title: 'Synthetic private preview group', added_by: ctx.user.telegram_id });
  groups.setTimezone(GROUP_ID, 'UTC');
  members.upsert(GROUP_ID, ctx.user.telegram_id);
  db.run("UPDATE group_members SET joined_at = '2026-11-01 00:00:00' WHERE chat_id = ? AND user_id = ?", [
    GROUP_ID,
    ctx.user.telegram_id,
  ]);
  ctx.eventService = new EventService({ eventRepo: new EventRepository(db), groupMemberRepo: members });
  ctx.sender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
    sendPhoto,
    sendDocument,
  };
  store = new ImageDeliveryRepository(db);
});

afterEach(async () => {
  for (const delivery of deliveries) await delivery.close(0);
  for (const gate of gates) gate.resolve(png());
  for (const delivery of deliveries) await delivery.whenIdle();
  for (const snapshot of snapshots) snapshot.close();
  fixture.db.close();
  setSystemTime();
});

describe('private group creation preview live visibility', () => {
  for (const transport of [
    { name: 'photo', width: 1080, height: 800 },
    { name: 'document', width: 1080, height: 9000 },
  ]) {
    test(`does not upload held ${transport.name} after the recipient leaves`, async () => {
      const held = renderGate();
      const started = Promise.withResolvers<void>();
      const delivery = installDelivery(async () => {
        started.resolve();
        return held.promise;
      });
      await queueCreated(createGroupEvent(`Held private group ${transport.name}`));
      await started.promise;
      const pending = pendingDelivery();
      leaveGroup();
      expect(
        fixture.ctx.eventService.getEventsForWeek(
          fixture.ctx.user.telegram_id,
          new Date('2026-11-18T12:00:00Z'),
          'UTC',
        ),
      ).toHaveLength(0);
      held.resolve(png(transport.width, transport.height));
      await delivery.whenIdle();
      expect(sendPhoto).not.toHaveBeenCalled();
      expect(sendDocument).not.toHaveBeenCalled();
      expect(pinMessage).not.toHaveBeenCalled();
      expect(deliveryState(fixture.db, pending.id)).toBe('failed');
    });
  }

  test('rejects the old PNG when a rebuild fails after membership visibility changes', async () => {
    const first = renderGate();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const delivery = installDelivery(async () => {
      calls++;
      if (calls === 1) {
        started.resolve();
        return first.promise;
      }
      throw new Error('Synthetic rebuild renderer failure');
    });
    createGroupEvent('Old private group PNG must stay private');
    await queueCreated(createOwnPrivateEvent('Still visible private creation after group leave'));
    await started.promise;
    const pending = pendingDelivery();
    leaveGroup();
    delivery.eventsChanged(fixture.ctx.user.telegram_id);
    first.resolve(png());
    await delivery.whenIdle();
    expect(calls).toBe(2);
    expect(sendPhoto).not.toHaveBeenCalled();
    expect(sendDocument).not.toHaveBeenCalled();
    expect(pinMessage).not.toHaveBeenCalled();
    expect(deliveryState(fixture.db, pending.id)).toBe('failed');
  });

  test('does not render or pin an empty rebuild after the created group occurrence becomes hidden', async () => {
    const first = renderGate();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const delivery = installDelivery(async () => {
      calls++;
      if (calls === 1) {
        started.resolve();
        return first.promise;
      }
      return png(1081, 800);
    });
    await queueCreated(createGroupEvent('Created event hidden after group leave'));
    await started.promise;
    const pending = pendingDelivery();
    leaveGroup();
    delivery.eventsChanged(fixture.ctx.user.telegram_id);
    first.resolve(png());
    await delivery.whenIdle();
    expect(sendPhoto).not.toHaveBeenCalled();
    expect(sendDocument).not.toHaveBeenCalled();
    expect(pinMessage).not.toHaveBeenCalled();
    expect(calls).toBe(1);
    expect(deliveryState(fixture.db, pending.id)).toBe('failed');
  });

  test('sends a successful refreshed PNG after an unrelated visible event is deleted', async () => {
    const first = renderGate();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const delivery = installDelivery(async () => {
      calls++;
      if (calls === 1) {
        started.resolve();
        return first.promise;
      }
      return png(1081, 800);
    });
    const deleted = createGroupEvent('Deleted group event from old snapshot');
    await queueCreated(createGroupEvent('Still visible created group event'));
    await started.promise;
    expect(JSON.stringify(jobs[0])).toContain('Deleted group event from old snapshot');
    fixture.db.run('DELETE FROM events WHERE id = ?', [deleted.id]);
    delivery.eventsChanged(fixture.ctx.user.telegram_id);
    first.resolve(png());
    await delivery.whenIdle();
    expect(calls).toBe(2);
    expect(JSON.stringify(jobs[1])).not.toContain('Deleted group event from old snapshot');
    expect(JSON.stringify(jobs[1])).toContain('Still visible created group event');
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(sendDocument).not.toHaveBeenCalled();
    expect(pinMessage).toHaveBeenCalledTimes(1);
    expect(pinMessage.mock.calls[0]?.[1]).toBe(2);
  });

  for (const rebuild of [false, true]) {
    test(`does not restore a ${rebuild ? 'rebuilt' : 'queued'} private group payload after restart and leave`, async () => {
      const { snapshot, pending } = await snapshotPending(rebuild);
      leaveGroup(snapshot);
      const recoveredStore = new ImageDeliveryRepository(snapshot);
      const render = mock(async () => png());
      const sendImage = mock(async () => 901);
      const pin = mock(async () => true as const);
      const recovered = makeImageDelivery(render, { store: recoveredStore }).delivery;
      deliveries.add(recovered);
      recovered.attachTransport({ sendImage, notify: async () => {}, pinMessage: pin, unpinMessage: async () => true });
      await recovered.reconcile();
      await recovered.whenIdle();
      expect(render).not.toHaveBeenCalled();
      expect(sendImage).not.toHaveBeenCalled();
      expect(pin).not.toHaveBeenCalled();
      expect(pending.job_json).toBeNull();
      expect(deliveryState(snapshot, pending.id)).toBe('expired');
    });
  }

  test('still sends authorized recurring history before left_at to the private recipient', async () => {
    const delivery = installDelivery(async () => png());
    const event = fixture.ctx.eventService.createEvent({
      user_id: fixture.ctx.user.telegram_id,
      owner_type: 'group',
      group_id: GROUP_ID,
      title: 'Retained recurring group history',
      start_at: '2026-11-16T09:00:00Z',
      end_at: '2026-11-16T10:00:00Z',
      recurrence_rule: 'FREQ=DAILY;COUNT=4',
      timezone: 'UTC',
    });
    leaveGroup();
    const visible = fixture.ctx.eventService.getEventsForWeek(
      fixture.ctx.user.telegram_id,
      new Date('2026-11-18T12:00:00Z'),
      'UTC',
    );
    expect(visible).toHaveLength(3);
    await queueCreated(event);
    await delivery.whenIdle();
    expect(jobs).toHaveLength(1);
    expect(JSON.stringify(jobs[0])).toContain('Retained recurring group history');
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(sendDocument).not.toHaveBeenCalled();
    expect(pinMessage).toHaveBeenCalledTimes(1);
    expect(pinMessage.mock.calls[0]?.[1]).toBe(2);
  });
});

type SharedAccessKind = 'group' | 'invitation';

function createOwnPrivateEvent(title: string) {
  return fixture.ctx.eventService.createEvent({
    user_id: fixture.ctx.user.telegram_id,
    title,
    start_at: '2026-11-19T15:00:00Z',
    end_at: '2026-11-19T16:00:00Z',
    timezone: 'UTC',
  });
}

function sharedAccessEvent(kind: SharedAccessKind) {
  if (kind === 'group') {
    const title = 'Existing group event in personal week';
    const event = createGroupEvent(title);
    return { event, title, revoke: (db: Database) => leaveGroup(db) };
  }
  fixture.ctx.userRepo!.create({ telegram_id: 456, timezone: 'UTC' });
  const title = 'Accepted foreign invitation in personal week';
  const event = fixture.ctx.eventService.createEvent({
    user_id: 456,
    title,
    start_at: '2026-11-19T13:00:00Z',
    end_at: '2026-11-19T14:00:00Z',
    timezone: 'UTC',
  });
  new ParticipantRepository(fixture.db).add(event.id, fixture.ctx.user.telegram_id, 'accepted');
  return {
    event,
    title,
    revoke: (db: Database) => {
      new ParticipantRepository(db).updateStatus(event.id, fixture.ctx.user.telegram_id, 'declined');
    },
  };
}

function recoverPersonalSnapshot(snapshot: Database) {
  const recoveredStore = new ImageDeliveryRepository(snapshot);
  const render = mock(async () => png());
  const sendImage = mock(async () => 901);
  const pin = mock(async (_chatId: number, _messageId: number) => true as const);
  const delivery = makeImageDelivery(render, { store: recoveredStore }).delivery;
  deliveries.add(delivery);
  delivery.attachTransport({ sendImage, notify: async () => {}, pinMessage: pin, unpinMessage: async () => true });
  return { delivery, render, sendImage, pin };
}

async function pendingMixedPersonal(kind: SharedAccessKind, rebuild: boolean) {
  const first = renderGate();
  const second = renderGate();
  const firstStarted = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  let calls = 0;
  const delivery = installDelivery(async () => {
    calls++;
    if (calls === 1) {
      firstStarted.resolve();
      return first.promise;
    }
    secondStarted.resolve();
    return second.promise;
  });
  let shared = rebuild ? undefined : sharedAccessEvent(kind);
  await queueCreated(createOwnPrivateEvent('New private event with mixed calendar context'));
  await firstStarted.promise;
  if (rebuild) {
    const initial = pendingDelivery();
    expect(typeof initial.job_json).toBe('string');
    shared = sharedAccessEvent(kind);
    delivery.eventsChanged(fixture.ctx.user.telegram_id);
    first.resolve(png());
    await secondStarted.promise;
  }
  if (!shared) throw new Error('Expected a real shared event');
  expect(JSON.stringify(jobs[rebuild ? 1 : 0])).toContain(shared.title);
  const pending = pendingDelivery();
  expect(pending.rebuilds).toBe(rebuild ? 1 : 0);
  const snapshot = Database.deserialize(fixture.db.serialize());
  snapshots.push(snapshot);
  await delivery.close(0);
  first.resolve(png());
  second.resolve(png());
  await delivery.whenIdle();
  deliveries.delete(delivery);
  return { snapshot, pending, shared };
}

describe('mixed personal creation preview live visibility', () => {
  test.each([
    'group',
    'invitation',
  ] as const)('rebuilds a personal week after invalidation by the writer of an included %s event', async (kind) => {
    const first = renderGate();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const delivery = installDelivery(async () => {
      calls++;
      if (calls === 1) {
        started.resolve();
        return first.promise;
      }
      return png(1081, 800);
    });
    fixture.ctx.userRepo!.create({ telegram_id: 456, timezone: 'UTC' });
    const foreign = fixture.ctx.eventService.createEvent({
      user_id: 456,
      ...(kind === 'group' ? { owner_type: 'group' as const, group_id: GROUP_ID } : {}),
      title: 'Moved event from another calendar writer',
      start_at: '2026-11-19T13:00:00Z',
      end_at: '2026-11-19T14:00:00Z',
      timezone: 'UTC',
    });
    if (kind === 'invitation') {
      new ParticipantRepository(fixture.db).add(foreign.id, fixture.ctx.user.telegram_id, 'accepted');
    }
    const created = createOwnPrivateEvent('Highlighted personal creation');
    await queueCreated(created);
    await started.promise;
    const firstJob = jobs[0];
    if (firstJob?.type !== 'weekly-overview') throw new Error('Expected a personal weekly preview');
    expect(firstJob.data.days.flatMap((day) => day.events).find((event) => event.id === foreign.id)).toMatchObject({
      startMinutes: 13 * 60,
    });
    const changes = { start_at: '2026-11-19T16:00:00Z', end_at: '2026-11-19T17:00:00Z' };
    const updated =
      kind === 'group'
        ? fixture.ctx.eventService.updateEventForGroup(foreign.id, GROUP_ID, changes)
        : fixture.ctx.eventService.updateEvent(foreign.id, 456, changes);
    expect(updated?.user_id).toBe(456);
    delivery.eventsChanged(456);
    first.resolve(png());
    await delivery.whenIdle();
    expect(calls).toBe(2);
    const rebuilt = jobs[1];
    if (rebuilt?.type !== 'weekly-overview') throw new Error('Expected an updated personal weekly preview');
    const events = rebuilt.data.days.flatMap((day) => day.events);
    expect(events.find((event) => event.id === foreign.id)).toMatchObject({
      startMinutes: 16 * 60,
      isHighlighted: false,
    });
    expect(events.filter((event) => event.isHighlighted).map((event) => event.id)).toEqual([created.id]);
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(sendDocument).not.toHaveBeenCalled();
    expect(pinMessage).toHaveBeenCalledTimes(1);
    expect(pinMessage.mock.calls[0]?.[1]).toBe(2);
  });

  const liveCases: Array<{ kind: SharedAccessKind; name: string; width: number; height: number }> = [
    { kind: 'group', name: 'photo after group leave', width: 1080, height: 800 },
    { kind: 'invitation', name: 'document after attendance revocation', width: 1080, height: 9000 },
  ];
  for (const scenario of liveCases) {
    test(`blocks a personal ${scenario.name} containing a now-hidden shared event`, async () => {
      const held = renderGate();
      const started = Promise.withResolvers<void>();
      const delivery = installDelivery(async () => {
        started.resolve();
        return held.promise;
      });
      const shared = sharedAccessEvent(scenario.kind);
      const created = createOwnPrivateEvent('Still visible private creation');
      await queueCreated(created);
      await started.promise;
      const pending = pendingDelivery();
      expect(JSON.stringify(jobs[0])).toContain(shared.title);
      expect(JSON.stringify(jobs[0])).toContain('Still visible private creation');
      shared.revoke(fixture.db);
      const current = fixture.ctx.eventService.getEventsForWeek(
        fixture.ctx.user.telegram_id,
        new Date('2026-11-18T12:00:00Z'),
        'UTC',
      );
      expect(current.map((occurrence) => occurrence.event.id)).toEqual([created.id]);
      held.resolve(png(scenario.width, scenario.height));
      await delivery.whenIdle();
      expect(sendPhoto).not.toHaveBeenCalled();
      expect(sendDocument).not.toHaveBeenCalled();
      expect(pinMessage).not.toHaveBeenCalled();
      expect(deliveryState(fixture.db, pending.id)).toBe('failed');
    });
  }

  const sharedKinds: SharedAccessKind[] = ['group', 'invitation'];
  for (const kind of sharedKinds) {
    test(`does not restore an initially mixed personal and ${kind} snapshot after revocation`, async () => {
      const { snapshot, pending, shared } = await pendingMixedPersonal(kind, false);
      shared.revoke(snapshot);
      const recovered = recoverPersonalSnapshot(snapshot);
      await recovered.delivery.reconcile();
      await recovered.delivery.whenIdle();
      expect(recovered.render).not.toHaveBeenCalled();
      expect(recovered.sendImage).not.toHaveBeenCalled();
      expect(recovered.pin).not.toHaveBeenCalled();
      expect(pending.job_json).toBeNull();
      expect(deliveryState(snapshot, pending.id)).toBe('expired');
    });
  }

  test('removes the recoverable payload when a private-only job rebuild includes a group event', async () => {
    const { snapshot, pending, shared } = await pendingMixedPersonal('group', true);
    shared.revoke(snapshot);
    const recovered = recoverPersonalSnapshot(snapshot);
    await recovered.delivery.reconcile();
    await recovered.delivery.whenIdle();
    expect(recovered.render).not.toHaveBeenCalled();
    expect(recovered.sendImage).not.toHaveBeenCalled();
    expect(recovered.pin).not.toHaveBeenCalled();
    expect(pending.job_json).toBeNull();
    expect(deliveryState(snapshot, pending.id)).toBe('expired');
  });

  test('keeps a pure own-private snapshot recoverable despite unrelated group membership changes', async () => {
    const held = renderGate();
    const started = Promise.withResolvers<void>();
    const delivery = installDelivery(async () => {
      started.resolve();
      return held.promise;
    });
    await queueCreated(createOwnPrivateEvent('Only my own private event'));
    await started.promise;
    const pending = pendingDelivery();
    expect(typeof pending.job_json).toBe('string');
    const snapshot = Database.deserialize(fixture.db.serialize());
    snapshots.push(snapshot);
    await delivery.close(0);
    held.resolve(png());
    await delivery.whenIdle();
    deliveries.delete(delivery);
    leaveGroup(snapshot);
    const recovered = recoverPersonalSnapshot(snapshot);
    await recovered.delivery.reconcile();
    await recovered.delivery.whenIdle();
    expect(recovered.render).toHaveBeenCalledTimes(1);
    expect(recovered.sendImage).toHaveBeenCalledTimes(1);
    expect(recovered.pin).toHaveBeenCalledTimes(1);
    expect(recovered.pin.mock.calls[0]?.[1]).toBe(901);
    expect(deliveryState(snapshot, pending.id)).toBe('delivered');
  });
});
