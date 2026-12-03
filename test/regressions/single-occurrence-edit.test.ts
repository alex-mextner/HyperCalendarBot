import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { OAuth2Client } from 'google-auth-library';
import type { calendar_v3 } from 'googleapis';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { GoogleCalendarRepository } from '../../src/database/repositories/google-calendar.repository.ts';
import { GoogleSyncRepository } from '../../src/database/repositories/google-sync.repository.ts';
import { NotificationPreferencesRepository } from '../../src/database/repositories/notification-preferences.repository.ts';
import { ParticipantRepository } from '../../src/database/repositories/participant.repository.ts';
import {
  approveDeletes,
  cancelDeleteConfirmations,
  consumeDeleteApproval,
  deleteConfirmationKeyboard,
  issueDeleteConfirmation,
  takeDeleteConfirmation,
} from '../../src/services/ai/delete-confirmation.ts';
import {
  assembleSystemPrompt,
  buildSystemPrompt,
  buildSystemPromptParts,
} from '../../src/services/ai/system-prompt.ts';
import { _resetToolThrottleForTest, executeTool } from '../../src/services/ai/tool-executor.ts';
import { handleDeleteEvent, handleGetEvents, handleUpdateEvent } from '../../src/services/ai/tool-handlers/events.ts';
import { toolSchemas } from '../../src/services/ai/tool-schemas.ts';
import { getToolDefinitions } from '../../src/services/ai/tools.ts';
import type { TelegramSender } from '../../src/services/ai/types.ts';
import { EventService } from '../../src/services/event/event-service.ts';
import { GoogleCalendarApi } from '../../src/services/google/calendar-api.ts';
import { BOT_EVENT_MARKER } from '../../src/services/google/event-mapper.ts';
import { SyncService } from '../../src/services/google/sync-service.ts';
import { ReminderMaterializer } from '../../src/services/notification/materializer.ts';
import { syncLogger } from '../../src/utils/logger.ts';
import {
  createEventToolFixture,
  type EventToolFixture,
  USER_ID,
} from '../services/ai/tool-handlers/events-fixtures.ts';

const MONDAY = '2026-11-23T10:30:00.000Z';
const WEDNESDAY = '2026-11-25T10:30:00.000Z';
const THURSDAY = '2026-11-26T10:30:00.000Z';
const WEEK_END = '2026-12-04T00:00:00.000Z';

/** The remote boundary keeps instance identity when updating an existing instance. */
class CalendarMemory extends GoogleCalendarApi {
  readonly events = new Map<string, calendar_v3.Schema$Event>();
  inserts = 0;
  updates: string[] = [];
  updateEtags: (string | undefined)[] = [];
  occurrenceLookups: { originalStart: string; allDay: boolean }[] = [];
  loseUpdateResponse = false;
  expireSyncToken = false;
  constructor(events: calendar_v3.Schema$Event[] = []) {
    super(new OAuth2Client());
    for (const event of events) if (event.id) this.events.set(event.id, structuredClone(event));
  }
  override async listEvents(_calendarId: string, opts: { syncToken?: string }) {
    if (opts.syncToken && this.expireSyncToken) {
      this.expireSyncToken = false;
      throw Object.assign(new Error('Sync token expired'), { code: 410 });
    }
    return { events: [...this.events.values()], nextSyncToken: 'next', nextPageToken: null };
  }
  override async getEvent(calendarId: string, eventId: string) {
    expect(calendarId).toBe('primary');
    const found = this.events.get(eventId);
    if (!found) throw Object.assign(new Error('Unknown Google identity'), { code: 404 });
    return structuredClone(found);
  }
  override async getOccurrence(calendarId: string, eventId: string, originalStart: string, allDay = false) {
    expect(calendarId).toBe('primary');
    this.occurrenceLookups.push({ originalStart, allDay });
    return (
      [...this.events.values()].find(
        (event) =>
          event.recurringEventId === eventId &&
          (allDay
            ? event.originalStartTime?.date === originalStart.slice(0, 10)
            : Date.parse(event.originalStartTime?.dateTime ?? '') === Date.parse(originalStart)),
      ) ?? null
    );
  }
  override async updateEvent(calendarId: string, eventId: string, body: calendar_v3.Schema$Event, etag?: string) {
    expect(calendarId).toBe('primary');
    if (!this.events.has(eventId)) throw new Error('Cannot create with update');
    this.updates.push(eventId);
    this.updateEtags.push(etag);
    const updated = { ...this.events.get(eventId), ...structuredClone(body), id: eventId, etag: 'updated' };
    this.events.set(eventId, updated);
    if (this.loseUpdateResponse) {
      this.loseUpdateResponse = false;
      throw new Error('Response lost after Google committed');
    }
    return updated;
  }
  override async insertEvent(calendarId: string, body: calendar_v3.Schema$Event) {
    expect(calendarId).toBe('primary');
    this.inserts++;
    const event = { ...body, id: `inserted-${this.inserts}` };
    this.events.set(event.id, event);
    return event;
  }
  override async findBotEventCopies() {
    return [];
  }
}

/** Google commits the first update while its response remains in flight. */
class DeferredCalendarMemory extends CalendarMemory {
  readonly firstCommit = Promise.withResolvers<void>();
  readonly releaseFirstResponse = Promise.withResolvers<void>();

  override async updateEvent(calendarId: string, eventId: string, body: calendar_v3.Schema$Event, etag?: string) {
    const updated = await super.updateEvent(calendarId, eventId, body, etag);
    updated.etag = `response-${this.updates.length}`;
    this.events.set(eventId, structuredClone(updated));
    if (this.updates.length === 1) {
      this.firstCommit.resolve();
      await this.releaseFirstResponse.promise;
    }
    return updated;
  }
}

function testSender(partial: Partial<TelegramSender>): TelegramSender {
  return partial as unknown as TelegramSender;
}

function remoteSeries(): calendar_v3.Schema$Event[] {
  return [
    {
      id: 'series',
      summary: 'Synthetic lesson',
      start: { dateTime: MONDAY, timeZone: 'Europe/Belgrade' },
      end: { dateTime: '2026-11-23T11:30:00.000Z', timeZone: 'Europe/Belgrade' },
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE'],
      status: 'confirmed',
    },
    {
      id: 'instance-wed',
      etag: 'original-instance',
      summary: 'Synthetic lesson',
      recurringEventId: 'series',
      originalStartTime: { dateTime: WEDNESDAY, timeZone: 'Europe/Belgrade' },
      start: { dateTime: WEDNESDAY, timeZone: 'Europe/Belgrade' },
      end: { dateTime: '2026-11-25T11:30:00.000Z', timeZone: 'Europe/Belgrade' },
      status: 'confirmed',
    },
  ];
}

describe('one occurrence retains its series and original identity', () => {
  let fixture: EventToolFixture;
  let repo: EventRepository;
  let seriesId: number;
  beforeEach(() => {
    _resetToolThrottleForTest();
    setSystemTime(new Date('2026-11-23T08:00:00.000Z'));
    fixture = createEventToolFixture();
    fixture.ctx.user.timezone = 'Europe/Belgrade';
    repo = new EventRepository(fixture.db);
    seriesId = fixture.ctx.eventService.createEvent({
      user_id: USER_ID,
      title: 'Synthetic lesson',
      start_at: MONDAY,
      end_at: '2026-11-23T11:30:00.000Z',
      timezone: 'Europe/Belgrade',
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
    }).id;
  });
  afterEach(() => {
    fixture.db.close();
    setSystemTime();
  });

  async function moveOnce(original = WEDNESDAY) {
    const input = {
      event_id: seriesId,
      occurrence_start_at: original,
      start_at: THURSDAY,
      end_at: '2026-11-26T11:30:00.000Z',
    };
    return handleUpdateEvent(fixture.ctx, input);
  }
  function starts(from = '2026-11-23T00:00:00.000Z', to = WEEK_END) {
    return fixture.ctx.eventService.getEventsInRange(USER_ID, from, to).map((o) => o.occurrence_start);
  }
  function syncService(materializer?: ReminderMaterializer) {
    const calendarRepo = new GoogleCalendarRepository(fixture.db);
    calendarRepo.upsertCalendar(USER_ID, {
      google_calendar_id: 'primary',
      calendar_name: 'Synthetic',
      is_primary: true,
      access_role: 'owner',
    });
    calendarRepo.updateSyncToken(calendarRepo.getCalendarByGoogleId(USER_ID, 'primary')!.id, 'previous');
    return new SyncService(
      fixture.db,
      repo,
      new GoogleSyncRepository(fixture.db),
      calendarRepo,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      materializer,
    );
  }
  function linkSeries() {
    repo.updateSyncFields(seriesId, {
      google_event_id: 'series',
      google_calendar_id: 'primary',
      sync_status: 'synced',
    });
  }

  test('moves Wednesday only; the master and next week remain unchanged', async () => {
    const before = repo.findById(seriesId, USER_ID)!;
    expect((await moveOnce()).success).toBe(true);
    const after = repo.findById(seriesId, USER_ID)!;
    expect(after).toEqual(before);
    expect(starts()).toEqual([MONDAY, THURSDAY, '2026-11-30T10:30:00.000Z', '2026-12-02T10:30:00.000Z']);
    expect(repo.getExceptions(seriesId)).toHaveLength(1);
    expect(repo.getExceptions(seriesId)[0]?.original_start_at).toBe(WEDNESDAY);
  });

  test('the same occurrence retried with an equivalent offset creates no second exception', async () => {
    await moveOnce();
    const first = repo.getExceptions(seriesId)[0];
    await moveOnce('2026-11-25T11:30:00+01:00');
    expect(repo.getExceptions(seriesId)).toHaveLength(1);
    expect(repo.getExceptions(seriesId)[0]?.id).toBe(first?.id);
    expect(starts().filter((s) => s === THURSDAY)).toHaveLength(1);
  });

  test('Thursday query finds the move whose original Wednesday is outside the range', async () => {
    await moveOnce();
    expect(starts('2026-11-26T00:00:00.000Z', '2026-11-26T23:59:59.999Z')).toEqual([THURSDAY]);
    expect(starts('2026-11-25T00:00:00.000Z', '2026-11-25T23:59:59.999Z')).toEqual([]);
  });

  test('refuses an occurrence date which is not generated by the series', async () => {
    const before = repo.findById(seriesId, USER_ID);
    expect((await moveOnce('2026-11-24T10:30:00.000Z')).success).toBe(false);
    expect(repo.findById(seriesId, USER_ID)).toEqual(before);
    expect(repo.getExceptions(seriesId)).toEqual([]);
  });

  test('Google manual move imports as one linked exception; repeated delta retains identity', async () => {
    linkSeries();
    const events = remoteSeries();
    events[1]!.start = { dateTime: THURSDAY, timeZone: 'Europe/Belgrade' };
    events[1]!.end = { dateTime: '2026-11-26T11:30:00.000Z', timeZone: 'Europe/Belgrade' };
    const api = new CalendarMemory(events);
    const sync = syncService();
    await sync.incrementalPull(api, USER_ID, 'primary');
    await sync.incrementalPull(api, USER_ID, 'primary');
    const exception = repo.getExceptions(seriesId);
    expect(exception).toHaveLength(1);
    expect(exception[0]?.google_event_id).toBe('instance-wed');
    expect(exception[0]?.original_start_at).toBe(WEDNESDAY);
    expect(starts()).toEqual([MONDAY, THURSDAY, '2026-11-30T10:30:00.000Z', '2026-12-02T10:30:00.000Z']);
  });

  test('cancel asks for a confirmation naming only the requested occurrence', async () => {
    let question = '';
    fixture.ctx.sender = testSender({
      sendMessageWithKeyboard: async (_chatId, text) => {
        question = text;
        return { message_id: 100 };
      },
    });
    const result = await handleDeleteEvent(fixture.ctx, { event_id: seriesId, occurrence_start_at: WEDNESDAY });
    expect(result.stopLoop).toBe(true);
    expect(result.mutationState).toBe('not_applied');
    expect(question).toContain('25 Nov');
    expect(question).not.toContain('recurring series');
    expect(repo.findById(seriesId, USER_ID)?.recurrence_rule).toBe('RRULE:FREQ=WEEKLY;BYDAY=MO,WE');
    expect(repo.getExceptions(seriesId)).toEqual([]);
  });

  test('an occurrence confirmation cannot authorize deletion of the whole series', async () => {
    approveDeletes(USER_ID, USER_ID, [{ eventId: seriesId, occurrenceStartAt: WEDNESDAY }]);
    const result = await handleDeleteEvent(fixture.ctx, { event_id: seriesId });
    expect(result.success).toBe(false);
    expect(repo.findById(seriesId, USER_ID)).not.toBeNull();
  });

  test('confirmed cancellation is date-scoped, repeated once and pushed as a native tombstone', async () => {
    linkSeries();
    approveDeletes(USER_ID, USER_ID, [{ eventId: seriesId, occurrenceStartAt: WEDNESDAY }]);
    const input = { event_id: seriesId, occurrence_start_at: WEDNESDAY };
    const first = await handleDeleteEvent(fixture.ctx, input);
    expect(first.success).toBe(true);
    expect(first.output).toContain('2026-11-25');
    expect((await handleDeleteEvent(fixture.ctx, input)).success).toBe(true);
    expect(starts()).toEqual([MONDAY, '2026-11-30T10:30:00.000Z', '2026-12-02T10:30:00.000Z']);
    const exception = repo.getExceptions(seriesId)[0]!;
    expect(repo.getExceptions(seriesId)).toHaveLength(1);
    expect(exception.is_cancelled).toBe(1);
    repo.updateSyncFields(exception.id, { sync_status: 'pending_push' });
    const api = new CalendarMemory(remoteSeries());
    await syncService().pushEvent(api, USER_ID, exception.id, 'create');
    expect(api.events.get('instance-wed')?.status).toBe('cancelled');
    expect(api.events.get('series')?.status).toBe('confirmed');
    expect(api.inserts).toBe(0);
  });

  test('service rejects cancellation of a date outside the recurrence rule', () => {
    expect(fixture.ctx.eventService.cancelOccurrence(seriesId, USER_ID, '2026-11-24T10:30:00.000Z')).toBeNull();
    expect(repo.getExceptions(seriesId)).toEqual([]);
  });

  test('read results expose the stable original identity of an already moved occurrence', async () => {
    await moveOnce();
    const result = await handleGetEvents(fixture.ctx, { start_date: '2026-11-26', end_date: '2026-11-26' });
    expect(result.data).toEqual([
      expect.objectContaining({
        parent_event_id: seriesId,
        original_start_at: WEDNESDAY,
      }),
    ]);
    expect(result.output).toContain('occurrence_start_at: 2026-11-25T10:30:00.000Z');
  });

  test('omitting occurrence identity cannot silently move the whole recurring series', async () => {
    const before = repo.findById(seriesId, USER_ID);
    fixture.ctx.messageText = "Only this week's Wednesday lesson moves to Thursday; keep the series unchanged.";
    const result = await handleUpdateEvent(fixture.ctx, { event_id: seriesId, start_at: THURSDAY });
    expect(result.success).toBe(false);
    expect(result.mutationState).toBe('not_applied');
    expect(repo.findById(seriesId, USER_ID)).toEqual(before);
    expect(repo.getExceptions(seriesId)).toEqual([]);
  });

  test('dialogue cancellation revokes only this actor and chat, and occurrence callbacks fit Telegram', () => {
    const target = {
      eventId: seriesId,
      scope: 'personal' as const,
      occurrenceStartAt: WEDNESDAY,
      title: 'Synthetic lesson',
      startAt: WEDNESDAY,
      endAt: null,
      allDay: false,
      recurring: false,
      past: false,
    };
    const token = issueDeleteConfirmation(USER_ID, USER_ID, [target]);
    const other = issueDeleteConfirmation(USER_ID, 456, [target]);
    approveDeletes(USER_ID, USER_ID, [target, seriesId]);
    approveDeletes(USER_ID, 456, [target]);
    const keyboard = deleteConfirmationKeyboard(token, [target], 'en');
    for (const row of keyboard.toJSON().inline_keyboard)
      for (const button of row) {
        if ('callback_data' in button)
          expect(new TextEncoder().encode(button.callback_data).length).toBeLessThanOrEqual(64);
      }
    cancelDeleteConfirmations(USER_ID, USER_ID);
    expect(takeDeleteConfirmation(token, USER_ID, USER_ID)).toBeNull();
    expect(consumeDeleteApproval(USER_ID, USER_ID, seriesId)).toBe(false);
    expect(consumeDeleteApproval(USER_ID, USER_ID, seriesId, Date.now(), WEDNESDAY)).toBe(false);
    expect(takeDeleteConfirmation(other, USER_ID, 456)).not.toBeNull();
    expect(consumeDeleteApproval(USER_ID, 456, seriesId, Date.now(), WEDNESDAY)).toBe(true);
  });

  test('an existing distinct lesson at the target is a conflict, never a silent second copy or deletion', async () => {
    const standalone = repo.create({
      user_id: USER_ID,
      title: 'Synthetic lesson',
      start_at: THURSDAY,
      end_at: '2026-11-26T11:30:00.000Z',
      timezone: 'Europe/Belgrade',
    });
    const before = repo.findById(seriesId, USER_ID);
    const result = await moveOnce();
    expect(result.success).toBe(false);
    expect(result.mutationState).toBe('not_applied');
    expect(result.error).toContain('OCCURRENCE_CONFLICT');
    expect(repo.findById(seriesId, USER_ID)).toEqual(before);
    expect(repo.findById(standalone.id, USER_ID)).toEqual(standalone);
    expect(repo.getExceptions(seriesId)).toEqual([]);
  });

  test('deleting a moved child id also cancels its original occurrence instead of resurrecting it', async () => {
    await moveOnce();
    const child = repo.getExceptions(seriesId)[0]!;
    approveDeletes(USER_ID, USER_ID, [{ eventId: seriesId, occurrenceStartAt: WEDNESDAY }]);
    const result = await handleDeleteEvent(fixture.ctx, { event_id: child.id });
    expect(result.success).toBe(true);
    expect(repo.getExceptions(seriesId)[0]?.is_cancelled).toBe(1);
    expect(starts()).toEqual([MONDAY, '2026-11-30T10:30:00.000Z', '2026-12-02T10:30:00.000Z']);
  });

  test('repairing a detached manual move removes original reminders and refreshes the child reminders', async () => {
    linkSeries();
    const materializer = new ReminderMaterializer(
      fixture.ctx.eventReminderRepo,
      new NotificationPreferencesRepository(fixture.db),
    );
    materializer.materializeUpcomingRecurringReminders(repo);
    const detached = repo.create({
      user_id: USER_ID,
      title: 'Synthetic lesson',
      start_at: WEDNESDAY,
      end_at: '2026-11-25T11:30:00.000Z',
      timezone: 'Europe/Belgrade',
    });
    repo.updateSyncFields(detached.id, {
      google_event_id: 'instance-wed',
      google_calendar_id: 'primary',
      sync_status: 'synced',
    });
    materializer.materialize(
      {
        id: detached.id,
        start_at: detached.start_at,
        reminder_overrides: null,
        all_day: 0,
        user_timezone: 'Europe/Belgrade',
      },
      USER_ID,
    );
    const events = remoteSeries();
    events[1]!.start = { dateTime: THURSDAY, timeZone: 'Europe/Belgrade' };
    events[1]!.end = { dateTime: '2026-11-26T11:30:00.000Z', timeZone: 'Europe/Belgrade' };
    await syncService(materializer).reconcileDeletions(new CalendarMemory(events), USER_ID, 'primary');
    materializer.materializeUpcomingRecurringReminders(repo);
    const due = fixture.ctx.eventReminderRepo.getDue('2026-11-25T00:00:00.000Z', '2026-11-27T00:00:00.000Z');
    expect(due.map((r) => [r.event_id, r.event_start_at, r.remind_at_utc])).toEqual([
      [detached.id, THURSDAY, '2026-11-26T10:00:00.000Z'],
      [detached.id, THURSDAY, THURSDAY],
    ]);
  });

  test('moving only the start preserves duration and the verified venue', async () => {
    repo.update(seriesId, USER_ID, {
      location: 'Synthetic studio',
      resolved_address: 'Synthetic address',
      venue_name: 'Synthetic studio',
      location_verified: 1,
      latitude: 45,
      longitude: 20,
    });
    const result = await handleUpdateEvent(fixture.ctx, {
      event_id: seriesId,
      occurrence_start_at: WEDNESDAY,
      start_at: THURSDAY,
    });
    expect(result.success).toBe(true);
    expect(repo.getExceptions(seriesId)[0]).toMatchObject({
      end_at: '2026-11-26T11:30:00.000Z',
      resolved_address: 'Synthetic address',
      venue_name: 'Synthetic studio',
      location_verified: 1,
      latitude: 45,
      longitude: 20,
    });
  });

  test('direct service calls reject offset-free and date-only identities for timed series', () => {
    const midnight = repo.create({
      user_id: USER_ID,
      title: 'Midnight',
      start_at: '2026-11-23T00:00:00Z',
      timezone: 'UTC',
      recurrence_rule: 'RRULE:FREQ=DAILY',
    });
    expect(fixture.ctx.eventService.getOccurrence(midnight.id, '2026-11-25', USER_ID)).toBeNull();
    expect(fixture.ctx.eventService.getOccurrence(seriesId, '2026-11-25T10:30:00', USER_ID)).toBeNull();
  });

  test('a cancelled instance whose Google series is gone does not block unrelated sync', async () => {
    const api = new CalendarMemory([
      {
        id: 'gone-instance',
        status: 'cancelled',
        recurringEventId: 'gone-series',
        originalStartTime: { dateTime: WEDNESDAY },
      },
    ]);
    const info = spyOn(syncLogger, 'info').mockImplementation(() => {});
    try {
      await syncService().incrementalPull(api, USER_ID, 'primary');
      expect(repo.getExceptions(seriesId)).toEqual([]);
      expect(new GoogleCalendarRepository(fixture.db).getCalendarByGoogleId(USER_ID, 'primary')?.sync_token).toBe(
        'next',
      );
      expect(info).toHaveBeenLastCalledWith(
        expect.objectContaining({ occurrencesCancelled: 0, unmatchedTombstones: 1 }),
        'Google pull applied',
      );
    } finally {
      info.mockRestore();
    }
  });

  test('a reminder failure rolls back the occurrence edit and its removal of original reminders', async () => {
    class FailingMaterializer extends ReminderMaterializer {
      override materialize(): void {
        throw new Error('Reminder storage failed');
      }
    }
    const materializer = new FailingMaterializer(
      fixture.ctx.eventReminderRepo,
      new NotificationPreferencesRepository(fixture.db),
    );
    materializer.materializeUpcomingRecurringReminders(repo);
    const before = fixture.ctx.eventReminderRepo.getForEvent(seriesId);
    fixture.ctx.eventService = new EventService({ eventRepo: repo, materializer });
    await expect(moveOnce()).rejects.toThrow('Reminder storage failed');
    expect(repo.getExceptions(seriesId)).toEqual([]);
    expect(fixture.ctx.eventReminderRepo.getForEvent(seriesId)).toEqual(before);
  });

  test('a private series keeps its explicit privacy on the moved occurrence', async () => {
    fixture.db.query('INSERT INTO event_visibility (event_id, visibility) VALUES (?, ?)').run(seriesId, 'private');
    await moveOnce();
    const childId = repo.getExceptions(seriesId)[0]!.id;
    expect(
      fixture.db
        .query<{ visibility: string }, [number]>('SELECT visibility FROM event_visibility WHERE event_id = ?')
        .get(childId)?.visibility,
    ).toBe('private');
  });

  test('a group occurrence fails closed while an explicit whole-group-series edit still works', async () => {
    fixture.db
      .query('INSERT INTO group_chats (chat_id, title, added_by) VALUES (?, ?, ?)')
      .run(-456, 'Synthetic group', USER_ID);
    fixture.ctx.isGroup = true;
    fixture.ctx.groupChatId = -456;
    const group = repo.create({
      user_id: USER_ID,
      title: 'Synthetic group lesson',
      start_at: MONDAY,
      timezone: 'Europe/Belgrade',
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
      owner_type: 'group',
      group_id: -456,
    });
    const before = repo.findByIdInGroup(group.id, -456);
    expect(
      (
        await handleUpdateEvent(fixture.ctx, {
          event_id: group.id,
          scope: 'group',
          occurrence_start_at: WEDNESDAY,
          start_at: THURSDAY,
        })
      ).success,
    ).toBe(false);
    expect(repo.findByIdInGroup(group.id, -456)).toEqual(before);
    expect(repo.getExceptions(group.id)).toEqual([]);
    expect(
      (
        await handleUpdateEvent(fixture.ctx, {
          event_id: group.id,
          scope: 'group',
          recurrence_scope: 'series',
          title: 'Renamed group series',
        })
      ).success,
    ).toBe(true);
  });

  test('addressing a child directly cannot bypass its parent participant boundary', async () => {
    await moveOnce();
    const child = repo.getExceptions(seriesId)[0]!;
    fixture.ctx.userRepo.create({ telegram_id: 456, timezone: 'UTC' });
    fixture.ctx.participantRepo = new ParticipantRepository(fixture.db);
    fixture.ctx.participantRepo.add(seriesId, 456, 'accepted');
    const result = await handleUpdateEvent(fixture.ctx, { event_id: child.id, start_at: '2026-11-27T10:30:00.000Z' });
    expect(result.success).toBe(false);
    expect(repo.findById(child.id, USER_ID)).toEqual(child);
  });

  test('a child id with a conflicting original instant is refused rather than silently retargeted', async () => {
    await moveOnce();
    const child = repo.getExceptions(seriesId)[0]!;
    const result = await handleUpdateEvent(fixture.ctx, {
      event_id: child.id,
      occurrence_start_at: '2026-12-02T10:30:00.000Z',
      start_at: '2026-11-27T10:30:00.000Z',
    });
    expect(result.success).toBe(false);
    expect(repo.findById(child.id, USER_ID)).toEqual(child);
  });

  test('moves twice then back with one immutable original identity', async () => {
    await moveOnce();
    const id = repo.getExceptions(seriesId)[0]!.id;
    for (const next of ['2026-11-27T10:30:00.000Z', WEDNESDAY]) {
      const result = await handleUpdateEvent(fixture.ctx, {
        event_id: seriesId,
        occurrence_start_at: WEDNESDAY,
        start_at: next,
        end_at: new Date(Date.parse(next) + 3_600_000).toISOString(),
      });
      expect(result.success).toBe(true);
      expect(repo.getExceptions(seriesId).map((e) => [e.id, e.original_start_at])).toEqual([[id, WEDNESDAY]]);
      expect(starts().filter((start) => start === next)).toHaveLength(1);
    }
  });

  test('a cancelled occurrence cannot be moved by creating another exception', async () => {
    fixture.ctx.eventService.cancelOccurrence(seriesId, USER_ID, WEDNESDAY);
    const cancelled = repo.getExceptions(seriesId)[0]!;
    expect((await moveOnce()).success).toBe(false);
    expect(repo.getExceptions(seriesId)).toEqual([cancelled]);
  });

  test('a full re-read repairs an already imported standalone Google exception in place', async () => {
    linkSeries();
    const detached = repo.create({
      user_id: USER_ID,
      title: 'Synthetic lesson',
      start_at: THURSDAY,
      end_at: '2026-11-26T11:30:00.000Z',
      timezone: 'Europe/Belgrade',
    });
    repo.updateSyncFields(detached.id, {
      google_event_id: 'instance-wed',
      google_calendar_id: 'primary',
      sync_status: 'synced',
    });
    const events = remoteSeries();
    events[1]!.start = { dateTime: THURSDAY, timeZone: 'Europe/Belgrade' };
    events[1]!.end = { dateTime: '2026-11-26T11:30:00.000Z', timeZone: 'Europe/Belgrade' };
    events[1]!.extendedProperties = { private: { [BOT_EVENT_MARKER]: String(seriesId) } };
    const api = new CalendarMemory(events);
    const sync = syncService();
    await sync.reconcileDeletions(api, USER_ID, 'primary');
    expect(repo.getExceptions(seriesId).map((e) => [e.id, e.original_start_at])).toEqual([[detached.id, WEDNESDAY]]);
    expect(starts()).toEqual([MONDAY, THURSDAY, '2026-11-30T10:30:00.000Z', '2026-12-02T10:30:00.000Z']);
    api.expireSyncToken = true;
    await sync.incrementalPull(api, USER_ID, 'primary');
    expect(repo.getExceptions(seriesId).map((e) => e.id)).toEqual([detached.id]);
  });

  test('a minimal cancelled Google exception suppresses only its original date across full pulls', async () => {
    linkSeries();
    const api = new CalendarMemory([
      remoteSeries()[0]!,
      {
        id: 'instance-wed',
        status: 'cancelled',
        recurringEventId: 'series',
        originalStartTime: { dateTime: WEDNESDAY },
      },
    ]);
    const sync = syncService();
    await sync.incrementalPull(api, USER_ID, 'primary');
    await sync.initialSync(api, USER_ID, 'primary');
    expect(repo.getExceptions(seriesId)).toHaveLength(1);
    expect(repo.getExceptions(seriesId)[0]?.is_cancelled).toBe(1);
    expect(starts()).toEqual([MONDAY, '2026-11-30T10:30:00.000Z', '2026-12-02T10:30:00.000Z']);
  });

  test('an unknown Google update result retries the same instance without inserting', async () => {
    linkSeries();
    await moveOnce();
    const exception = repo.getExceptions(seriesId)[0]!;
    repo.updateSyncFields(exception.id, { sync_status: 'pending_push' });
    const api = new CalendarMemory(remoteSeries());
    const sync = syncService();
    api.loseUpdateResponse = true;
    await expect(sync.pushEvent(api, USER_ID, exception.id, 'create')).rejects.toThrow('Response lost');
    expect(repo.findForSync(exception.id, USER_ID)?.sync_status).toBe('pending_push');
    await sync.pushEvent(api, USER_ID, exception.id, 'create');
    expect(api.inserts).toBe(0);
    expect(api.updates).toEqual(['instance-wed', 'instance-wed']);
    expect(api.events.size).toBe(2);
  });

  test('an unsynced series never turns its moved occurrence into a standalone Google event', async () => {
    await moveOnce();
    const exception = repo.getExceptions(seriesId)[0]!;
    repo.updateSyncFields(exception.id, { sync_status: 'pending_push' });
    const api = new CalendarMemory();
    await expect(syncService().pushEvent(api, USER_ID, exception.id, 'create')).rejects.toThrow(
      'series must be synced',
    );
    expect(api.inserts).toBe(0);
    expect(api.updates).toEqual([]);
  });

  test('moving a winter occurrence preserves the DST-adjusted original instant', async () => {
    const series = repo.create({
      user_id: USER_ID,
      title: 'DST lesson',
      start_at: '2026-10-28T16:00:00.000Z',
      end_at: '2026-10-28T17:00:00.000Z',
      timezone: 'America/New_York',
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=WE',
    });
    const moved = fixture.ctx.eventService.updateOccurrence(series.id, '2026-11-04T12:00:00-05:00', USER_ID, {
      start_at: '2026-11-05T17:00:00.000Z',
      end_at: '2026-11-05T18:00:00.000Z',
    });
    expect(moved?.original_start_at).toBe('2026-11-04T17:00:00.000Z');
    expect(repo.getExceptions(series.id)).toHaveLength(1);
  });

  test('reminders move once and the rolling materializer cannot recreate the original or duplicate the new job', async () => {
    const materializer = new ReminderMaterializer(
      fixture.ctx.eventReminderRepo,
      new NotificationPreferencesRepository(fixture.db),
    );
    fixture.ctx.eventService = new EventService({ eventRepo: repo, materializer });
    materializer.materializeUpcomingRecurringReminders(repo);
    expect(fixture.ctx.eventReminderRepo.getForEvent(seriesId).some((r) => r.occurrence_start === WEDNESDAY)).toBe(
      true,
    );
    await moveOnce();
    materializer.materializeUpcomingRecurringReminders(repo);
    const due = fixture.ctx.eventReminderRepo.getDue('2026-11-25T00:00:00.000Z', '2026-11-27T00:00:00.000Z');
    expect(due.map((r) => r.event_start_at)).toEqual([THURSDAY, THURSDAY]);
    expect(due.map((r) => r.remind_at_utc).sort()).toEqual(['2026-11-26T10:00:00.000Z', THURSDAY]);
  });

  test('the rendered prompt and published tool schema execute a single occurrence move', async () => {
    for (const prompt of [
      buildSystemPrompt(fixture.ctx),
      assembleSystemPrompt(buildSystemPromptParts(fixture.ctx), 'Tool catalog'),
    ]) {
      expect(prompt).toContain('occurrence_start_at');
      expect(prompt).toContain('recurrence_scope');
    }
    const tool = getToolDefinitions().find(
      (entry) => entry.type === 'function' && entry.function.name === 'update_event',
    );
    expect(JSON.stringify(tool)).toContain('occurrence_start_at');
    expect(
      toolSchemas.update_event.safeParse({
        event_id: seriesId,
        occurrence_start_at: 'next Wednesday',
        start_at: THURSDAY,
      }).success,
    ).toBe(false);
    const result = await executeTool(fixture.ctx, 'update_event', {
      event_id: seriesId,
      occurrence_start_at: WEDNESDAY,
      start_at: THURSDAY,
      end_at: '2026-11-26T11:30:00.000Z',
    });
    expect(result.success).toBe(true);
    expect(repo.getExceptions(seriesId)[0]?.original_start_at).toBe(WEDNESDAY);
  });

  test('explicit whole-series edits still work, and a foreign owner cannot move an occurrence', async () => {
    expect(
      (
        await handleUpdateEvent(fixture.ctx, {
          event_id: seriesId,
          recurrence_scope: 'series',
          title: 'Series renamed',
        })
      ).success,
    ).toBe(true);
    const before = repo.findById(seriesId, USER_ID);
    expect(
      (
        await handleUpdateEvent(fixture.ctx, {
          event_id: seriesId,
          owner_id: 456,
          occurrence_start_at: WEDNESDAY,
          start_at: THURSDAY,
        })
      ).success,
    ).toBe(false);
    expect(repo.findById(seriesId, USER_ID)).toEqual(before);
    expect(repo.getExceptions(seriesId)).toEqual([]);
  });

  test.each([
    'move',
    'cancel',
  ] as const)('a delayed Google response preserves a newer local %s for the next queued push', async (change) => {
    linkSeries();
    await moveOnce();
    const exception = repo.getExceptions(seriesId)[0]!;
    repo.updateSyncFields(exception.id, { sync_status: 'pending_push' });
    const sent = repo.findForSync(exception.id, USER_ID)!;
    const api = new DeferredCalendarMemory(remoteSeries());
    const sync = syncService();
    const firstJob = sync.pushEvent(api, USER_ID, exception.id, 'create');
    await api.firstCommit.promise;
    const latestStart = '2026-11-27T12:30:00.000Z';
    const changed =
      change === 'move'
        ? fixture.ctx.eventService.updateOccurrence(seriesId, WEDNESDAY, USER_ID, { start_at: latestStart })
        : fixture.ctx.eventService.cancelOccurrence(seriesId, USER_ID, WEDNESDAY);
    expect(changed?.id).toBe(exception.id);
    repo.updateSyncFields(exception.id, { sync_status: 'pending_push' });
    // SQLite timestamps have second precision: both edits can have the same value.
    fixture.db.query('UPDATE events SET updated_at = ? WHERE id = ?').run(sent.updated_at, exception.id);
    expect(repo.findForSync(exception.id, USER_ID)?.updated_at).toBe(sent.updated_at);
    const secondJob = () => sync.pushEvent(api, USER_ID, exception.id, 'create');
    api.releaseFirstResponse.resolve();
    await firstJob;
    const afterFirst = repo.findForSync(exception.id, USER_ID)!;
    // Google's old confirmed echo must not resurrect a newer pending cancellation or move.
    await sync.incrementalPull(api, USER_ID, 'primary');
    const afterPull = repo.findForSync(exception.id, USER_ID)!;
    await secondJob();

    expect(api.updates).toEqual(['instance-wed', 'instance-wed']);
    expect(afterFirst).toMatchObject({
      google_event_id: 'instance-wed',
      google_etag: 'response-1',
      sync_status: 'pending_push',
      is_cancelled: change === 'cancel' ? 1 : 0,
    });
    expect(afterPull).toMatchObject({
      start_at: change === 'move' ? latestStart : THURSDAY,
      is_cancelled: change === 'cancel' ? 1 : 0,
      sync_status: 'pending_push',
    });
    const remote = api.events.get('instance-wed');
    expect(remote?.start?.dateTime).toBe(change === 'move' ? latestStart : THURSDAY);
    expect(remote?.status).toBe(change === 'cancel' ? 'cancelled' : 'confirmed');
    expect(remote?.originalStartTime?.dateTime).toBe(WEDNESDAY);
    expect(api.updateEtags).toEqual(['original-instance', 'response-1']);
    expect(api.inserts).toBe(0);
    expect(api.events.get('series')).toEqual(remoteSeries()[0]);
    expect(repo.findForSync(exception.id, USER_ID)).toMatchObject({
      google_event_id: 'instance-wed',
      google_etag: 'response-2',
      sync_status: 'synced',
      original_start_at: WEDNESDAY,
    });
  });

  test('a delayed Google response cannot replace a newer completed push version', async () => {
    linkSeries();
    await moveOnce();
    const exception = repo.getExceptions(seriesId)[0]!;
    repo.updateSyncFields(exception.id, { sync_status: 'pending_push' });
    const api = new DeferredCalendarMemory(remoteSeries());
    const sync = syncService();
    const firstJob = sync.pushEvent(api, USER_ID, exception.id, 'create');
    await api.firstCommit.promise;
    const latestStart = '2026-11-27T12:30:00.000Z';
    fixture.ctx.eventService.updateOccurrence(seriesId, WEDNESDAY, USER_ID, { start_at: latestStart });
    repo.updateSyncFields(exception.id, { sync_status: 'pending_push' });
    await sync.pushEvent(api, USER_ID, exception.id, 'create');
    const latest = repo.findForSync(exception.id, USER_ID);
    api.releaseFirstResponse.resolve();
    await firstJob;
    expect(repo.findForSync(exception.id, USER_ID)).toEqual(latest);
    expect(latest).toMatchObject({
      google_event_id: 'instance-wed',
      google_etag: 'response-2',
      sync_status: 'synced',
      start_at: latestStart,
    });
    expect(api.events.get('instance-wed')?.start?.dateTime).toBe(latestStart);
    expect(api.events.get('instance-wed')?.etag).toBe('response-2');
    expect(api.inserts).toBe(0);
  });

  test.each([
    false,
    true,
  ])('first push resolves an occurrence by its original all-day kind (%s) after changing kind', async (originalAllDay) => {
    const originalStart = originalAllDay ? '2026-11-25T00:00:00.000Z' : WEDNESDAY;
    if (originalAllDay) {
      repo.update(seriesId, USER_ID, {
        all_day: true,
        start_at: '2026-11-23T00:00:00.000Z',
        end_at: '2026-11-24T00:00:00.000Z',
      });
    }
    linkSeries();
    const events = remoteSeries();
    events[1]!.originalStartTime = { dateTime: '2026-11-25T11:30:00+01:00', timeZone: 'Europe/Belgrade' };
    if (originalAllDay) {
      events[0]!.start = { date: '2026-11-23' };
      events[0]!.end = { date: '2026-11-24' };
      events[1]!.originalStartTime = { date: '2026-11-25' };
      events[1]!.start = { date: '2026-11-25' };
      events[1]!.end = { date: '2026-11-26' };
    }
    const api = new CalendarMemory(events);
    const masterBefore = structuredClone(events[0]);
    const originalBefore = structuredClone(events[1]!.originalStartTime);
    const changed = fixture.ctx.eventService.updateOccurrence(seriesId, originalStart, USER_ID, {
      all_day: !originalAllDay,
      start_at: originalAllDay ? THURSDAY : '2026-11-26T00:00:00.000Z',
      end_at: originalAllDay ? '2026-11-26T11:30:00.000Z' : '2026-11-27T00:00:00.000Z',
    });
    expect(changed).not.toBeNull();
    if (!changed) return;
    expect(changed.google_event_id).toBeNull();
    repo.updateSyncFields(changed.id, { sync_status: 'pending_push' });
    await syncService().pushEvent(api, USER_ID, changed.id, 'create');
    expect(api.occurrenceLookups).toEqual([{ originalStart, allDay: originalAllDay }]);
    expect(api.events.get('instance-wed')?.start).toEqual(
      originalAllDay ? { dateTime: THURSDAY, timeZone: 'Europe/Belgrade' } : { date: '2026-11-26' },
    );
    expect(api.events.get('instance-wed')?.originalStartTime).toEqual(originalBefore);
    expect(api.events.get('series')).toEqual(masterBefore);
    expect(api.inserts).toBe(0);
    expect(repo.findForSync(changed.id, USER_ID)?.google_event_id).toBe('instance-wed');
  });

  test('a later series edit cannot restore reminders for its cancelled first occurrence', () => {
    const materializer = new ReminderMaterializer(
      fixture.ctx.eventReminderRepo,
      new NotificationPreferencesRepository(fixture.db),
    );
    const service = new EventService({ eventRepo: repo, materializer });
    materializer.materializeUpcomingRecurringReminders(repo);
    const cancelled = service.cancelOccurrence(seriesId, USER_ID, MONDAY);
    expect(cancelled?.is_cancelled).toBe(1);
    const firstDay = () => fixture.ctx.eventReminderRepo.getDue('2026-11-23T00:00:00.000Z', '2026-11-24T00:00:00.000Z');
    expect(firstDay()).toEqual([]);
    service.updateEvent(seriesId, USER_ID, { title: 'Renamed synthetic series' });
    materializer.materializeUpcomingRecurringReminders(repo);
    expect(firstDay()).toEqual([]);
    expect(repo.getExceptions(seriesId)).toEqual([cancelled!]);
    expect(
      fixture.ctx.eventReminderRepo
        .getDue('2026-11-25T00:00:00.000Z', '2026-11-26T00:00:00.000Z')
        .map((reminder) => reminder.event_start_at),
    ).toEqual([WEDNESDAY, WEDNESDAY]);
  });

  test('a later series edit keeps its moved first reminder beyond the rolling horizon', () => {
    const materializer = new ReminderMaterializer(
      fixture.ctx.eventReminderRepo,
      new NotificationPreferencesRepository(fixture.db),
    );
    const service = new EventService({ eventRepo: repo, materializer });
    const movedStart = '2026-12-07T12:30:00.000Z';
    const moved = service.updateOccurrence(seriesId, MONDAY, USER_ID, { start_at: movedStart });
    expect(moved).not.toBeNull();
    service.updateEvent(seriesId, USER_ID, { title: 'Renamed synthetic series' });
    materializer.materializeUpcomingRecurringReminders(repo);
    expect(fixture.ctx.eventReminderRepo.getDue('2026-11-23T00:00:00.000Z', '2026-11-24T00:00:00.000Z')).toEqual([]);
    expect(
      fixture.ctx.eventReminderRepo
        .getDue('2026-12-07T00:00:00.000Z', '2026-12-08T00:00:00.000Z')
        .map((reminder) => [reminder.event_id, reminder.event_start_at, reminder.remind_at_utc]),
    ).toEqual([
      [moved!.id, movedStart, '2026-12-07T12:00:00.000Z'],
      [moved!.id, movedStart, movedStart],
    ]);
  });

  test('a later series edit preserves an unchanged first reminder beyond the rolling horizon', () => {
    const materializer = new ReminderMaterializer(
      fixture.ctx.eventReminderRepo,
      new NotificationPreferencesRepository(fixture.db),
    );
    const service = new EventService({ eventRepo: repo, materializer });
    const firstStart = '2026-12-07T10:30:00.000Z';
    const future = service.createEvent({
      user_id: USER_ID,
      title: 'Future synthetic series',
      start_at: firstStart,
      end_at: '2026-12-07T11:30:00.000Z',
      timezone: 'Europe/Belgrade',
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=MO',
    });
    service.updateEvent(future.id, USER_ID, { title: 'Renamed future series' });
    expect(
      fixture.ctx.eventReminderRepo
        .getDue('2026-12-07T00:00:00.000Z', '2026-12-08T00:00:00.000Z')
        .map((reminder) => [reminder.event_id, reminder.event_start_at, reminder.remind_at_utc]),
    ).toEqual([
      [future.id, firstStart, '2026-12-07T10:00:00.000Z'],
      [future.id, firstStart, firstStart],
    ]);
  });

  test('native occurrence update preserves other applications metadata and uses the fetched version', async () => {
    linkSeries();
    const events = remoteSeries();
    const instance = events[1]!;
    instance.extendedProperties = {
      private: {
        other_app_key: 'retain-private',
        [BOT_EVENT_MARKER]: String(seriesId),
        hypercalendarbot_version: 'old',
      },
      shared: { shared_app_key: 'retain-shared' },
    };
    instance.iCalUID = 'synthetic-series@example.test';
    instance.sequence = 4;
    const api = new CalendarMemory(events);
    const masterBefore = structuredClone(api.events.get('series'));
    const originalBefore = structuredClone(instance.originalStartTime);
    await moveOnce();
    const exception = repo.getExceptions(seriesId)[0]!;
    repo.updateSyncFields(exception.id, { sync_status: 'pending_push' });
    await syncService().pushEvent(api, USER_ID, exception.id, 'create');
    const moved = api.events.get('instance-wed');
    expect(moved?.extendedProperties).toEqual({
      private: {
        other_app_key: 'retain-private',
        [BOT_EVENT_MARKER]: String(exception.id),
        hypercalendarbot_version: String(exception.sync_version),
      },
      shared: { shared_app_key: 'retain-shared' },
    });
    expect(moved?.recurringEventId).toBe('series');
    expect(moved?.originalStartTime).toEqual(originalBefore);
    expect(moved?.iCalUID).toBe('synthetic-series@example.test');
    expect(moved?.sequence).toBe(4);
    expect(api.updateEtags).toEqual(['original-instance']);
    expect(moved?.etag).toBe('updated');
    expect(repo.findForSync(exception.id, USER_ID)?.google_etag).toBe('updated');
    expect(api.events.get('series')).toEqual(masterBefore);
    expect(api.inserts).toBe(0);
  });

  test('push updates the native Google instance and never creates a standalone event', async () => {
    linkSeries();
    const api = new CalendarMemory(remoteSeries());
    await moveOnce();
    const exception = repo.getExceptions(seriesId)[0];
    expect(exception).toBeDefined();
    if (!exception) return;
    repo.updateSyncFields(exception.id, { sync_status: 'pending_push' });
    await syncService().pushEvent(api, USER_ID, exception.id, 'create');
    expect(api.inserts).toBe(0);
    expect(api.updates).toEqual(['instance-wed']);
    expect(api.updateEtags).toEqual(['original-instance']);
    expect(api.events.get('instance-wed')?.start?.dateTime).toBe(THURSDAY);
    expect(api.events.get('instance-wed')?.originalStartTime?.dateTime).toBe(WEDNESDAY);
    expect(api.events.get('series')?.start?.dateTime).toBe(MONDAY);
    expect(repo.getExceptions(seriesId)[0]?.google_event_id).toBe('instance-wed');
  });
});
