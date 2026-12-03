import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { InlineKeyboard } from 'gramio';
import { t } from '../../src/config/constants.ts';
import { ActionLogRepository } from '../../src/database/repositories/action-log.repository.ts';
import { CalendarProposalRepository } from '../../src/database/repositories/calendar-proposal.repository.ts';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { GoogleCalendarRepository } from '../../src/database/repositories/google-calendar.repository.ts';
import { GroupMemberRepository } from '../../src/database/repositories/group-member.repository.ts';
import { ParticipantRepository } from '../../src/database/repositories/participant.repository.ts';
import { SecretaryRepository } from '../../src/database/repositories/secretary.repository.ts';
import type { CalendarEvent } from '../../src/database/types.ts';
import * as confirmations from '../../src/services/ai/delete-confirmation.ts';
import { _resetToolThrottleForTest, executeTool } from '../../src/services/ai/tool-executor.ts';
import type { AgentContext, GroupCapability } from '../../src/services/ai/types.ts';
import { partialOf } from '../services/ai/partial-stubs.ts';
import { createEventToolFixture, type EventToolFixture } from '../services/ai/tool-handlers/events-fixtures.ts';

const ACTOR = 791035;
const PARTICIPANT = 791036;
const OWNER = 791037;
const GROUP = -100791035;
const MONDAY = '2026-11-23T10:30:00.000Z';
const WEDNESDAY = '2026-11-25T10:30:00.000Z';
const THURSDAY = '2026-11-26T10:30:00.000Z';
const RANGE_END = '2026-12-03T00:00:00.000Z';

interface Sent {
  chatId: number;
  text: string;
  keyboard: InlineKeyboard;
}

interface Scheduled {
  route: 'owner' | 'participant';
  userId: number;
  eventId: number;
  action: 'create' | 'update' | 'delete';
}

describe('shared occurrence deletion refuses before offering or consuming confirmation', () => {
  let fixture: EventToolFixture;
  let repo: EventRepository;
  let participants: ParticipantRepository;
  let sent: Sent[];
  let scheduled: Scheduled[];

  beforeEach(() => {
    setSystemTime(new Date('2026-11-23T08:00:00.000Z'));
    _resetToolThrottleForTest();
    fixture = createEventToolFixture();
    for (const id of [ACTOR, PARTICIPANT, OWNER]) {
      fixture.ctx.userRepo.create({ telegram_id: id, timezone: 'Europe/Belgrade', language: 'en' });
    }
    fixture.ctx.user = fixture.ctx.userRepo.findByTelegramId(ACTOR)!;
    fixture.ctx.chatId = ACTOR;
    fixture.ctx.actionLogRepo = new ActionLogRepository(fixture.db);
    repo = new EventRepository(fixture.db);
    participants = new ParticipantRepository(fixture.db);
    fixture.ctx.participantRepo = participants;
    sent = [];
    scheduled = [];
    fixture.ctx.sender = {
      sendMessage: async () => ({ message_id: 1 }),
      editMessageText: async () => {},
      sendMessageWithKeyboard: async (chatId, text, keyboard) => {
        sent.push({ chatId, text, keyboard });
        return { message_id: 2 };
      },
    };
    fixture.ctx.google = {
      googleCalendarRepo: new GoogleCalendarRepository(fixture.db),
      schedulePush: async (userId, eventId, action) => {
        scheduled.push({ route: 'owner', userId, eventId, action });
      },
      scheduleParticipantPush: async (userId, eventId, action) => {
        scheduled.push({ route: 'participant', userId, eventId, action });
      },
    };
    fixture.db
      .query('INSERT INTO group_chats (chat_id, title, added_by) VALUES (?, ?, ?)')
      .run(GROUP, 'Synthetic group', ACTOR);
    const groupMemberRepo = new GroupMemberRepository(fixture.db);
    groupMemberRepo.upsert(GROUP, ACTOR);
    groupMemberRepo.upsert(GROUP, PARTICIPANT);
    fixture.ctx.group = partialOf<GroupCapability>('group', { groupMemberRepo });
  });

  afterEach(() => {
    confirmations.cancelDeleteConfirmations(ACTOR, ACTOR);
    confirmations.cancelDeleteConfirmations(ACTOR, GROUP);
    fixture.db.close();
    setSystemTime();
  });

  function context(group = false): AgentContext {
    return { ...fixture.ctx, isGroup: group, groupChatId: group ? GROUP : undefined, chatId: group ? GROUP : ACTOR };
  }

  function seriesAndChild(group = false, owner = ACTOR) {
    const ownership = group ? { owner_type: 'group' as const, group_id: GROUP } : {};
    const series = repo.create({
      user_id: owner,
      title: 'Synthetic recurring lesson',
      start_at: MONDAY,
      end_at: '2026-11-23T11:30:00.000Z',
      timezone: 'Europe/Belgrade',
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
      ...ownership,
    });
    const child = repo.createException(series.id, {
      user_id: owner,
      title: series.title,
      start_at: THURSDAY,
      end_at: '2026-11-26T11:30:00.000Z',
      timezone: 'Europe/Belgrade',
      original_start_at: WEDNESDAY,
      ...ownership,
    });
    return { series, child };
  }

  function ordinaryGroup() {
    return repo.create({
      user_id: ACTOR,
      title: 'Synthetic unrelated group event',
      start_at: '2026-11-24T12:00:00.000Z',
      timezone: 'Europe/Belgrade',
      owner_type: 'group',
      group_id: GROUP,
    });
  }

  function calendarState() {
    const events = fixture.db.query<CalendarEvent, []>('SELECT * FROM events ORDER BY id').all();
    return {
      events,
      participants: events.flatMap((event) => participants.getByEvent(event.id)),
      reminders: events.flatMap((event) => fixture.ctx.eventReminderRepo.getForEvent(event.id)),
      personal: fixture.ctx.eventService.getEventsInRange(ACTOR, MONDAY, RANGE_END),
      delegated: fixture.ctx.eventService.getEventsInRange(OWNER, MONDAY, RANGE_END),
      group: fixture.ctx.eventService.getEventsInRangeForGroup(GROUP, MONDAY, RANGE_END),
    };
  }

  async function expectRefusal(
    ctx: AgentContext,
    tool: 'ask_user' | 'delete_event',
    input: Parameters<typeof executeTool>[2],
    error: string = t(ctx.user.language).aiTools.events.occurrenceSharedUnsupported,
  ) {
    const before = calendarState();
    const issue = spyOn(confirmations, 'issueDeleteConfirmation');
    const render = spyOn(confirmations, 'renderDeleteConfirmation');
    try {
      const result = await executeTool(ctx, tool, input);
      expect(result).toMatchObject({ success: false, disposition: 'failed', mutationState: 'not_applied', error });
      expect(result.effect).toBeUndefined();
      expect(result.output).toBeUndefined();
      expect(result.awaitingInput).toBeUndefined();
      expect(calendarState()).toEqual(before);
      expect(issue).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      expect(scheduled).toEqual([]);
    } finally {
      issue.mockRestore();
      render.mockRestore();
    }
  }

  function askInput(eventIds: number[]) {
    return { question: 'Delete these events?', options: ['Delete', 'Cancel'], event_ids: eventIds };
  }

  async function askTargets(ctx: AgentContext, eventId: number) {
    const result = await executeTool(ctx, 'ask_user', askInput([eventId]));
    expect(result).toMatchObject({ success: true, mutationState: 'not_applied', awaitingInput: { kind: 'chat' } });
    expect(sent).toHaveLength(1);
    const button = sent[0]?.keyboard
      .toJSON()
      .inline_keyboard.flat()
      .find((item) => 'callback_data' in item);
    if (!button || !('callback_data' in button)) throw new Error('No delete confirmation button');
    const token = String(button.callback_data).split(':')[1];
    if (!token) throw new Error('No delete confirmation token');
    const targets = confirmations.takeDeleteConfirmation(token, ACTOR, ctx.chatId);
    if (!targets) throw new Error('The owner could not claim the delete confirmation');
    return targets;
  }

  function grantWholeEvent(ctx: AgentContext, event: CalendarEvent) {
    const target: confirmations.DeleteTarget = {
      eventId: event.id,
      scope: 'group',
      title: event.title,
      startAt: event.start_at,
      endAt: event.end_at,
      allDay: false,
      recurring: event.recurrence_rule !== null,
      past: false,
    };
    const token = confirmations.issueDeleteConfirmation(ACTOR, ctx.chatId, [target]);
    const selected = confirmations.takeDeleteConfirmation(token, ACTOR, ctx.chatId);
    if (!selected) throw new Error('The owner could not confirm the synthetic event');
    confirmations.approveDeletes(ACTOR, ctx.chatId, selected);
  }

  test('ask_user rejects a group child before issuing a date-scoped deletion confirmation', async () => {
    const { child } = seriesAndChild(true);
    await expectRefusal(context(true), 'ask_user', askInput([child.id]));
  });

  test.each([
    'accepted',
    'pending',
  ] as const)('ask_user rejects a personal child whose parent has an %s participant', async (status) => {
    const { series, child } = seriesAndChild();
    participants.add(series.id, PARTICIPANT, status);
    await expectRefusal(context(), 'ask_user', askInput([child.id]));
  });

  test('an unsupported occurrence rejects the complete mixed confirmation set', async () => {
    const ordinary = ordinaryGroup();
    const { child } = seriesAndChild(true);
    await expectRefusal(context(true), 'ask_user', askInput([ordinary.id, child.id]));
    expect(confirmations.consumeDeleteApproval(ACTOR, GROUP, ordinary.id)).toBe(false);
  });

  test('missing targets retain precedence over unsupported occurrences', async () => {
    const { child } = seriesAndChild(true);
    await expectRefusal(
      context(true),
      'ask_user',
      askInput([child.id, 999999]),
      t('en').aiTools.meta.deleteTargetsNotFound('999999'),
    );
  });

  test('a direct group child cannot consume a genuine whole-event grant or schedule fan-out', async () => {
    const { child } = seriesAndChild(true);
    const ctx = context(true);
    grantWholeEvent(ctx, child);
    await expectRefusal(ctx, 'delete_event', { event_id: child.id, scope: 'group' });
    expect(confirmations.consumeDeleteApproval(ACTOR, GROUP, child.id)).toBe(true);
  });

  test('same-run creation does not authorize deleting a group child', async () => {
    const { child } = seriesAndChild(true);
    await expectRefusal({ ...context(true), createdEventIds: new Set([child.id]) }, 'delete_event', {
      event_id: child.id,
    });
  });

  test('an intent workflow cannot bypass the group child boundary', async () => {
    const { child } = seriesAndChild(true);
    await expectRefusal({ ...context(true), toolOrigin: 'intent_workflow' }, 'delete_event', {
      event_id: child.id,
      scope: 'group',
    });
  });

  test('personal occurrence confirmation keeps the original instant and cancels only that occurrence', async () => {
    const { series, child } = seriesAndChild();
    const ctx = context();
    const targets = await askTargets(ctx, child.id);
    expect(targets).toEqual([
      expect.objectContaining({
        eventId: series.id,
        occurrenceStartAt: WEDNESDAY,
        scope: 'personal',
        startAt: THURSDAY,
      }),
    ]);
    confirmations.approveDeletes(ACTOR, ACTOR, targets);
    const result = await executeTool(ctx, 'delete_event', {
      event_id: series.id,
      scope: 'personal',
      occurrence_start_at: WEDNESDAY,
    });
    expect(result).toMatchObject({ success: true, mutationState: 'confirmed', effect: { kind: 'event_deleted' } });
    expect(repo.findById(series.id, ACTOR)).toEqual(series);
    expect(repo.findForSync(child.id, ACTOR)).toMatchObject({
      id: child.id,
      parent_event_id: series.id,
      original_start_at: WEDNESDAY,
      is_cancelled: 1,
      is_deleted: 0,
    });
    expect(
      fixture.ctx.eventService.getEventsInRange(ACTOR, MONDAY, RANGE_END).map((item) => item.occurrence_start),
    ).toEqual([MONDAY, '2026-11-30T10:30:00.000Z', '2026-12-02T10:30:00.000Z']);
    expect(scheduled).toEqual([{ route: 'owner', userId: ACTOR, eventId: child.id, action: 'update' }]);
  });

  test('declined participants do not block personal occurrence confirmation', async () => {
    const { series, child } = seriesAndChild();
    participants.add(series.id, PARTICIPANT, 'declined');
    const targets = await askTargets(context(), child.id);
    expect(targets[0]).toMatchObject({ eventId: series.id, occurrenceStartAt: WEDNESDAY });
  });

  test('the execution-time participant guard still refuses a newly shared confirmed occurrence', async () => {
    const { series, child } = seriesAndChild();
    const ctx = context();
    const targets = await askTargets(ctx, child.id);
    confirmations.approveDeletes(ACTOR, ACTOR, targets);
    sent.length = 0;
    participants.add(series.id, PARTICIPANT, 'accepted');
    await expectRefusal(ctx, 'delete_event', {
      event_id: series.id,
      scope: 'personal',
      occurrence_start_at: WEDNESDAY,
    });
    expect(confirmations.consumeDeleteApproval(ACTOR, ACTOR, series.id, Date.now(), WEDNESDAY)).toBe(true);
  });

  test('a secretary checks participants relative to the calendar owner before offering confirmation', async () => {
    const { series, child } = seriesAndChild(false, OWNER);
    const secretaryRepo = new SecretaryRepository(fixture.db);
    const record = secretaryRepo.upsert({ owner_id: OWNER, secretary_id: ACTOR, permission: 'write' });
    secretaryRepo.updateStatus(record.id, 'active');
    const ctx = {
      ...context(),
      secretary: {
        secretaryRepo,
        secretaryForLine: undefined,
        calendarProposalRepo: new CalendarProposalRepository(fixture.db),
      },
    };
    participants.add(series.id, ACTOR, 'accepted');
    await expectRefusal(ctx, 'ask_user', askInput([child.id]));
    participants.delete(series.id, ACTOR);
    participants.add(series.id, OWNER, 'accepted');
    const targets = await askTargets(ctx, child.id);
    expect(targets[0]).toMatchObject({ eventId: series.id, occurrenceStartAt: WEDNESDAY, ownerId: OWNER });
  });

  test('an explicitly confirmed whole-group-series delete retains its scope and unrelated event', async () => {
    const { series } = seriesAndChild(true);
    const other = ordinaryGroup();
    const ctx = context(true);
    const targets = await askTargets(ctx, series.id);
    expect(targets[0]).toMatchObject({ eventId: series.id, scope: 'group', recurring: true });
    expect(targets[0]?.occurrenceStartAt).toBeUndefined();
    confirmations.approveDeletes(ACTOR, GROUP, targets);
    const result = await executeTool(ctx, 'delete_event', { event_id: series.id, scope: 'group' });
    expect(result).toMatchObject({ success: true, mutationState: 'confirmed', effect: { kind: 'event_deleted' } });
    expect(repo.findByIdInGroup(series.id, GROUP)).toBeNull();
    expect(repo.findByIdInGroup(other.id, GROUP)).toEqual(other);
    expect(
      fixture.ctx.eventService.getEventsInRangeForGroup(GROUP, MONDAY, RANGE_END).map((item) => item.event.id),
    ).toEqual([other.id]);
    expect(scheduled).toEqual([
      { route: 'participant', userId: ACTOR, eventId: series.id, action: 'delete' },
      { route: 'participant', userId: PARTICIPANT, eventId: series.id, action: 'delete' },
    ]);
  });

  test('an ordinary group event still deletes after its exact confirmation', async () => {
    const ordinary = ordinaryGroup();
    const ctx = context(true);
    const targets = await askTargets(ctx, ordinary.id);
    confirmations.approveDeletes(ACTOR, GROUP, targets);
    const result = await executeTool(ctx, 'delete_event', { event_id: ordinary.id, scope: 'group' });
    expect(result).toMatchObject({ success: true, effect: { kind: 'event_deleted' } });
    expect(repo.findByIdInGroup(ordinary.id, GROUP)).toBeNull();
    expect(scheduled).toHaveLength(2);
  });
});
