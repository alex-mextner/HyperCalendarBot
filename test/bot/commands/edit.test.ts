import { describe, expect, mock, test } from 'bun:test';
import { handleEdit } from '../../../src/bot/commands/edit.ts';
import { EVENT_PICKER_MAX_ITEMS, EVENT_PICKER_PAGE_SIZE } from '../../../src/bot/keyboards.ts';
import type { CalendarEvent } from '../../../src/database/types.ts';

const user = { telegram_id: 100, language: 'en' as const, timezone: 'UTC' };
const userRu = { telegram_id: 100, language: 'ru' as const, timezone: 'UTC' };

function makeCommandCtx(overrides = {}) {
  return {
    dbUser: user,
    send: mock(() => Promise.resolve()),
    ...overrides,
  };
}

function makeCallbackCtx(overrides = {}) {
  return {
    dbUser: user,
    chatId: 42,
    message: { id: 7 },
    answer: mock(() => Promise.resolve()),
    editText: mock(() => Promise.resolve()),
    scene: {
      enter: mock(() => Promise.resolve()),
    },
    ...overrides,
  };
}

function makeEvent(overrides: Partial<CalendarEvent> = {}) {
  return {
    id: 1,
    user_id: 100,
    title: 'Standup',
    start_at: '2026-03-15T09:00:00Z',
    end_at: '2026-03-15T09:30:00Z',
    timezone: 'UTC',
    description: null,
    location: null,
    category: null,
    all_day: 0,
    recurrence_rule: null,
    recurrence_end_at: null,
    reminder_overrides: null,
    ...overrides,
  };
}

describe('handleEdit', () => {
  test('sends no_events when list is empty', async () => {
    const { handleEdit } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCommandCtx();
    const eventService = { getUpcoming: mock(() => []) };

    await handleEdit(ctx as never, eventService as never);

    expect(ctx.send).toHaveBeenCalledTimes(1);
    const msg = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(msg).toContain('No events');
  });

  test('sends no_events in russian', async () => {
    const { handleEdit } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCommandCtx({ dbUser: userRu });
    const eventService = { getUpcoming: mock(() => []) };

    await handleEdit(ctx as never, eventService as never);

    const msg = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(msg).toContain('Нет событий');
  });

  test('sends event picker when events exist', async () => {
    const { handleEdit } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCommandCtx();
    const events = [makeEvent()];
    const eventService = { getUpcoming: mock(() => events) };

    await handleEdit(ctx as never, eventService as never);

    expect(ctx.send).toHaveBeenCalledTimes(1);
    const args = ctx.send.mock.calls[0] as unknown[];
    expect(args[0]).toContain('edit');
    expect(args[1]).toHaveProperty('reply_markup');
  });

  test('over-fetches by one to detect more pages', async () => {
    const { handleEdit } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCommandCtx();
    const eventService = { getUpcoming: mock(() => []) };

    await handleEdit(ctx as never, eventService as never);

    expect(eventService.getUpcoming).toHaveBeenCalledWith(100, EVENT_PICKER_PAGE_SIZE + 1);
  });

  test('exactly 10 events: no forward pagination button', async () => {
    const { handleEdit } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCommandCtx();
    const events = Array.from({ length: 10 }, (_, i) => makeEvent({ id: i + 1 }));
    const eventService = { getUpcoming: mock(() => events) };

    await handleEdit(ctx as never, eventService as never);

    const opts = (ctx.send.mock.calls[0] as unknown[])[1] as { reply_markup?: unknown };
    const kb = JSON.stringify(opts.reply_markup);
    expect(kb).not.toContain('▶️');
  });

  test('exactly 11 events (one over the page): shows forward pagination button', async () => {
    const { handleEdit } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCommandCtx();
    const events = Array.from({ length: 11 }, (_, i) => makeEvent({ id: i + 1 }));
    const eventService = { getUpcoming: mock(() => events) };

    await handleEdit(ctx as never, eventService as never);

    const opts = (ctx.send.mock.calls[0] as unknown[])[1] as { reply_markup?: unknown };
    const kb = JSON.stringify(opts.reply_markup);
    expect(kb).toContain('▶️');
    expect((kb.match(/"ee:\d+"/g) ?? []).length).toBe(10);
  });

  test('25 events: over-fetch respects the requested limit and renders only the first page', async () => {
    const { handleEdit } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCommandCtx();
    const events = Array.from({ length: 25 }, (_, i) => makeEvent({ id: i + 1 }));
    const getUpcoming = mock((_id: number, limit: number) => events.slice(0, limit));
    const eventService = { getUpcoming };

    await handleEdit(ctx as never, eventService as never);

    expect(getUpcoming).toHaveBeenCalledWith(100, EVENT_PICKER_PAGE_SIZE + 1);
    const opts = (ctx.send.mock.calls[0] as unknown[])[1] as { reply_markup?: unknown };
    const kb = JSON.stringify(opts.reply_markup);
    expect(kb).toContain('▶️');
    expect(kb).not.toContain('◀️');
  });
});

describe('handleEdit group context', () => {
  test('handleEdit in group uses getUpcomingForGroup', async () => {
    const groupOccurrences = [
      {
        event: {
          id: 5,
          title: 'Sprint review',
          start_at: new Date().toISOString(),
          end_at: null,
          recurrence_rule: null,
        },
        occurrence_start: new Date().toISOString(),
        occurrence_end: null,
        is_exception: false,
      },
    ];
    const eventService = {
      getUpcoming: mock(() => []),
      getUpcomingForGroup: mock(() => groupOccurrences),
    };
    const groupRepo = { getTimezone: mock(() => 'Europe/Moscow') };
    let sentOpts: { reply_markup?: unknown } = {};
    const ctx = {
      chat: { type: 'group', id: -100 },
      dbUser: { telegram_id: 1, language: 'ru', timezone: 'UTC' },
      send: mock((_text: string, opts?: { reply_markup?: unknown }) => {
        sentOpts = opts ?? {};
        return Promise.resolve();
      }),
    };
    await handleEdit(ctx as never, eventService as never, groupRepo as never);
    expect(eventService.getUpcomingForGroup).toHaveBeenCalledWith(-100, EVENT_PICKER_MAX_ITEMS + 1);
    expect(eventService.getUpcoming).not.toHaveBeenCalled();
    const kb = JSON.stringify(sentOpts.reply_markup ?? '');
    expect(kb).toContain('5');
    expect(kb).not.toContain(':undefined');
  });

  test('handleEdit in group with no timezone prompts', async () => {
    const groupRepo = { getTimezone: mock(() => null) };
    let sentText = '';
    const ctx = {
      chat: { type: 'group', id: -100 },
      dbUser: { telegram_id: 1, language: 'ru', timezone: 'UTC' },
      send: mock((text: string) => {
        sentText = text;
        return Promise.resolve();
      }),
    };
    await handleEdit(ctx as never, {} as never, groupRepo as never);
    expect(sentText).toContain('таймзону');
  });

  test('handleEdit in private uses getUpcoming', async () => {
    const eventService = {
      getUpcoming: mock(() => []),
      getUpcomingForGroup: mock(() => []),
    };
    const ctx = {
      chat: { type: 'private', id: 1 },
      dbUser: { telegram_id: 1, language: 'ru', timezone: 'UTC' },
      send: mock(() => Promise.resolve()),
    };
    await handleEdit(ctx as never, eventService as never);
    expect(eventService.getUpcoming).toHaveBeenCalled();
    expect(eventService.getUpcomingForGroup).not.toHaveBeenCalled();
  });
});

describe('handleEditCallback', () => {
  test('answers with error when event not found', async () => {
    const { handleEditCallback } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCallbackCtx();
    const eventService = { getEvent: mock(() => null) };

    await handleEditCallback(ctx as never, eventService as never, user as never, 999);

    expect(ctx.answer).toHaveBeenCalledWith({ text: 'Event not found' });
    expect(ctx.editText).not.toHaveBeenCalled();
  });

  test('shows event detail with edit keyboard for non-recurring event', async () => {
    const { handleEditCallback } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCallbackCtx();
    const event = makeEvent();
    const eventService = { getEvent: mock(() => event) };

    await handleEditCallback(ctx as never, eventService as never, user as never, 1);

    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.editText).toHaveBeenCalled();
    const args = ctx.editText.mock.calls[0] as unknown[];
    expect(args[1]).toHaveProperty('parse_mode', 'HTML');
    expect(args[1]).toHaveProperty('reply_markup');
  });

  test('shows recurring edit keyboard for recurring event with occurrenceDate', async () => {
    const { handleEditCallback } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCallbackCtx();
    const event = makeEvent({ recurrence_rule: 'FREQ=WEEKLY' });
    const eventService = { getEvent: mock(() => event) };

    await handleEditCallback(ctx as never, eventService as never, user as never, 1, '2026-03-15');

    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.editText).toHaveBeenCalled();
  });

  test('shows standard edit keyboard for recurring event without occurrenceDate', async () => {
    const { handleEditCallback } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCallbackCtx();
    const event = makeEvent({ recurrence_rule: 'FREQ=DAILY' });
    const eventService = { getEvent: mock(() => event) };

    await handleEditCallback(ctx as never, eventService as never, user as never, 1);

    expect(ctx.editText).toHaveBeenCalled();
    const args = ctx.editText.mock.calls[0] as unknown[];
    expect(args[1]).toHaveProperty('reply_markup');
  });
});

describe('handleEditFieldCallback', () => {
  test('cancels when field is "cancel"', async () => {
    const { handleEditFieldCallback } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCallbackCtx();

    await handleEditFieldCallback(ctx as never, user as never, 1, 'cancel', {} as never);

    expect(ctx.editText).toHaveBeenCalled();
    const msg = (ctx.editText.mock.calls[0] as unknown[])[0] as string;
    expect(msg).toBe('Cancelled.');
  });

  test('cancels in russian', async () => {
    const { handleEditFieldCallback } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCallbackCtx();

    await handleEditFieldCallback(ctx as never, userRu as never, 1, 'cancel', {} as never);

    const msg = (ctx.editText.mock.calls[0] as unknown[])[0] as string;
    expect(msg).toBe('Отменено.');
  });

  test('enters edit_value scene for valid field', async () => {
    const { handleEditFieldCallback } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCallbackCtx();
    const editValueScene = { name: 'edit_value' };

    await handleEditFieldCallback(ctx as never, user as never, 5, 'title', editValueScene as never);

    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.scene.enter).toHaveBeenCalledWith(editValueScene, {
      eventId: 5,
      field: 'title',
      chatId: 42,
      messageId: 7,
    });
  });

  test('returns early without entering scene when message is undefined', async () => {
    const { handleEditFieldCallback } = await import('../../../src/bot/commands/edit.ts');
    const ctx = makeCallbackCtx({ message: undefined });
    const editValueScene = { name: 'edit_value' };

    await handleEditFieldCallback(ctx as never, user as never, 3, 'time', editValueScene as never);

    expect(ctx.scene.enter).not.toHaveBeenCalled();
    expect(ctx.answer).not.toHaveBeenCalled();
  });
});
