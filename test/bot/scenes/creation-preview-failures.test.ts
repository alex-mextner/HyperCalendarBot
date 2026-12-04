import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { type AddEventDeps, type AddEventRuntime, runAddEventStep } from '../../../src/bot/scenes/add-event-steps.ts';
import { DatabaseService } from '../../../src/database/index.ts';
import { EventService } from '../../../src/services/event/event-service.ts';

let db: DatabaseService;
beforeEach(() => {
  db = new DatabaseService(':memory:');
  db.users.create({ telegram_id: 1, timezone: 'UTC', language: 'en' });
});
afterEach(() => db.db.close());

test.each([
  'state',
  'action-log',
  'notify-sync',
  'location-sync',
  'exit',
])('a saved wizard event keeps its receipt and independent post-create effects when %s fails', async (failure) => {
  const user = db.users.findByTelegramId(1)!;
  const service = new EventService({ eventRepo: db.events });
  const previews: { userId: number; chatId: number; eventIds: number[] }[] = [];
  const creationNotifications: { userId: number; eventId: number }[] = [];
  const locationChecks: { userId: number; eventId: number; location: string | null }[] = [];
  const messages: string[] = [];
  let exits = 0;
  if (failure === 'action-log')
    spyOn(db.actionLog, 'insert').mockImplementation(() => {
      throw new Error('Synthetic log failure');
    });
  const rt: AddEventRuntime = {
    step: 7,
    firstTime: false,
    lang: 'en',
    user,
    timezone: 'UTC',
    chatId: 1,
    state: {
      title: 'Saved draft',
      startAt: new Date(Date.now() + 86_400_000).toISOString(),
      location: 'Synthetic office',
      promptMessageId: 5,
    },
    params: undefined,
    message: undefined,
    callback: { data: 'add:confirm', messageId: 5, answer: async () => {} },
    send: async (text) => {
      messages.push(text);
      return { id: 6 };
    },
    update: async () => {
      if (failure === 'state') throw new Error('Synthetic scene failure');
    },
    goTo: async () => {},
    exit: async () => {
      exits++;
      if (failure === 'exit') throw new Error('Synthetic exit failure');
    },
  };
  const deps: AddEventDeps = {
    eventService: service,
    actionLogRepo: db.actionLog,
    submissions: new Map(),
    onEventCreated: (userId, eventId) => {
      creationNotifications.push({ userId, eventId });
      if (failure === 'notify-sync') throw new Error('Synthetic synchronous notification failure');
      return Promise.resolve();
    },
    locationVerification: {
      verifyEventLocation: (event, caller) => {
        locationChecks.push({ userId: caller.telegram_id, eventId: event.id, location: event.location });
        if (failure === 'location-sync') throw new Error('Synthetic synchronous location failure');
        return Promise.resolve({ resolved: false, geocoded: null, cityExtracted: null, candidates: [] });
      },
    },
    previewCreatedEvents: async (caller, chatId, events) => {
      previews.push({ userId: caller.telegram_id, chatId, eventIds: events.map((event) => event.id) });
    },
  };
  await runAddEventStep(rt, deps);
  expect(previews).toEqual([{ userId: 1, chatId: 1, eventIds: [1] }]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('Created: "Saved draft"');
  expect(exits).toBe(1);
  await runAddEventStep(rt, deps);
  expect(db.events.findById(1, 1)?.title).toBe('Saved draft');
  expect(db.db.query<{ count: number }, []>('SELECT count(*) AS count FROM events').get()?.count).toBe(1);
  expect(creationNotifications).toEqual([{ userId: 1, eventId: 1 }]);
  expect(locationChecks).toEqual([{ userId: 1, eventId: 1, location: 'Synthetic office' }]);
  expect(previews).toEqual([{ userId: 1, chatId: 1, eventIds: [1] }]);
  if (failure !== 'action-log') {
    const actions = db.actionLog.query({ action_type: 'scene', action_name: 'create_event', target_event_id: 1 });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      user_id: 1,
      chat_id: 1,
      input_summary: 'Saved draft',
      result_summary: 'id: 1',
      target_event_id: 1,
      success: 1,
    });
  }
});

test.each([
  'none',
  'receipt',
  'exit',
] as const)('wizard receipt settles before a slow preview without repeating effects (%s)', async (failure) => {
  const user = db.users.findByTelegramId(1)!;
  const service = new EventService({ eventRepo: db.events });
  const order: string[] = [];
  const previewFinished = Promise.withResolvers<void>();
  const notifications: number[] = [];
  let previewCalls = 0;
  const rt: AddEventRuntime = {
    step: 7,
    firstTime: false,
    lang: 'en',
    user,
    timezone: 'UTC',
    chatId: 1,
    state: { title: 'Receipt first', startAt: '2026-11-19T10:00:00Z', promptMessageId: 5 },
    params: undefined,
    message: undefined,
    callback: { data: 'add:confirm', messageId: 5, answer: async () => {} },
    send: async (text) => {
      if (text.includes('Created:')) {
        order.push('receipt');
        if (failure === 'receipt') throw new Error('Synthetic receipt refusal');
      } else order.push('failure receipt');
      return { id: 6 };
    },
    update: async () => {},
    goTo: async () => {},
    exit: async () => {
      order.push('exit');
      if (failure === 'exit') throw new Error('Synthetic exit failure');
    },
  };
  const deps: AddEventDeps = {
    eventService: service,
    submissions: new Map(),
    onEventCreated: async (_userId, eventId) => {
      notifications.push(eventId);
    },
    previewCreatedEvents: async () => {
      previewCalls++;
      order.push('preview');
      await previewFinished.promise;
    },
  };
  const confirmed = runAddEventStep(rt, deps).then(() => {
    order.push('complete');
  });
  confirmed.catch(() => {});
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toContain('complete');
    expect(order).toContain('receipt');
    expect(order.indexOf('receipt')).toBeLessThan(order.indexOf('preview'));
    expect(order.filter((entry) => entry === 'failure receipt')).toHaveLength(failure === 'receipt' ? 1 : 0);
    expect(previewCalls).toBe(1);
    await runAddEventStep(rt, deps);
    expect(previewCalls).toBe(1);
    expect(notifications).toEqual([1]);
    expect(db.db.query<{ count: number }, []>('SELECT count(*) AS count FROM events').get()?.count).toBe(1);
  } finally {
    previewFinished.resolve();
    await confirmed;
  }
});

test('a rejected wizard database write does not announce creation or run post-create effects', async () => {
  const user = db.users.findByTelegramId(1)!;
  const service = new EventService({ eventRepo: db.events });
  db.db.exec(`CREATE TRIGGER reject_wizard_event BEFORE INSERT ON events
    BEGIN SELECT RAISE(ABORT, 'Synthetic database refusal'); END;`);
  const messages: string[] = [];
  const effects: string[] = [];
  const rt: AddEventRuntime = {
    step: 7,
    firstTime: false,
    lang: 'en',
    user,
    timezone: 'UTC',
    chatId: 1,
    state: { title: 'Unsaved draft', startAt: '2027-01-15T10:00:00Z', promptMessageId: 5 },
    params: undefined,
    message: undefined,
    callback: { data: 'add:confirm', messageId: 5, answer: async () => {} },
    send: async (text) => {
      messages.push(text);
      return { id: 6 };
    },
    update: async () => {
      effects.push('state');
    },
    goTo: async () => {},
    exit: async () => {
      effects.push('exit');
    },
  };
  await runAddEventStep(rt, {
    eventService: service,
    actionLogRepo: db.actionLog,
    submissions: new Map(),
    onEventCreated: async () => {
      effects.push('notify');
    },
    previewCreatedEvents: async () => {
      effects.push('preview');
    },
  });
  expect(db.db.query<{ count: number }, []>('SELECT count(*) AS count FROM events').get()?.count).toBe(0);
  expect(db.actionLog.query({ action_name: 'create_event' })).toEqual([]);
  expect(effects).toEqual([]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('could not confirm the save');
  expect(messages[0]).not.toContain('Created:');
});
