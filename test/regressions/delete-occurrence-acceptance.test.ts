import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { ActionLogRepository } from '../../src/database/repositories/action-log.repository.ts';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import type { CalendarEvent } from '../../src/database/types.ts';
import {
  approveDeletes,
  consumeDeleteApproval,
  issueDeleteConfirmation,
  takeDeleteConfirmation,
} from '../../src/services/ai/delete-confirmation.ts';
import { _resetToolThrottleForTest, executeTool, WRITE_TOOLS } from '../../src/services/ai/tool-executor.ts';
import { WriteOutcomes } from '../../src/services/ai/write-outcomes.ts';
import { receiptView } from '../../src/services/ai/write-receipt.ts';
import { createEventToolFixture, type EventToolFixture } from '../services/ai/tool-handlers/events-fixtures.ts';

const ACTOR_ID = 71035;
const DAY_MS = 24 * 60 * 60_000;

describe('delete_event recurrence acceptance through the real executor', () => {
  let fixture: EventToolFixture;
  let repo: EventRepository;
  let series: CalendarEvent;
  let other: CalendarEvent;
  let monday: string;
  let nonmemberTuesday: string;
  let rangeEnd: string;

  beforeEach(() => {
    setSystemTime(new Date('2026-11-23T08:00:00.000Z'));
    _resetToolThrottleForTest();
    fixture = createEventToolFixture();
    fixture.ctx.userRepo.create({ telegram_id: ACTOR_ID, timezone: 'Europe/Belgrade', language: 'en' });
    fixture.ctx.user = fixture.ctx.userRepo.findByTelegramId(ACTOR_ID)!;
    fixture.ctx.chatId = ACTOR_ID;
    fixture.ctx.actionLogRepo = new ActionLogRepository(fixture.db);
    repo = new EventRepository(fixture.db);
    monday = new Date(Date.now() + 150 * 60_000).toISOString();
    nonmemberTuesday = new Date(Date.parse(monday) + DAY_MS).toISOString();
    rangeEnd = new Date(Date.parse(monday) + 10 * DAY_MS).toISOString();
    series = fixture.ctx.eventService.createEvent({
      user_id: ACTOR_ID,
      title: 'Synthetic Monday Wednesday series',
      start_at: monday,
      end_at: new Date(Date.parse(monday) + 60 * 60_000).toISOString(),
      timezone: 'Europe/Belgrade',
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
    });
    other = fixture.ctx.eventService.createEvent({
      user_id: ACTOR_ID,
      title: 'Synthetic unrelated lesson',
      start_at: nonmemberTuesday,
      timezone: 'Europe/Belgrade',
    });
  });

  afterEach(() => {
    consumeDeleteApproval(ACTOR_ID, fixture.ctx.chatId, series.id);
    fixture.db.close();
    setSystemTime();
  });

  function visible() {
    return fixture.ctx.eventService.getEventsInRange(ACTOR_ID, monday, rangeEnd);
  }

  function approveWholeSeries() {
    const target = {
      eventId: series.id,
      scope: 'personal' as const,
      title: series.title,
      startAt: series.start_at,
      endAt: series.end_at,
      allDay: false,
      recurring: true,
      past: false,
    };
    const token = issueDeleteConfirmation(ACTOR_ID, fixture.ctx.chatId, [target]);
    expect(takeDeleteConfirmation(token, ACTOR_ID + 1, fixture.ctx.chatId)).toBeNull();
    expect(takeDeleteConfirmation(token, ACTOR_ID, fixture.ctx.chatId + 1)).toBeNull();
    const selected = takeDeleteConfirmation(token, ACTOR_ID, fixture.ctx.chatId);
    expect(selected).toEqual([target]);
    expect(takeDeleteConfirmation(token, ACTOR_ID, fixture.ctx.chatId)).toBeNull();
    if (!selected) throw new Error('The owner could not confirm the synthetic series');
    approveDeletes(
      ACTOR_ID,
      fixture.ctx.chatId,
      selected.map((item) => item.eventId),
    );
  }

  test('a nonmember delete_event occurrence returns an error and no success receipt or calendar mutation', async () => {
    const before = visible();
    const beforeRows = fixture.db.query<CalendarEvent, []>('SELECT * FROM events ORDER BY id').all();
    // Even a genuine series approval cannot turn an explicit invalid occurrence into a series delete.
    approveWholeSeries();
    const input = { event_id: series.id, scope: 'personal', occurrence_start_at: nonmemberTuesday };
    const result = await executeTool(fixture.ctx, 'delete_event', input);
    expect(result).toMatchObject({
      success: false,
      disposition: 'failed',
      mutationState: 'not_applied',
      error: expect.stringMatching(/^OCCURRENCE_NOT_FOUND:/),
    });
    expect(result.effect).toBeUndefined();
    expect(result.output).toBeUndefined();
    expect(fixture.db.query<CalendarEvent, []>('SELECT * FROM events ORDER BY id').all()).toEqual(beforeRows);
    expect(visible()).toEqual(before);
    expect(repo.getExceptions(series.id)).toEqual([]);
    expect(fixture.ctx.actionLogRepo?.query({ action_name: 'delete_event', user_id: ACTOR_ID })).toEqual([
      expect.objectContaining({ target_event_id: series.id, success: 0, result_summary: result.error }),
    ]);
    const outcomes = new WriteOutcomes(WRITE_TOOLS);
    outcomes.record('delete_event', input, result);
    expect(outcomes.mayHaveMutated).toBe(false);
    const receipt = outcomes.summary(receiptView(fixture.ctx));
    expect(receipt).toMatch(/^Not deleted:/m);
    expect(receipt).not.toMatch(/^Deleted:/m);
    expect(consumeDeleteApproval(ACTOR_ID, fixture.ctx.chatId, series.id)).toBe(true);
  });

  test('an explicitly approved whole-series delete uses no occurrence identity and cannot delete another target or chat', async () => {
    const before = visible();
    const input = { event_id: series.id, scope: 'personal' };
    const unconfirmed = await executeTool(fixture.ctx, 'delete_event', input);
    expect(unconfirmed).toMatchObject({ success: false, disposition: 'failed', mutationState: 'not_applied' });
    expect(visible()).toEqual(before);
    approveWholeSeries();
    const wrongChat = await executeTool({ ...fixture.ctx, chatId: fixture.ctx.chatId + 1 }, 'delete_event', input);
    expect(wrongChat).toMatchObject({ success: false, mutationState: 'not_applied' });
    const wrongTarget = await executeTool(fixture.ctx, 'delete_event', { event_id: other.id, scope: 'personal' });
    expect(wrongTarget).toMatchObject({ success: false, mutationState: 'not_applied' });
    expect(visible()).toEqual(before);
    const result = await executeTool(fixture.ctx, 'delete_event', input);
    expect(result).toMatchObject({
      success: true,
      disposition: 'executed',
      mutationState: 'confirmed',
      effect: { kind: 'event_deleted' },
      data: { id: series.id },
    });
    expect(repo.findById(series.id, ACTOR_ID)).toBeNull();
    expect(repo.findById(other.id, ACTOR_ID)).toEqual(other);
    expect(visible().map((item) => item.event.id)).toEqual([other.id]);
    expect(consumeDeleteApproval(ACTOR_ID, fixture.ctx.chatId, series.id)).toBe(false);
    const outcomes = new WriteOutcomes(WRITE_TOOLS);
    outcomes.record('delete_event', input, result);
    expect(outcomes.summary(receiptView(fixture.ctx))).toMatch(/^Deleted:/m);
    expect(
      fixture.ctx.actionLogRepo
        ?.query({ action_name: 'delete_event', user_id: ACTOR_ID })
        .filter((row) => row.success === 1),
    ).toEqual([expect.objectContaining({ target_event_id: series.id, chat_id: ACTOR_ID })]);
  });
});
