import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { createUserResolverComposer } from '../../../src/bot/middleware/user-resolver.ts';
import { type AddEventDeps, type AddEventRuntime, runAddEventStep } from '../../../src/bot/scenes/add-event-steps.ts';
import { createImportScene } from '../../../src/bot/scenes/import.scene.ts';
import { DatabaseService } from '../../../src/database/index.ts';
import { GroupChatRepository } from '../../../src/database/repositories/group-chat.repository.ts';
import type { CalendarEvent, User } from '../../../src/database/types.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import { createCreationPreviewNotifier } from '../../../src/services/image/creation-preview.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';

const SUNDAY = '2026-11-22T23:50:00Z';
const MONDAY = '2026-11-23T00:00:10Z';
let db: DatabaseService;

beforeEach(() => {
  setSystemTime(new Date(SUNDAY));
  db = new DatabaseService(':memory:');
});

afterEach(() => {
  mock.restore();
  setSystemTime();
  db.db.close();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function receiptGate(fail = false) {
  const entered = deferred();
  const released = deferred();
  const messages: string[] = [];
  return {
    entered: entered.promise,
    release: released.resolve,
    messages,
    send: async (text: string) => {
      messages.push(text);
      entered.resolve();
      await released.promise;
      if (fail) throw new Error('Receipt unavailable');
      return { id: 6 };
    },
  };
}

function fixture(failSecondCreate = false) {
  const user = db.users.create({ telegram_id: 1, timezone: 'UTC', language: 'en' });
  const eventService = new EventService({ eventRepo: db.events });
  const created: CalendarEvent[] = [];
  const createEvent = eventService.createEvent.bind(eventService);
  spyOn(eventService, 'createEvent').mockImplementation((input) => {
    if (failSecondCreate && created.length === 1) throw new Error('Second import creation failed');
    const event = createEvent(input);
    created.push(event);
    return event;
  });
  const rendered: ImageRenderJob[] = [];
  const pins: number[] = [];
  const { delivery } = makeImageDelivery(async (job) => {
    rendered.push(job);
    return png();
  });
  delivery.attachTransport({
    sendImage: async () => 100,
    notify: async () => {},
    pinMessage: async (_chatId, messageId) => {
      pins.push(messageId);
      return true;
    },
    unpinMessage: async () => true,
  });
  const notifier = createCreationPreviewNotifier(
    eventService,
    delivery,
    {
      sendMessage: async () => ({ message_id: 1 }),
      editMessageText: async () => {},
      sendPhoto: async () => ({ message_id: 100 }),
    },
    new GroupChatRepository(db.db),
  );
  return { user, eventService, created, rendered, pins, delivery, notifier };
}

async function expectCreationWeek(f: ReturnType<typeof fixture>, title: string) {
  await f.delivery.whenIdle();
  expect(f.rendered).toHaveLength(1);
  const job = f.rendered[0];
  if (job?.type !== 'weekly-overview') throw new Error('Expected the creation-time weekly preview');
  expect(job.data.todayIndex).toBe(6);
  expect(job.data.days.flatMap((day) => day.events).map((event) => [event.title, event.isHighlighted])).toEqual([
    [title, true],
  ]);
  expect(f.pins).toEqual([100]);
}

test('wizard keeps the first creation week when its receipt finishes on Monday', async () => {
  const f = fixture();
  const receipt = receiptGate();
  const notified = deferred();
  const rt: AddEventRuntime = {
    step: 7,
    firstTime: false,
    lang: 'en',
    user: f.user,
    timezone: 'UTC',
    chatId: 1,
    state: {
      title: 'Clock-bound wizard',
      startAt: '2026-11-22T23:55:00Z',
      promptMessageId: 5,
    },
    params: undefined,
    message: undefined,
    callback: {
      data: 'add:confirm',
      messageId: 5,
      answer: async () => {},
    },
    send: receipt.send,
    update: async () => {},
    goTo: async () => {},
    exit: async () => {},
  };
  const deps: AddEventDeps = {
    eventService: f.eventService,
    submissions: new Map(),
    previewCreatedEvents: async (...args) => {
      try {
        await f.notifier(...args);
      } finally {
        notified.resolve();
      }
    },
  };
  const confirming = runAddEventStep(rt, deps);
  try {
    await receipt.entered;
    expect(f.created).toHaveLength(1);
    expect(f.rendered).toEqual([]);
    setSystemTime(new Date(MONDAY));
    receipt.release();
    await confirming;
    await notified.promise;
    await expectCreationWeek(f, 'Clock-bound wizard');
  } finally {
    receipt.release();
    await confirming.catch(() => {});
    await f.delivery.whenIdle();
  }
});

function icsText(second: boolean): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//HyperCalendarBot//Creation clock test//EN',
    'BEGIN:VEVENT',
    'UID:creation-clock-first',
    'DTSTAMP:20261122T220000Z',
    'DTSTART:20261122T220000Z',
    'DTEND:20261122T223000Z',
    'SUMMARY:Clock-bound import',
    'END:VEVENT',
    ...(second
      ? [
          'BEGIN:VEVENT',
          'UID:creation-clock-second',
          'DTSTAMP:20261122T220000Z',
          'DTSTART:20261122T230000Z',
          'DTEND:20261122T233000Z',
          'SUMMARY:Second import',
          'END:VEVENT',
        ]
      : []),
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

function importContext(user: User, send: ReturnType<typeof receiptGate>['send']) {
  return {
    is: (types: string | string[]) => (Array.isArray(types) ? types : [types]).includes('message'),
    dbUser: user,
    lang: 'en' as const,
    chatId: 1,
    id: 7,
    payload: {},
    document: { file_id: 'clock-test.ics' },
    getFile: async () => ({ file_path: 'clock-test.ics' }),
    send,
    scene: {
      params: {},
      state: {},
      step: { id: 0, firstTime: false },
      update: async () => {},
      exit: async () => {},
    },
  };
}

type ImportStep = (ctx: ReturnType<typeof importContext>, next: () => Promise<void>) => Promise<void>;

function getImportStep(scene: ReturnType<typeof createImportScene>): ImportStep {
  const inner = (scene as unknown as Record<string, unknown>)['~'] as Record<string, unknown>;
  const composer = inner.composer as Record<string, unknown>;
  const composerInner = composer['~'] as Record<string, unknown>;
  const middlewares = composerInner.middlewares as Array<Record<string, unknown>>;
  const step = middlewares.slice(1).map((middleware) => middleware.fn as ImportStep)[0];
  if (!step) throw new Error('Expected the existing import scene step');
  return step;
}

for (const partial of [false, true]) {
  test(
    'ICS import keeps its first creation week across a delayed ' +
      (partial ? 'failed partial-import' : 'success') +
      ' receipt',
    async () => {
      const f = fixture(partial);
      const receipt = receiptGate(partial);
      spyOn(globalThis, 'fetch').mockResolvedValue(new Response(icsText(partial)));
      const scene = createImportScene(
        f.eventService,
        'clock-test-token',
        createUserResolverComposer(db),
        undefined,
        f.notifier,
      );
      const context = importContext(f.user, receipt.send);
      const completed = getImportStep(scene)(context, async () => {}).then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await receipt.entered;
        expect(f.created).toHaveLength(1);
        expect(f.eventService.createEvent).toHaveBeenCalledTimes(partial ? 2 : 1);
        expect(receipt.messages).toEqual([partial ? 'Failed to read file.' : '✅ Imported 1 event.']);
        expect(f.rendered).toEqual([]);
        setSystemTime(new Date(MONDAY));
        receipt.release();
        const error = await completed;
        if (partial) {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toBe('Receipt unavailable');
        } else {
          expect(error).toBeUndefined();
        }
        await expectCreationWeek(f, 'Clock-bound import');
      } finally {
        receipt.release();
        await completed;
        await f.delivery.whenIdle();
      }
    },
  );
}
