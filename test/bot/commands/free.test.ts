import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';

import type { BotCommandContext } from '../../../src/bot/types.ts';
import type { GroupChatRepository } from '../../../src/database/repositories/group-chat.repository.ts';
import type { EventService } from '../../../src/services/event/event-service.ts';

const user = { telegram_id: 100, language: 'en' as const, timezone: 'UTC' };
const userRu = { telegram_id: 100, language: 'ru' as const, timezone: 'UTC' };

function makeCtx(overrides = {}) {
  return {
    dbUser: user,
    args: '',
    send: mock(() => Promise.resolve()),
    ...overrides,
  };
}

function makeFreeCallArgs(
  ctx: ReturnType<typeof makeCtx>,
  eventService: Partial<EventService>,
  groupRepo: Partial<GroupChatRepository>,
): [BotCommandContext, EventService, undefined, GroupChatRepository] {
  return [
    ctx as unknown as BotCommandContext,
    eventService as unknown as EventService,
    undefined,
    groupRepo as unknown as GroupChatRepository,
  ];
}

function makeSlot(start: string, end: string, durationMinutes: number) {
  return { start, end, durationMinutes };
}

describe('handleFree', () => {
  test('sends free slots for today when no args', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx();
    const svc = {
      getFreeSlots: mock(() => [makeSlot('2026-03-18T09:00:00Z', '2026-03-18T12:00:00Z', 180)]),
    };

    await handleFree(ctx as never, svc as never);

    expect(ctx.send).toHaveBeenCalledTimes(1);
    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('Free slots');
    expect(text).toContain('3h');
  });

  test('sends "full day busy" when no free slots', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx();
    const svc = { getFreeSlots: mock(() => []) };

    await handleFree(ctx as never, svc as never);

    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('Full day busy');
  });

  test('sends russian busy message', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx({ dbUser: userRu });
    const svc = { getFreeSlots: mock(() => []) };

    await handleFree(ctx as never, svc as never);

    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('Весь день занят');
  });

  test('formats duration with hours and minutes', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx();
    const svc = {
      getFreeSlots: mock(() => [makeSlot('2026-03-18T09:00:00Z', '2026-03-18T10:30:00Z', 90)]),
    };

    await handleFree(ctx as never, svc as never);

    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('1h30m');
  });

  test('formats duration with minutes only', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx();
    const svc = {
      getFreeSlots: mock(() => [makeSlot('2026-03-18T09:00:00Z', '2026-03-18T09:45:00Z', 45)]),
    };

    await handleFree(ctx as never, svc as never);

    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('45m');
  });

  test('returns day off message when holidayService marks the day as off', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx();
    const svc = { getFreeSlots: mock(() => []) };
    const holidayService = {
      isDayOff: mock(() => true),
    };

    await handleFree(ctx as never, svc as never, holidayService as never);

    expect(svc.getFreeSlots).not.toHaveBeenCalled();
    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('Day off');
  });

  test('does not return day off message when holidayService says false', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx();
    const svc = { getFreeSlots: mock(() => [makeSlot('2026-03-18T09:00:00Z', '2026-03-18T17:00:00Z', 480)]) };
    const holidayService = {
      isDayOff: mock(() => false),
    };

    await handleFree(ctx as never, svc as never, holidayService as never);

    expect(svc.getFreeSlots).toHaveBeenCalledTimes(1);
    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('Free slots');
  });

  test('parses date from args and uses it', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx({ args: '2026-04-01' });
    const svc = { getFreeSlots: mock(() => []) };

    await handleFree(ctx as never, svc as never);

    expect(svc.getFreeSlots).toHaveBeenCalledTimes(1);
    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('Full day busy');
  });

  test('in group with timezone calls getFreeSlotsForGroup', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx({ chat: { type: 'group', id: -200 } });
    const svc = {
      getFreeSlots: mock(() => []),
      getFreeSlotsForGroup: mock(() => [makeSlot('2026-03-18T09:00:00Z', '2026-03-18T17:00:00Z', 480)]),
    };
    const groupRepo = { getTimezone: mock(() => 'Europe/Moscow') };

    await handleFree(ctx as never, svc as never, undefined, groupRepo as never);

    expect(svc.getFreeSlotsForGroup).toHaveBeenCalledWith(-200, expect.any(Date), 'Europe/Moscow');
    expect(svc.getFreeSlots).not.toHaveBeenCalled();
  });

  test('in group without timezone prompts to set timezone', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx({ chat: { type: 'group', id: -200 } });
    const svc = {
      getFreeSlots: mock(() => []),
      getFreeSlotsForGroup: mock(() => []),
    };
    const groupRepo = { getTimezone: mock(() => null) };

    await handleFree(ctx as never, svc as never, undefined, groupRepo as never);

    expect(svc.getFreeSlotsForGroup).not.toHaveBeenCalled();
    expect(svc.getFreeSlots).not.toHaveBeenCalled();
    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('/settings');
  });

  test('in group with no free slots sends busy message', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx({ chat: { type: 'group', id: -200 } });
    const svc = {
      getFreeSlots: mock(() => []),
      getFreeSlotsForGroup: mock(() => []),
    };
    const groupRepo = { getTimezone: mock(() => 'UTC') };

    await handleFree(ctx as never, svc as never, undefined, groupRepo as never);

    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('Full day busy');
  });

  test('in group with date arg parses the date', async () => {
    const { handleFree } = await import('../../../src/bot/commands/free.ts');
    const ctx = makeCtx({ chat: { type: 'group', id: -200 }, args: '2026-04-01' });
    const svc = {
      getFreeSlots: mock(() => []),
      getFreeSlotsForGroup: mock(() => []),
    };
    const groupRepo = { getTimezone: mock(() => 'UTC') };

    await handleFree(ctx as never, svc as never, undefined, groupRepo as never);

    expect(svc.getFreeSlotsForGroup).toHaveBeenCalledTimes(1);
    const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
    expect(text).toContain('Full day busy');
  });

  describe('unreadable availability', () => {
    beforeEach(() => {
      setSystemTime(new Date('2026-12-01T00:00:00Z'));
    });

    afterEach(() => {
      setSystemTime();
    });

    test.each([
      ['personal', 'en', 'Cannot reliably determine free time'],
      ['personal', 'ru', 'Не могу надёжно определить свободное время'],
      ['group', 'en', 'Cannot reliably determine free time'],
      ['group', 'ru', 'Не могу надёжно определить свободное время'],
    ] as const)('reports %s availability as unavailable in %s', async (scope, language, expected) => {
      const { handleFree } = await import('../../../src/bot/commands/free.ts');
      const { AvailabilityUnavailableError } = await import('../../../src/services/event/event-service.ts');
      const ctx = makeCtx({
        dbUser: { ...user, language, timezone: 'Europe/Belgrade' },
        args: language === 'ru' ? '2 декабря' : 'dec 2',
        ...(scope === 'group' ? { chat: { type: 'group', id: -200 } } : {}),
      });
      const fail = () => {
        throw new AvailabilityUnavailableError();
      };
      const svc = { getFreeSlots: mock(fail), getFreeSlotsForGroup: mock(fail) };
      const groupRepo = { getTimezone: mock(() => 'Pacific/Kiritimati') };

      await handleFree(...makeFreeCallArgs(ctx, svc, groupRepo));

      expect(ctx.send).toHaveBeenCalledTimes(1);
      const text = (ctx.send.mock.calls[0] as unknown[])[0] as string;
      expect(text).toContain(expected);
      expect(text).toContain(language === 'ru' ? 'декабря 2' : 'December 2');
      expect(text).toContain(
        language === 'ru'
          ? scope === 'group'
            ? 'групповом календаре'
            : 'личном календаре'
          : scope === 'group'
            ? 'group calendar'
            : 'personal calendar',
      );
      expect(text).toContain(language === 'ru' ? 'администратору бота' : 'bot administrator');
      expect(text).toContain(language === 'ru' ? 'сохранённые даты событий' : 'stored event dates');
      expect(text).not.toMatch(/\byour\b|тво[её]м|not-a-date/);
      expect(text).not.toMatch(/Full day busy|Весь день занят/);
      expect(scope === 'group' ? svc.getFreeSlotsForGroup : svc.getFreeSlots).toHaveBeenCalledTimes(1);
    });

    test.each(['personal', 'group'] as const)('preserves unrelated %s service failures', async (scope) => {
      const { handleFree } = await import('../../../src/bot/commands/free.ts');
      const ctx = makeCtx(scope === 'group' ? { chat: { type: 'group', id: -200 } } : {});
      const failure = new Error('Unexpected database read failure');
      const fail = () => {
        throw failure;
      };
      const svc = { getFreeSlots: mock(fail), getFreeSlotsForGroup: mock(fail) };
      const groupRepo = { getTimezone: mock(() => 'UTC') };

      await expect(handleFree(...makeFreeCallArgs(ctx, svc, groupRepo))).rejects.toBe(failure);
      expect(ctx.send).not.toHaveBeenCalled();
    });
  });
});
