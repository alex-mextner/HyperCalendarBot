import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Queue } from 'bullmq';
import type { calendar_v3 } from 'googleapis';
import { migrations } from '../../../src/database/migrations.ts';
import { EditProposalRepository } from '../../../src/database/repositories/edit-proposal.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../../src/database/repositories/event-reminder.repository.ts';
import { GoogleCalendarRepository } from '../../../src/database/repositories/google-calendar.repository.ts';
import { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import { InvitationRepository } from '../../../src/database/repositories/invitation.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { ParticipantRepository } from '../../../src/database/repositories/participant.repository.ts';
import { ParticipantGoogleSyncRepository } from '../../../src/database/repositories/participant-google-sync.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { CalendarEvent } from '../../../src/database/types.ts';
import { EventChangeNotifier } from '../../../src/services/event/event-change-notifier.ts';
import type { GoogleCalendarApi } from '../../../src/services/google/calendar-api.ts';
import { BOT_EVENT_MARKER, localToGoogle } from '../../../src/services/google/event-mapper.ts';
import type { GoogleSyncJobData } from '../../../src/services/google/sync-queue.ts';
import { SyncService } from '../../../src/services/google/sync-service.ts';
import { ReminderMaterializer } from '../../../src/services/notification/materializer.ts';

import { makeGoogleApi, makeGoogleJob, makeGoogleQueue } from '../../helpers/google-sync-mocks.ts';

const OWNER = 100;
const GUEST = 200;
const OWNER_CALENDAR = 'owner@example.invalid';
const GUEST_CALENDAR = 'guest@example.invalid';

function apiWithEvents(events: calendar_v3.Schema$Event[]): GoogleCalendarApi {
  return makeGoogleApi({
    listEvents: async () => ({ events, nextSyncToken: 'next-token', nextPageToken: null }),
  });
}

function queueRecording(jobs: GoogleSyncJobData[]): Queue<GoogleSyncJobData> {
  return makeGoogleQueue({
    add: async (_name: string, data: GoogleSyncJobData) => {
      jobs.push(data);
      return makeGoogleJob(data);
    },
  });
}

describe('linked Google copies return human edits', () => {
  let db: Database;
  let events: EventRepository;
  let calendars: GoogleCalendarRepository;
  let sync: GoogleSyncRepository;
  let copies: ParticipantGoogleSyncRepository;
  let participants: ParticipantRepository;
  let proposals: EditProposalRepository;
  let reminders: EventReminderRepository;
  let materializer: ReminderMaterializer;
  let service: SyncService;
  let notifications: string[];
  let jobs: GoogleSyncJobData[];

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, migrations);
    db.run('INSERT INTO users (telegram_id) VALUES (100), (200)');
    events = new EventRepository(db);
    calendars = new GoogleCalendarRepository(db);
    sync = new GoogleSyncRepository(db);
    copies = new ParticipantGoogleSyncRepository(db);
    participants = new ParticipantRepository(db);
    proposals = new EditProposalRepository(db);
    reminders = new EventReminderRepository(db);
    materializer = new ReminderMaterializer(reminders, new NotificationPreferencesRepository(db));
    notifications = [];
    jobs = [];
    const notifyUser = async (_userId: number, text: string) => {
      notifications.push(text);
    };
    const invitationRepo = new InvitationRepository(db);
    const changeNotifier = new EventChangeNotifier({
      eventRepo: events,
      participantRepo: participants,
      editProposalRepo: proposals,
      participantSyncRepo: copies,
      invitationRepo,
      materializer,
      syncQueue: queueRecording(jobs),
      notifyUser,
      editMessage: async () => {},
      getUserLang: () => 'en',
    });
    service = new SyncService(db, events, sync, calendars, notifyUser, () => 'en', copies, changeNotifier, {
      eventRepo: events,
      participantRepo: participants,
      participantSyncRepo: copies,
      editProposalRepo: proposals,
      invitationRepo,
      notifyUser,
      getUserLang: () => 'en',
      getUserName: () => 'Synthetic participant',
    });
    for (const [userId, calendarId, isPrimary] of [
      [OWNER, OWNER_CALENDAR, true],
      [GUEST, GUEST_CALENDAR, true],
      [OWNER, 'other-calendar', false],
      [GUEST, 'other-calendar', false],
    ] as const) {
      calendars.upsertCalendar(userId, {
        google_calendar_id: calendarId,
        calendar_name: 'Test calendar',
        is_primary: isPrimary,
        access_role: 'owner',
      });
      calendars.updateSyncToken(calendars.getCalendarByGoogleId(userId, calendarId)!.id, 'old-token');
    }
  });

  afterEach(() => {
    setSystemTime();
    db.close();
  });

  function createOwnerCopy(calendarId: string | null = null): CalendarEvent {
    const start = Math.ceil(Date.now() / 60_000) * 60_000 + 86_400_000;
    const created = events.create({
      user_id: OWNER,
      title: 'Original event',
      start_at: new Date(start).toISOString(),
      end_at: new Date(start + 3_600_000).toISOString(),
      timezone: 'UTC',
      location: 'cafe',
    });
    events.updateSyncFields(created.id, {
      google_event_id: 'owner-copy',
      google_calendar_id: calendarId ?? undefined,
      google_etag: '"before"',
      sync_status: 'synced',
    });
    events.updateLocationFields(created.id, {
      resolved_address: 'Example street 1',
      latitude: 1,
      longitude: 2,
      google_maps_url: 'https://example.invalid/place',
      location_verified: 1,
      venue_name: 'Cafe',
    });
    const event = events.findById(created.id, OWNER)!;
    materializer.materialize({ ...event, user_timezone: event.timezone, reminder_overrides: '[30]' }, OWNER);
    return event;
  }

  function googleCopy(event: CalendarEvent, overrides: calendar_v3.Schema$Event = {}): calendar_v3.Schema$Event {
    return {
      ...localToGoogle(event),
      id: 'owner-copy',
      etag: '"after"',
      status: 'confirmed',
      updated: new Date().toISOString(),
      ...overrides,
    };
  }

  for (const calendarId of [null, 'primary', OWNER_CALENDAR]) {
    test(`an owner edit updates the linked row and reminders through ${calendarId ?? 'implicit primary'}`, async () => {
      const event = createOwnerCopy(calendarId);
      const movedStart = new Date(Date.parse(event.start_at) + 7_200_000).toISOString();
      const movedEnd = new Date(Date.parse(event.end_at!) + 7_200_000).toISOString();
      await service.incrementalPull(
        apiWithEvents([
          googleCopy(event, {
            summary: 'Moved in Google',
            start: { dateTime: movedStart, timeZone: 'UTC' },
            end: { dateTime: movedEnd, timeZone: 'UTC' },
          }),
        ]),
        OWNER,
        OWNER_CALENDAR,
      );
      const saved = events.findById(event.id, OWNER)!;
      expect(saved.title).toBe('Moved in Google');
      expect(saved.start_at).toBe(movedStart);
      expect(saved.google_etag).toBe('"after"');
      expect(saved.location).toBe('cafe');
      expect(saved.location_verified).toBe(1);
      expect(db.query('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 1 });
      expect(
        reminders
          .getForEvent(event.id)
          .map((row) => row.remind_at_utc)
          .sort(),
      ).toEqual([new Date(Date.parse(movedStart) - 1_800_000).toISOString(), movedStart]);
      expect(jobs).toEqual([]);
    });
  }

  function createRecurringOwnerCopy(): CalendarEvent {
    const original = createOwnerCopy();
    events.update(original.id, OWNER, { recurrence_rule: 'RRULE:FREQ=DAILY;COUNT=5' });
    events.updateSyncFields(original.id, { sync_status: 'synced' });
    const event = events.findById(original.id, OWNER)!;
    materializer.materialize({ ...event, user_timezone: event.timezone }, OWNER);
    materializer.materializeUpcomingRecurringReminders(events);
    expect(reminders.getForEvent(event.id)).toHaveLength(10);
    return event;
  }

  function dueStarts(event: CalendarEvent, days = 8): string[] {
    return reminders
      .getDue(
        new Date(Date.parse(event.start_at) - 3_600_000).toISOString(),
        new Date(Date.parse(event.start_at) + days * 86_400_000).toISOString(),
      )
      .filter((row) => row.event_id === event.id)
      .map((row) => row.event_start_at)
      .sort();
  }

  const recurrenceRemovalCases: { label: string; recurrence: string[] | null | undefined }[] = [
    { label: 'absent', recurrence: undefined },
    { label: 'null', recurrence: null },
    { label: 'empty', recurrence: [] },
  ];
  test.each(
    recurrenceRemovalCases,
  )('removing a linked recurrence ($label) removes obsolete occurrence reminders immediately and after the rolling job', async ({
    recurrence,
  }) => {
    const event = createRecurringOwnerCopy();
    await service.incrementalPull(apiWithEvents([googleCopy(event, { recurrence })]), OWNER, OWNER_CALENDAR);
    expect(dueStarts(event)).toEqual([event.start_at, event.start_at]);
    expect(events.findById(event.id, OWNER)?.recurrence_rule).toBeNull();
    expect(reminders.getForEvent(event.id)).toHaveLength(2);
    materializer.materializeUpcomingRecurringReminders(events);
    expect(dueStarts(event)).toEqual([event.start_at, event.start_at]);
    expect(jobs).toEqual([]);
  });

  test('a timezone-only linked edit rebuilds recurring reminders across DST without moving the first instant', async () => {
    setSystemTime(new Date('2027-03-26T08:00:00.000Z'));
    const event = createRecurringOwnerCopy();
    const originalStarts = dueStarts(event);
    expect(originalStarts).toEqual(
      [0, 1, 2, 3, 4].flatMap((day) => {
        const start = new Date(Date.parse(event.start_at) + day * 86_400_000).toISOString();
        return [start, start];
      }),
    );
    await service.incrementalPull(
      apiWithEvents([
        googleCopy(event, {
          start: { dateTime: event.start_at, timeZone: 'Europe/London' },
          end: { dateTime: event.end_at!, timeZone: 'Europe/London' },
        }),
      ]),
      OWNER,
      OWNER_CALENDAR,
    );
    const saved = events.findById(event.id, OWNER)!;
    expect(saved.start_at).toBe(event.start_at);
    expect(saved.timezone).toBe('Europe/London');
    const expected = [0, 1, 2, 3, 4].flatMap((day) => {
      const start = new Date(Date.parse(event.start_at) + day * 86_400_000 - (day > 0 ? 3_600_000 : 0)).toISOString();
      return [start, start];
    });
    expect(dueStarts(event)).toEqual(expected);
    materializer.materializeUpcomingRecurringReminders(events);
    expect(dueStarts(event)).toEqual(expected);
    expect(reminders.getForEvent(event.id)).toHaveLength(10);
    expect(notifications).toEqual([]);
    expect(jobs).toEqual([]);
  });

  test('changing a linked recurrence rebuilds only the new occurrences without waiting for the rolling job', async () => {
    const event = createRecurringOwnerCopy();
    const rule = 'RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3';
    await service.incrementalPull(apiWithEvents([googleCopy(event, { recurrence: [rule] })]), OWNER, OWNER_CALENDAR);
    expect(events.findById(event.id, OWNER)?.recurrence_rule).toBe(rule);
    const expected = [0, 2, 4].flatMap((day) => {
      const start = new Date(Date.parse(event.start_at) + day * 86_400_000).toISOString();
      return [start, start];
    });
    expect(dueStarts(event)).toEqual(expected);
    materializer.materializeUpcomingRecurringReminders(events);
    expect(dueStarts(event)).toEqual(expected);
    expect(reminders.getForEvent(event.id)).toHaveLength(6);
  });

  test('rebuilding a changed linked recurrence keeps cancelled exceptions out of reminders', async () => {
    const event = createRecurringOwnerCopy();
    const cancelledStart = new Date(Date.parse(event.start_at) + 2 * 86_400_000).toISOString();
    events.createException(event.id, {
      user_id: OWNER,
      title: event.title,
      start_at: cancelledStart,
      timezone: event.timezone,
      original_start_at: cancelledStart,
      is_cancelled: true,
    });
    materializer.deleteForEvent(event.id);
    materializer.materializeUpcomingRecurringReminders(events);
    expect(reminders.getForEvent(event.id)).toHaveLength(8);
    await service.incrementalPull(
      apiWithEvents([googleCopy(event, { recurrence: ['RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3'] })]),
      OWNER,
      OWNER_CALENDAR,
    );
    const last = new Date(Date.parse(event.start_at) + 4 * 86_400_000).toISOString();
    expect(dueStarts(event)).toEqual([event.start_at, event.start_at, last, last]);
    materializer.materializeUpcomingRecurringReminders(events);
    expect(dueStarts(event)).toEqual([event.start_at, event.start_at, last, last]);
  });

  test('moving a linked recurring event rebuilds the whole upcoming reminder window', async () => {
    const event = createRecurringOwnerCopy();
    const movedStart = new Date(Date.parse(event.start_at) + 7_200_000).toISOString();
    const movedEnd = new Date(Date.parse(event.end_at!) + 7_200_000).toISOString();
    await service.incrementalPull(
      apiWithEvents([
        googleCopy(event, {
          start: { dateTime: movedStart, timeZone: 'UTC' },
          end: { dateTime: movedEnd, timeZone: 'UTC' },
        }),
      ]),
      OWNER,
      OWNER_CALENDAR,
    );
    const expected = [0, 1, 2, 3, 4].flatMap((day) => {
      const start = new Date(Date.parse(movedStart) + day * 86_400_000).toISOString();
      return [start, start];
    });
    expect(dueStarts(event)).toEqual(expected);
    materializer.materializeUpcomingRecurringReminders(events);
    expect(dueStarts(event)).toEqual(expected);
    expect(reminders.getForEvent(event.id)).toHaveLength(10);
  });

  test('an echo with the recorded etag cannot undo an unsent local edit', async () => {
    const event = createOwnerCopy();
    events.update(event.id, OWNER, { title: 'New local title' });
    events.updateSyncFields(event.id, { sync_status: 'pending_push' });
    await service.incrementalPull(apiWithEvents([googleCopy(event, { etag: '"before"' })]), OWNER, OWNER_CALENDAR);
    expect(events.findById(event.id, OWNER)?.title).toBe('New local title');
    expect(events.findById(event.id, OWNER)?.sync_status).toBe('pending_push');
    expect(sync.getRecentLogs(OWNER, 10)).toEqual([]);
  });

  test('a new etag with unchanged projected fields preserves the verified place and emits no update', async () => {
    const event = createOwnerCopy();
    await service.incrementalPull(apiWithEvents([googleCopy(event)]), OWNER, OWNER_CALENDAR);
    const saved = events.findById(event.id, OWNER)!;
    expect(saved.google_etag).toBe('"after"');
    expect(saved.location).toBe('cafe');
    expect(saved.location_verified).toBe(1);
    expect(sync.getRecentLogs(OWNER, 10)).toEqual([]);
    expect(notifications).toEqual([]);
  });

  test('a linked Google location edit invalidates the old verified address', async () => {
    const event = createOwnerCopy();
    await service.incrementalPull(apiWithEvents([googleCopy(event, { location: 'New place' })]), OWNER, OWNER_CALENDAR);
    const saved = events.findById(event.id, OWNER)!;
    expect(saved.location).toBe('New place');
    expect(saved.location_verified).toBe(0);
    expect(saved.resolved_address).toBeNull();
  });

  test('unlinked, mismatched and foreign-calendar markers cannot import or edit a local row', async () => {
    const event = createOwnerCopy();
    const unknown = googleCopy(event, { id: 'unlinked-copy', summary: 'Untrusted copy' });
    const mismatch = googleCopy(event, {
      summary: 'Mismatched id',
      extendedProperties: { private: { [BOT_EVENT_MARKER]: String(event.id + 1) } },
    });
    await service.incrementalPull(apiWithEvents([unknown, mismatch]), OWNER, OWNER_CALENDAR);
    await service.incrementalPull(
      apiWithEvents([googleCopy(event, { summary: 'Wrong calendar' })]),
      OWNER,
      'other-calendar',
    );
    expect(events.findById(event.id, OWNER)?.title).toBe('Original event');
    expect(db.query('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 1 });
    expect(sync.getRecentLogs(OWNER, 10)).toEqual([]);
  });

  for (const calendarId of ['primary', GUEST_CALENDAR]) {
    test(`a participant edit via ${calendarId} becomes one proposal and never rewrites the owner`, async () => {
      const event = createOwnerCopy();
      participants.add(event.id, GUEST, 'accepted');
      copies.upsert(GUEST, event.id, {
        google_event_id: 'guest-copy',
        google_calendar_id: calendarId,
        google_etag: '"before"',
        sync_status: 'synced',
      });
      const api = apiWithEvents([googleCopy(event, { id: 'guest-copy', summary: 'Suggested title' })]);
      await service.incrementalPull(api, GUEST, GUEST_CALENDAR);
      const proposal = proposals.getPendingByProposerAndEvent(GUEST, event.id);
      expect(proposal?.changes).toBe('[{"field":"title","oldValue":"Original event","newValue":"Suggested title"}]');
      expect(events.findById(event.id, OWNER)?.title).toBe('Original event');
      expect(copies.getByUserAndEvent(GUEST, event.id)?.google_etag).toBe('"after"');
      expect(db.query('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 1 });
      await service.incrementalPull(api, GUEST, GUEST_CALENDAR);
      expect(notifications).toHaveLength(1);
      expect(db.query('SELECT COUNT(*) AS n FROM edit_proposals').get()).toEqual({ n: 1 });
    });
  }

  test('participant copy in another calendar is ignored even when it carries the known event id', async () => {
    const event = createOwnerCopy();
    participants.add(event.id, GUEST, 'accepted');
    copies.upsert(GUEST, event.id, { google_event_id: 'guest-copy', google_etag: '"before"', sync_status: 'synced' });
    await service.incrementalPull(
      apiWithEvents([googleCopy(event, { id: 'guest-copy', summary: 'Wrong calendar' })]),
      GUEST,
      'other-calendar',
    );
    expect(proposals.getPendingByProposerAndEvent(GUEST, event.id)).toBeNull();
    expect(db.query('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 1 });
    expect(notifications).toEqual([]);
  });

  test('an all-day change without a timezone preserves the linked event timezone', async () => {
    const original = createOwnerCopy();
    events.update(original.id, OWNER, { timezone: 'Europe/Belgrade' });
    const event = events.findById(original.id, OWNER)!;
    const day = event.start_at.slice(0, 10);
    const endDay = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    await service.incrementalPull(
      apiWithEvents([googleCopy(event, { start: { date: day }, end: { date: endDay } })]),
      OWNER,
      OWNER_CALENDAR,
    );
    const saved = events.findById(event.id, OWNER)!;
    expect(saved.all_day).toBe(1);
    expect(saved.timezone).toBe('Europe/Belgrade');
    expect(saved.start_at).toBe(day);
  });

  test('equivalent timestamp spellings do not turn a title edit into a time edit', async () => {
    const event = createOwnerCopy();
    await service.incrementalPull(
      apiWithEvents([
        googleCopy(event, {
          summary: 'Renamed',
          start: { dateTime: event.start_at.replace('Z', '+00:00'), timeZone: 'UTC' },
          end: { dateTime: event.end_at!.replace('Z', '+00:00'), timeZone: 'UTC' },
        }),
      ]),
      OWNER,
      OWNER_CALENDAR,
    );
    expect(events.findById(event.id, OWNER)?.start_at).toBe(event.start_at);
    expect(events.findById(event.id, OWNER)?.title).toBe('Renamed');
    // The fixture has one explicit reminder; a time edit would rematerialize the two defaults.
    expect(reminders.getForEvent(event.id)).toHaveLength(1);
  });

  test('a marked echo of a pending local push never reports a conflict with identical state', async () => {
    const event = createOwnerCopy();
    events.updateSyncFields(event.id, { sync_status: 'pending_push' });
    await service.incrementalPull(
      apiWithEvents([
        googleCopy(event, {
          updated: new Date(Date.now() + 60_000).toISOString(),
        }),
      ]),
      OWNER,
      OWNER_CALENDAR,
    );
    expect(notifications).toEqual([]);
    expect(sync.getRecentLogs(OWNER, 10).filter((entry) => entry.action === 'conflict_resolve')).toEqual([]);
    expect(events.findById(event.id, OWNER)?.sync_status).toBe('pending_push');
    expect(events.findById(event.id, OWNER)?.title).toBe(event.title);
    expect(jobs).toEqual([]);
  });

  test('a newer metadata echo cannot revert a pending local edit', async () => {
    const old = createOwnerCopy();
    events.update(old.id, OWNER, { title: 'Pending local edit' });
    events.updateSyncFields(old.id, { sync_status: 'pending_push' });
    await service.incrementalPull(
      apiWithEvents([
        googleCopy(old, {
          updated: new Date(Date.now() + 60_000).toISOString(),
          colorId: '2',
        }),
      ]),
      OWNER,
      OWNER_CALENDAR,
    );
    expect(events.findById(old.id, OWNER)?.title).toBe('Pending local edit');
    expect(events.findById(old.id, OWNER)?.sync_status).toBe('pending_push');
    expect(notifications).toEqual([]);
  });

  test.each([
    'pending_push',
    'push_failed',
  ] as const)('a participant metadata echo cannot propose reverting a %s copy', async (status) => {
    const old = createOwnerCopy();
    events.update(old.id, OWNER, { title: 'New shared title' });
    events.updateSyncFields(old.id, { sync_status: 'synced' });
    participants.add(old.id, GUEST, 'accepted');
    copies.upsert(GUEST, old.id, { google_event_id: 'guest-copy', google_etag: '"before"', sync_status: status });
    await service.incrementalPull(
      apiWithEvents([
        googleCopy(old, {
          id: 'guest-copy',
          updated: new Date(Date.now() + 60_000).toISOString(),
          colorId: '2',
        }),
      ]),
      GUEST,
      GUEST_CALENDAR,
    );
    expect(proposals.getPendingByProposerAndEvent(GUEST, old.id)).toBeNull();
    expect(notifications).toEqual([]);
  });

  test('queuing a participant update marks its old copy pending before a metadata echo can become a proposal', async () => {
    const old = createOwnerCopy();
    participants.add(old.id, GUEST, 'accepted');
    copies.upsert(GUEST, old.id, { google_event_id: 'guest-copy', google_etag: '"before"', sync_status: 'synced' });
    await service.incrementalPull(
      apiWithEvents([googleCopy(old, { summary: 'Updated owner title' })]),
      OWNER,
      OWNER_CALENDAR,
    );
    expect(copies.getByUserAndEvent(GUEST, old.id)?.sync_status).toBe('pending_push');
    const noticeCount = notifications.length;
    await service.incrementalPull(
      apiWithEvents([googleCopy(old, { id: 'guest-copy', colorId: '2' })]),
      GUEST,
      GUEST_CALENDAR,
    );
    expect(proposals.getPendingByProposerAndEvent(GUEST, old.id)).toBeNull();
    expect(notifications).toHaveLength(noticeCount);
  });

  test.each([
    'owner',
    'participant',
  ] as const)('a %s marked copy with an unmatched version is not an edit baseline', async (kind) => {
    const event = createOwnerCopy();
    if (kind === 'participant') {
      participants.add(event.id, GUEST, 'accepted');
      copies.upsert(GUEST, event.id, { google_event_id: 'guest-copy', google_etag: '"before"', sync_status: 'synced' });
    }
    await service.incrementalPull(
      apiWithEvents([
        googleCopy(event, {
          id: kind === 'owner' ? 'owner-copy' : 'guest-copy',
          summary: 'Stale version title',
          extendedProperties: { private: { [BOT_EVENT_MARKER]: String(event.id), hypercalendarbot_version: '17' } },
        }),
      ]),
      kind === 'owner' ? OWNER : GUEST,
      kind === 'owner' ? OWNER_CALENDAR : GUEST_CALENDAR,
    );
    expect(events.findById(event.id, OWNER)?.title).toBe(event.title);
    expect(proposals.getPendingByProposerAndEvent(GUEST, event.id)).toBeNull();
    expect(notifications).toEqual([]);
  });

  test.each([
    'owner',
    'participant',
  ] as const)('an unmarked old Google %s copy cannot overwrite a terminal failed push', async (kind) => {
    const old = createOwnerCopy();
    events.update(old.id, OWNER, { title: 'Unsynced local title' });
    events.updateSyncFields(old.id, { sync_status: kind === 'owner' ? 'push_failed' : 'synced' });
    if (kind === 'participant') {
      participants.add(old.id, GUEST, 'accepted');
      copies.upsert(GUEST, old.id, {
        google_event_id: 'guest-copy',
        google_etag: '"before"',
        sync_status: 'push_failed',
      });
    }
    await service.incrementalPull(
      apiWithEvents([
        googleCopy(old, {
          id: kind === 'owner' ? 'owner-copy' : 'guest-copy',
          extendedProperties: undefined,
        }),
      ]),
      kind === 'owner' ? OWNER : GUEST,
      kind === 'owner' ? OWNER_CALENDAR : GUEST_CALENDAR,
    );
    expect(events.findById(old.id, OWNER)?.title).toBe('Unsynced local title');
    expect(
      kind === 'owner'
        ? events.findById(old.id, OWNER)?.sync_status
        : copies.getByUserAndEvent(GUEST, old.id)?.sync_status,
    ).toBe('push_failed');
    expect(proposals.getPendingByProposerAndEvent(GUEST, old.id)).toBeNull();
    expect(notifications).toEqual([]);
  });

  test.each([
    'pending_push',
    'push_failed',
  ] as const)('a synced participant echo cannot revert a %s master read through the real repository', async (status) => {
    const old = createOwnerCopy();
    events.update(old.id, OWNER, { title: 'Unsettled master title' });
    events.updateSyncFields(old.id, { sync_status: status });
    participants.add(old.id, GUEST, 'accepted');
    copies.upsert(GUEST, old.id, { google_event_id: 'guest-copy', google_etag: '"before"', sync_status: 'synced' });
    // This shared read intentionally excludes synchronization metadata.
    expect(Object.hasOwn(events.findByIdUnfiltered(old.id)!, 'sync_status')).toBe(false);
    await service.incrementalPull(
      apiWithEvents([googleCopy(old, { id: 'guest-copy', colorId: '2' })]),
      GUEST,
      GUEST_CALENDAR,
    );
    expect(proposals.getPendingByProposerAndEvent(GUEST, old.id)).toBeNull();
    expect(notifications).toEqual([]);
    expect(events.findById(old.id, OWNER)?.sync_status).toBe(status);
  });

  test('a pending local edit wins over an older Google change even with a different etag', async () => {
    const event = createOwnerCopy();
    events.update(event.id, OWNER, { title: 'Pending local edit' });
    events.updateSyncFields(event.id, { sync_status: 'pending_push' });
    await service.incrementalPull(
      apiWithEvents([
        googleCopy(event, { summary: 'Older Google edit', updated: new Date(Date.now() - 3_600_000).toISOString() }),
      ]),
      OWNER,
      OWNER_CALENDAR,
    );
    expect(events.findById(event.id, OWNER)?.title).toBe('Pending local edit');
    expect(events.findById(event.id, OWNER)?.sync_status).toBe('pending_push');
  });

  test('a participant echo with a changed etag preserves the formatted place without proposing it', async () => {
    const event = createOwnerCopy();
    participants.add(event.id, GUEST, 'accepted');
    copies.upsert(GUEST, event.id, { google_event_id: 'guest-copy', google_etag: '"before"', sync_status: 'synced' });
    await service.incrementalPull(apiWithEvents([googleCopy(event, { id: 'guest-copy' })]), GUEST, GUEST_CALENDAR);
    expect(proposals.getPendingByProposerAndEvent(GUEST, event.id)).toBeNull();
    expect(copies.getByUserAndEvent(GUEST, event.id)?.google_etag).toBe('"after"');
    expect(notifications).toEqual([]);
  });

  test('full sync after token expiry applies a linked marked edit without importing its copy', async () => {
    const event = createOwnerCopy();
    await service.initialSync(
      apiWithEvents([googleCopy(event, { summary: 'Changed before token reset' })]),
      OWNER,
      OWNER_CALENDAR,
      { removeAbsent: true },
    );
    expect(events.findById(event.id, OWNER)?.title).toBe('Changed before token reset');
    expect(db.query('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 1 });
    expect(calendars.getCalendarByGoogleId(OWNER, OWNER_CALENDAR)?.sync_token).toBe('next-token');
  });
});
