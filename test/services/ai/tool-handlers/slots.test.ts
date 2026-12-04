import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { t } from '../../../../src/config/constants.ts';
import { migrations } from '../../../../src/database/migrations.ts';
import { CalendarProposalRepository } from '../../../../src/database/repositories/calendar-proposal.repository.ts';
import { ChatHistoryRepository } from '../../../../src/database/repositories/chat-history.repository.ts';
import { EventRepository } from '../../../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../../../src/database/repositories/event-reminder.repository.ts';
import { HolidayRepository } from '../../../../src/database/repositories/holiday.repository.ts';
import { SecretaryRepository } from '../../../../src/database/repositories/secretary.repository.ts';
import { UserRepository } from '../../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../../src/database/schema.ts';
import { shouldValidateResponse, validateResponse } from '../../../../src/services/ai/response-validator.ts';
import { handleGetFreeSlots } from '../../../../src/services/ai/tool-handlers/slots.ts';
import type { AgentContext } from '../../../../src/services/ai/types.ts';
import { EventService } from '../../../../src/services/event/event-service.ts';
import { HolidayService } from '../../../../src/services/holiday/holiday-service.ts';
import { formatDateHeader } from '../../../../src/utils/date.ts';

function createTestDb() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db, migrations);
  return db;
}

describe('handleGetFreeSlots', () => {
  let ctx: AgentContext;
  let eventRepo: EventRepository;
  let secretaryRepo: SecretaryRepository;
  const USER_ID = 123;

  beforeEach(() => {
    const db = createTestDb();
    const userRepo = new UserRepository(db);
    eventRepo = new EventRepository(db);
    secretaryRepo = new SecretaryRepository(db);
    const eventReminderRepo = new EventReminderRepository(db);
    const chatHistoryRepo = new ChatHistoryRepository(db);
    const holidayRepo = new HolidayRepository(db);
    userRepo.create({ telegram_id: USER_ID, timezone: 'UTC' });
    const eventService = new EventService({ eventRepo });
    const holidayService = new HolidayService(holidayRepo);
    ctx = {
      user: userRepo.findByTelegramId(USER_ID)!,
      chatId: USER_ID,
      messageText: '',
      isGroup: false,
      eventService,
      holidayService,
      chatHistory: chatHistoryRepo,
      userRepo,
      eventReminderRepo,
      conversationLogger: null as never,
      secretary: {
        secretaryRepo,
        calendarProposalRepo: new CalendarProposalRepository(db),
        secretaryForLine: undefined,
      },
    };
  });

  test('returns free slots for a day with events', () => {
    ctx.eventService.createEvent({
      user_id: USER_ID,
      title: 'Morning',
      start_at: '2026-03-15T09:00:00Z',
      end_at: '2026-03-15T10:00:00Z',
      timezone: 'UTC',
    });
    const result = handleGetFreeSlots(ctx, { date: '2026-03-15T00:00:00Z' });
    expect(result.success).toBe(true);
    expect(result.output).toContain('Free slots');
  });

  test('returns full day as free when no events', () => {
    const result = handleGetFreeSlots(ctx, { date: '2026-03-15T00:00:00Z' });
    expect(result.success).toBe(true);
    expect(result.output).toBeDefined();
  });

  describe('date parsing and structured slots', () => {
    function inTimezone(timezone: string): AgentContext {
      return { ...ctx, user: { ...ctx.user, timezone } };
    }

    test('a date-only value is the local calendar day west of UTC', () => {
      const result = handleGetFreeSlots(inTimezone('America/New_York'), { date: '2026-03-15' });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({
        slots: [{ start: '2026-03-15T04:00:00.000Z', end: '2026-03-16T03:59:59.999Z', durationMinutes: 1440 }],
      });
    });

    test.each(['garbage', '2026-02-30', '2026-13-01', ''])('rejects malformed date %p without throwing', (date) => {
      const result = handleGetFreeSlots(ctx, { date });
      expect(result.success).toBe(false);
      expect(result.mutationState).toBe('not_applied');
      expect(result.error).toBeDefined();
    });

    test('an empty result still carries structured slots', () => {
      ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Holiday',
        start_at: '2026-03-15',
        timezone: 'UTC',
        all_day: true,
      });
      const result = handleGetFreeSlots(ctx, { date: '2026-03-15' });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ slots: [] });
      expect(result.output).toContain('No free slots');
    });

    test('an event without an end is not reported as free', () => {
      ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Call',
        start_at: '2026-03-15T10:00:00Z',
        timezone: 'UTC',
      });
      const result = handleGetFreeSlots(ctx, { date: '2026-03-15' });
      expect(result.data).toEqual({
        slots: [
          { start: '2026-03-15T00:00:00.000Z', end: '2026-03-15T10:00:00.000Z', durationMinutes: 600 },
          { start: '2026-03-15T10:30:00.000Z', end: '2026-03-15T23:59:59.999Z', durationMinutes: 810 },
        ],
      });
    });

    test('output shows local hours, not raw UTC instants', () => {
      ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Lunch',
        start_at: '2026-06-10T10:00:00Z',
        end_at: '2026-06-10T11:00:00Z',
        timezone: 'UTC',
      });
      const result = handleGetFreeSlots(inTimezone('Europe/Belgrade'), { date: '2026-06-10' });
      expect(result.output).toContain('00:00–12:00');
      expect(result.output).toContain('13:00–23:59');
      expect(result.output).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    });
  });

  describe('group scope', () => {
    const GROUP_CHAT_ID = -100999;

    function makeGroupCtx(): AgentContext {
      return {
        ...ctx,
        isGroup: true,
        groupChatId: GROUP_CHAT_ID,
        chatId: GROUP_CHAT_ID,
      };
    }

    test('returns free slots for group calendar with scope=group', () => {
      ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Group Morning',
        start_at: '2026-03-15T09:00:00Z',
        end_at: '2026-03-15T10:00:00Z',
        timezone: 'UTC',
        owner_type: 'group',
        group_id: GROUP_CHAT_ID,
        created_by: USER_ID,
      });
      const gCtx = makeGroupCtx();
      const result = handleGetFreeSlots(gCtx, { date: '2026-03-15T00:00:00Z', scope: 'group' });
      expect(result.success).toBe(true);
      expect(result.output).toContain('Free slots');
    });

    test('scope defaults to group when isGroup=true', () => {
      // Personal event should not affect group free slots
      ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Personal All Day',
        start_at: '2026-03-15T00:00:00Z',
        end_at: '2026-03-15T23:59:59Z',
        timezone: 'UTC',
      });
      const gCtx = makeGroupCtx();
      const result = handleGetFreeSlots(gCtx, { date: '2026-03-15T00:00:00Z' });
      expect(result.success).toBe(true);
      // Group has no events, so full day free
      expect(result.output).toContain('Free slots');
    });

    test('group scope ignores personal events', () => {
      ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Personal Blocker',
        start_at: '2026-03-15T09:00:00Z',
        end_at: '2026-03-15T17:00:00Z',
        timezone: 'UTC',
      });
      ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Group Short',
        start_at: '2026-03-15T10:00:00Z',
        end_at: '2026-03-15T11:00:00Z',
        timezone: 'UTC',
        owner_type: 'group',
        group_id: GROUP_CHAT_ID,
        created_by: USER_ID,
      });
      const gCtx = makeGroupCtx();
      const result = handleGetFreeSlots(gCtx, { date: '2026-03-15T00:00:00Z', scope: 'group' });
      expect(result.success).toBe(true);
      // Group only has 1h busy, so there should be free slots before and after
      expect(result.output).toContain('Free slots');
    });
  });

  describe('unreadable availability', () => {
    const GROUP = -100999;

    const OWNER = 456;

    function createDelegation(status: 'active' | 'pending'): void {
      ctx.userRepo.create({ telegram_id: OWNER, first_name: 'PRIVATE_OWNER_NAME', timezone: 'UTC' });
      const record = secretaryRepo.upsert({ owner_id: OWNER, secretary_id: USER_ID, permission: 'read' });
      if (status === 'active') secretaryRepo.updateStatus(record.id, 'active');
    }

    function addUnreadableEvent(userId: number, scope: 'personal' | 'group'): void {
      const template = ctx.eventService.createEvent({
        user_id: userId,
        title: 'Legacy recurring event',
        start_at: '2026-12-02T09:00:00Z',
        timezone: 'UTC',
        recurrence_rule: 'FREQ=WEEKLY;COUNT=1',
        ...(scope === 'group' ? { owner_type: 'group' as const, group_id: GROUP } : {}),
      });
      // Model an existing corrupt row directly; do not require the write API to keep accepting invalid origins.
      eventRepo.createException(template.id, {
        user_id: userId,
        title: 'LEGACY_EXCEPTION_TITLE',
        description: 'LEGACY_EXCEPTION_DESCRIPTION',
        start_at: 'not-a-date',
        original_start_at: 'not-a-date',
        timezone: 'UTC',
      });
    }

    test.each([
      ['personal', 'en', 'personal calendar'],
      ['personal', 'ru', 'личном календаре'],
      ['group', 'en', 'group calendar'],
      ['group', 'ru', 'групповом календаре'],
      ['delegated', 'en', 'selected calendar'],
      ['delegated', 'ru', 'выбранном календаре'],
    ] as const)('reports persisted %s availability as unavailable in %s', async (scope, language, calendarLabel) => {
      if (scope === 'delegated') createDelegation('active');
      const readScope = scope === 'group' ? 'group' : 'personal';
      addUnreadableEvent(scope === 'delegated' ? OWNER : USER_ID, readScope);
      const context = {
        ...ctx,
        user: { ...ctx.user, language },
        ...(scope === 'group' ? { isGroup: true, groupChatId: GROUP, chatId: GROUP } : {}),
      };
      const input = {
        date: '2027-06-01',
        scope: readScope,
        ...(scope === 'delegated' ? { owner_id: OWNER } : {}),
      } satisfies Parameters<typeof handleGetFreeSlots>[1];

      const result = handleGetFreeSlots(context, input);

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('AVAILABILITY_UNAVAILABLE');
      expect(result.error).toContain(language === 'ru' ? 'Не могу надёжно' : 'Cannot reliably');
      const dateLabel = formatDateHeader('2027-06-01T00:00:00.000Z', context.user.timezone, language);
      expect(result.error).toBe(t(language).aiTools.slots.unavailable(dateLabel, scope));
      expect(result.error).toContain(dateLabel);
      expect(result.error).toContain(calendarLabel);
      expect(result.error).toMatch(language === 'ru' ? /администратор/ : /administrator/);
      expect(result.mutationState).toBe('not_applied');
      expect(result.data).toBeUndefined();
      expect(result.output).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('LEGACY_EXCEPTION_TITLE');
      expect(JSON.stringify(result)).not.toContain('LEGACY_EXCEPTION_DESCRIPTION');
      expect(JSON.stringify(result)).not.toContain('not-a-date');
      expect(JSON.stringify(result)).not.toContain('PRIVATE_OWNER_NAME');
      expect(JSON.stringify(result)).not.toContain(String(OWNER));

      if (!result.error) throw new Error('Expected an availability diagnostic');
      // The agent records failed tool evidence, then validates the final prose against the same read.
      const evidence = {
        userMessage:
          language === 'ru' ? `Какое время доступно ${dateLabel}?` : `What time is available on ${dateLabel}?`,
        timezone: context.user.timezone,
        response: result.error,
        tools: [{ name: 'get_free_slots', input, success: result.success, output: result.output, data: result.data }],
      };
      const unsupportedClaim = {
        ...evidence,
        response: language === 'ru' ? 'Весь день свободный.' : 'You are free all day.',
      };
      expect(shouldValidateResponse(unsupportedClaim)).toBe(true);
      expect(
        await validateResponse({ ...unsupportedClaim, userProfile: '' }, undefined, { canAskModel: false }),
      ).toEqual({
        verdict: 'rejected',
        reason: 'Claimed the complete/empty schedule without a successful schedule read',
      });
      // A date-scoped diagnostic must not be misread as an assertion that the calendar is empty.
      expect(await validateResponse({ ...evidence, userProfile: '' }, undefined, { canAskModel: false })).toEqual({
        verdict: 'unavailable',
        cause: 'budget_expired',
      });
    });

    test('denies a pending secretary before revealing the delegated calendar diagnostic', () => {
      createDelegation('pending');
      addUnreadableEvent(OWNER, 'personal');

      expect(handleGetFreeSlots(ctx, { date: '2027-06-01', owner_id: OWNER })).toEqual({
        success: false,
        error: 'SECRETARY_ACCESS_DENIED',
      });
    });

    test('keeps group scope when an authorized owner_id accompanies the group read', () => {
      createDelegation('active');
      addUnreadableEvent(USER_ID, 'group');
      const context = { ...ctx, isGroup: true, groupChatId: GROUP, chatId: GROUP };
      const dateLabel = formatDateHeader('2027-06-01T00:00:00.000Z', context.user.timezone, context.user.language);

      const result = handleGetFreeSlots(context, { date: '2027-06-01', scope: 'group', owner_id: OWNER });

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('AVAILABILITY_UNAVAILABLE');
      expect(result.error).toBe(t(context.user.language).aiTools.slots.unavailable(dateLabel, 'group'));
      expect(result.error).toContain('group calendar');
      expect(result.error).not.toContain('selected calendar');
      expect(JSON.stringify(result)).not.toContain('PRIVATE_OWNER_NAME');
      expect(JSON.stringify(result)).not.toContain(String(OWNER));
    });

    test.each(['personal', 'group'] as const)('preserves unrelated %s service failures', (scope) => {
      const failure = new Error('Unexpected database read failure');
      Object.assign(ctx.eventService, {
        getFreeSlots() {
          throw failure;
        },
        getFreeSlotsForGroup() {
          throw failure;
        },
      });
      const context = scope === 'group' ? { ...ctx, isGroup: true, groupChatId: GROUP, chatId: GROUP } : ctx;

      expect(() => handleGetFreeSlots(context, { date: '2027-06-01', scope })).toThrow(failure);
    });
  });
});
