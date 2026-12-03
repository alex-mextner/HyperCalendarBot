import { Database } from 'bun:sqlite';
import { describe, expect, mock, test } from 'bun:test';
import { TZDate } from '@date-fns/tz';
import { t } from '../../../../src/config/constants.ts';
import { migrations } from '../../../../src/database/migrations.ts';
import { EventRepository } from '../../../../src/database/repositories/event.repository.ts';
import { UserRepository } from '../../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../../src/database/schema.ts';
import { handleRenderWeekImage } from '../../../../src/services/ai/tool-handlers/render.ts';
import type { AgentContext } from '../../../../src/services/ai/types.ts';
import { EventService } from '../../../../src/services/event/event-service.ts';
import { asEventService } from '../../../fixtures/doubles.ts';
import { makeImageDelivery } from '../../../fixtures/image-delivery.ts';
import { png } from '../../../fixtures/png.ts';

const meta = (lang: 'ru' | 'en') => t(lang).aiTools.meta;

function makeCtx(
  overrides: Omit<Partial<AgentContext>, 'user'> & { user?: Partial<AgentContext['user']> } = {},
): AgentContext {
  const { user: userOverrides, ...rest } = overrides;
  return {
    user: { telegram_id: 1, language: 'ru', timezone: 'Europe/Moscow', ...userOverrides },
    chatId: 1,
    isGroup: false,
    sender: {
      sendPhoto: mock(() => Promise.resolve({ message_id: 42 })),
      sendMessage: mock(() => Promise.resolve({ message_id: 1 })),
    },
    imageDelivery: makeImageDelivery(() => Promise.resolve(png())).delivery,
    eventService: {
      getEventsForWeek: mock(() => []),
      getEventsForWeekForGroup: mock(() => []),
    },
    userRepo: {} as never,
    holidayService: {} as never,
    ...rest,
  } as Partial<AgentContext> as AgentContext;
}

describe('handleRenderWeekImage', () => {
  test('returns success once the picture is queued', async () => {
    const ctx = makeCtx();
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-04-07' });
    expect(result.success).toBe(true);
    expect(result.output).toBeTruthy();
  });

  test('the reply names the dates of the week shown', async () => {
    const ctx = makeCtx();
    // 2026-04-06 is Monday
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-04-06' });
    expect(result.output).toBe(meta('ru').weekImageQueued('6–12 апреля 2026'));
    const english = makeCtx({ user: { telegram_id: 1, language: 'en', timezone: 'Europe/Moscow' } });
    const inEnglish = await handleRenderWeekImage(english, { week_start: '2026-04-06' });
    expect(inEnglish.output).toBe(meta('en').weekImageQueued('April 6–12, 2026'));
  });

  test('the photo is sent by the background delivery, after the handler returned', async () => {
    const sendPhoto = mock(() => Promise.resolve({ message_id: 42 }));
    const ctx = makeCtx({
      sender: {
        sendPhoto,
        sendMessage: mock(() => Promise.resolve({ message_id: 1 })),
      } as never,
    });
    await handleRenderWeekImage(ctx, { week_start: '2026-04-07' });
    expect(sendPhoto).not.toHaveBeenCalled();
    await ctx.imageDelivery!.whenIdle();
    expect(sendPhoto).toHaveBeenCalledTimes(1);
  });

  test('agentHint instructs the model not to retry', async () => {
    const ctx = makeCtx();
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-04-07' });
    expect(result.agentHint).toBeDefined();
    expect(result.agentHint!).toContain('Do NOT call render_week_image again');
    expect(result.agentHint!).toContain('do NOT say the picture was sent or attached');
  });

  test('fails when image delivery is missing', async () => {
    const ctx = makeCtx({ imageDelivery: undefined });
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-04-07' });
    expect(result.success).toBe(false);
  });

  test('fails when sendPhoto missing', async () => {
    const ctx = makeCtx({ sender: {} as never });
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-04-07' });
    expect(result.success).toBe(false);
  });

  test('fails when group scope but no groupChatId', async () => {
    const ctx = makeCtx({ groupChatId: undefined, isGroup: false });
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-04-07', scope: 'group' });
    expect(result.success).toBe(false);
  });

  test('reads the group week using the normalized local Monday and timezone', async () => {
    const getEventsForWeek = mock(() => []);
    const getEventsForWeekForGroup = mock(() => []);
    const ctx = makeCtx({
      isGroup: true,
      groupChatId: -100,
      eventService: asEventService({ getEventsForWeek, getEventsForWeekForGroup }),
    });
    await handleRenderWeekImage(ctx, { week_start: '2026-04-07', scope: 'group' });
    expect(getEventsForWeekForGroup).toHaveBeenCalledWith(
      -100,
      new TZDate(2026, 3, 6, 12, 'Europe/Moscow'),
      'Europe/Moscow',
    );
    expect(getEventsForWeek).not.toHaveBeenCalled();
  });

  test('a render failure is not a failed tool call: the user gets one note', async () => {
    const ctx = makeCtx({
      imageDelivery: makeImageDelivery(() => Promise.reject(new Error('playwright down'))).delivery,
    });
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-04-07' });
    expect(result.success).toBe(true);
    await ctx.imageDelivery!.whenIdle();
    expect(ctx.sender!.sendMessage).toHaveBeenCalledTimes(1);
    expect(ctx.sender!.sendPhoto).not.toHaveBeenCalled();
  });

  test('normalizes non-Monday week_start to Monday of same week', async () => {
    // 2026-04-28 is Tuesday; Monday of that week is 2026-04-27
    const ctx = makeCtx();
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-04-28' });
    expect(result.success).toBe(true);
    expect(result.output).toContain('27 апреля – 3 мая 2026');
  });

  test('normalizes Sunday week_start in UTC+13 zone to the same week Monday, not next week', async () => {
    // 2026-01-04 is a Sunday. Anchoring the parse at UTC noon before converting to the user's
    // timezone shifts the local calendar day forward past midnight in Pacific/Auckland (UTC+13),
    // turning the Sunday input into local Monday and resolving to the WRONG (next) week's Monday.
    // The correct Monday for the week containing 2026-01-04 is 2025-12-29.
    const ctx = makeCtx({ user: { telegram_id: 1, language: 'ru', timezone: 'Pacific/Auckland' } });
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-01-04' });
    expect(result.success).toBe(true);
    expect(result.output).toContain('29 декабря 2025 – 4 января 2026');
  });

  test('rejects a malformed week_start with an empty date segment', async () => {
    // "2026--04" split on '-' used to yield an empty month segment; Number('') is 0, which
    // Number.isFinite(0) accepted, silently rendering the wrong week instead of failing.
    const ctx = makeCtx();
    const result = await handleRenderWeekImage(ctx, { week_start: '2026--04' });
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });

  test('rejects a week_start with an out-of-range month', async () => {
    // Month 13 used to silently roll over into January of the next year instead of failing.
    const ctx = makeCtx();
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-13-01' });
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });

  test('rejects a week_start with a day that overflows its month', async () => {
    // February never has 30 days; it used to silently roll over into March.
    const ctx = makeCtx();
    const result = await handleRenderWeekImage(ctx, { week_start: '2026-02-30' });
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });

  test('renders overlapping events within the timezone-local Monday-to-Monday week', async () => {
    // Moscow Monday midnight is Sunday 21:00 UTC; the following Monday is excluded.
    const db = new Database(':memory:');
    try {
      runMigrations(db, migrations);
      new UserRepository(db).create({ telegram_id: 1, timezone: 'Europe/Moscow' });
      const eventService = new EventService({ eventRepo: new EventRepository(db) });
      for (const [title, start_at, end_at] of [
        ['Ended at Monday', '2026-04-26T20:00:00Z', '2026-04-26T21:00:00Z'],
        ['Overnight', '2026-04-26T20:30:00Z', '2026-04-26T21:30:00Z'],
        ['Monday early', '2026-04-26T21:30:00Z', '2026-04-26T22:00:00Z'],
        ['Sunday late', '2026-05-03T20:00:00Z', '2026-05-03T21:00:00Z'],
        ['Next Monday', '2026-05-03T21:00:00Z', '2026-05-03T22:00:00Z'],
      ] as const) {
        eventService.createEvent({ user_id: 1, title, start_at, end_at, timezone: 'Europe/Moscow' });
      }
      const { delivery, renderer } = makeImageDelivery();
      const ctx = makeCtx({ eventService, imageDelivery: delivery });
      const result = await handleRenderWeekImage(ctx, { week_start: '2026-04-27' });
      await delivery.whenIdle();

      expect(result.success).toBe(true);
      const job = renderer.renderDirect.mock.calls[0]?.[0];
      if (job?.type !== 'weekly-overview') throw new Error('Expected a weekly overview render job');
      expect(job.data.days).toHaveLength(7);
      expect(job.data.days[0]?.events.map((event) => event.title)).toEqual(['Overnight', 'Monday early']);
      expect(job.data.days[6]?.events.map((event) => event.title)).toEqual(['Sunday late']);
      expect(job.data.days.flatMap((day) => day.events.map((event) => event.title))).toEqual([
        'Overnight',
        'Monday early',
        'Sunday late',
      ]);
      expect(ctx.sender!.sendPhoto).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });
});
