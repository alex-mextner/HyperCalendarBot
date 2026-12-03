import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { GroupChatRepository } from '../../../src/database/repositories/group-chat.repository.ts';
import { GroupMemberRepository } from '../../../src/database/repositories/group-member.repository.ts';
import type { CalendarEvent } from '../../../src/database/types.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import { movedExceptionOccurrences } from '../../../src/services/event/free-slots.ts';
import { expandRecurrence } from '../../../src/services/event/recurrence.ts';
import { flushCreationPreviews, recordCreationPreview } from '../../../src/services/image/creation-preview.ts';
import { weekImageJob } from '../../../src/services/image/render-week.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture, USER_ID } from '../ai/tool-handlers/events-fixtures.ts';

const GROUP_ID = -10;
const NOW = '2026-12-02T09:30:00Z';
const CURRENT_START = '2026-12-02T09:00:00Z';
const OUTSIDE_START = '2026-11-18T09:00:00Z';
let fixture: EventToolFixture;
let repository: EventRepository;
let members: GroupMemberRepository;

beforeEach(() => {
  setSystemTime(new Date(NOW));
  fixture = createEventToolFixture();
  repository = new EventRepository(fixture.db);
  members = new GroupMemberRepository(fixture.db);
  fixture.ctx.eventService = new EventService({ eventRepo: repository, groupMemberRepo: members });
  new GroupChatRepository(fixture.db).upsertGroup({ chat_id: GROUP_ID, added_by: USER_ID });
  joinGroup(USER_ID);
});

afterEach(async () => {
  await fixture.ctx.imageDelivery?.whenIdle();
  fixture.db.close();
  setSystemTime();
});

function joinGroup(userId: number): void {
  members.upsert(GROUP_ID, userId);
  // SQLite's wall clock is independent of bun:test's frozen JavaScript clock.
  fixture.db
    .prepare('UPDATE group_members SET joined_at = ? WHERE chat_id = ? AND user_id = ?')
    .run('2026-01-01T00:00:00Z', GROUP_ID, userId);
}

function createSeries(scope: 'personal' | 'group', original: string): CalendarEvent {
  return fixture.ctx.eventService.createEvent({
    user_id: USER_ID,
    title: 'Original series',
    start_at: original,
    end_at: new Date(Date.parse(original) + 60 * 60 * 1000).toISOString(),
    recurrence_rule: 'FREQ=WEEKLY;COUNT=1',
    timezone: 'UTC',
    owner_type: scope === 'group' ? 'group' : 'user',
    group_id: scope === 'group' ? GROUP_ID : undefined,
  });
}

function edit(
  template: CalendarEvent,
  original: string,
  title: string,
  start: string,
  end: string | null,
): CalendarEvent {
  const exception = fixture.ctx.eventService.editOccurrence(template.id, original, template.user_id);
  if (!exception) throw new Error('The actual occurrence edit did not create an exception');
  const updated = fixture.ctx.eventService.updateEvent(exception.id, template.user_id, {
    title,
    start_at: start,
    end_at: end,
  });
  if (!updated) throw new Error('The actual occurrence update failed');
  return updated;
}

function currentWeek(scope: 'personal' | 'group') {
  const service = fixture.ctx.eventService;
  return scope === 'group'
    ? service.getEventsForWeekForGroup(GROUP_ID, new Date(NOW), 'UTC')
    : service.getEventsForWeek(USER_ID, new Date(NOW), 'UTC');
}

const exceptionCases = [
  { scope: 'personal', placement: 'expanded' },
  { scope: 'personal', placement: 'moved' },
  { scope: 'group', placement: 'expanded' },
  { scope: 'group', placement: 'moved' },
] as const;

test.each([
  'template',
  'expanded',
  'moved',
] as const)('a recurring point fades at its stated end while an unstated end keeps its display hour: %s', (placement) => {
  const original = placement === 'moved' ? OUTSIDE_START : CURRENT_START;
  let pointId = 0;
  let missingId = 0;
  for (const title of ['Point reminder', 'No stated end']) {
    const template = fixture.ctx.eventService.createEvent({
      user_id: USER_ID,
      title,
      start_at: original,
      end_at: title === 'Point reminder' ? original : undefined,
      timezone: 'UTC',
      recurrence_rule: 'FREQ=WEEKLY;COUNT=1',
    });
    const visible = placement === 'template' ? template : edit(template, original, title, CURRENT_START, null);
    if (title === 'Point reminder') pointId = visible.id;
    else missingId = visible.id;
  }
  const occurrences = currentWeek('personal');
  const job = weekImageJob(occurrences, '2026-11-30', 'UTC', 'en', USER_ID, undefined, {
    now: new Date(NOW),
    highlightedEventIds: new Set([pointId]),
  });
  if (job.type !== 'weekly-overview') throw new Error('Expected the real weekly render job');
  expect(
    Object.fromEntries(
      job.data.days
        .flatMap((day) => day.events)
        .map((event) => [event.id, { past: event.isPast, highlighted: event.isHighlighted }]),
    ),
  ).toEqual({
    [pointId]: { past: true, highlighted: true },
    [missingId]: { past: false, highlighted: false },
  });
  expect(occurrences.find((occurrence) => occurrence.event.id === pointId)?.occurrence_end).toBe(
    '2026-12-02T09:00:00.000Z',
  );
  expect(occurrences.find((occurrence) => occurrence.event.title === 'No stated end')?.occurrence_end).toBeNull();
  const later = weekImageJob(occurrences, '2026-11-30', 'UTC', 'en', USER_ID, undefined, {
    now: new Date('2026-12-02T10:00:00Z'),
  });
  if (later.type !== 'weekly-overview') throw new Error('Expected the real weekly render job');
  expect(later.data.days.flatMap((day) => day.events).every((event) => event.isPast)).toBe(true);
});

test.each([...exceptionCases])('only the latest edit of the same original occurrence is in the week: %j', ({
  scope,
  placement,
}) => {
  const original = placement === 'moved' ? OUTSIDE_START : CURRENT_START;
  const template = createSeries(scope, original);
  edit(template, original, 'First edit', '2026-12-02T10:00:00Z', '2026-12-02T11:00:00Z');
  const latest = edit(template, original, 'Latest edit', '2026-12-02T12:00:00Z', '2026-12-02T13:00:00Z');
  expect(
    currentWeek(scope).map((occurrence) => [
      occurrence.event.id,
      occurrence.event.title,
      occurrence.occurrence_start,
      occurrence.occurrence_end,
    ]),
  ).toEqual([[latest.id, 'Latest edit', '2026-12-02T12:00:00Z', '2026-12-02T13:00:00Z']]);
});

test.each([...exceptionCases])('cancelling an edited occurrence does not resurrect the old edit: %j', ({
  scope,
  placement,
}) => {
  const original = placement === 'moved' ? OUTSIDE_START : CURRENT_START;
  const template = createSeries(scope, original);
  edit(template, original, 'Cancelled edit', '2026-12-02T10:00:00Z', '2026-12-02T11:00:00Z');
  expect(fixture.ctx.eventService.cancelOccurrence(template.id, USER_ID, original)).not.toBeNull();
  expect(currentWeek(scope)).toEqual([]);
});

test.each([
  'edit',
  'cancel',
] as const)('the newest stored exception wins across DST aliases even in reverse row order: %s', (action) => {
  const service = fixture.ctx.eventService;
  const template = service.createEvent({
    user_id: USER_ID,
    title: 'Belgrade series',
    start_at: '2026-01-05T11:30:00Z',
    end_at: '2026-01-05T12:30:00Z',
    timezone: 'Europe/Belgrade',
    recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO',
  });
  // Older cards used winter UTC; both spellings identify the same local March 30 occurrence.
  edit(template, '2026-03-30T11:30:00Z', 'Old DST edit', '2026-03-30T12:00:00Z', '2026-03-30T13:00:00Z');
  const latest =
    action === 'edit'
      ? edit(template, '2026-03-30T10:30:00Z', 'Current DST edit', '2026-03-30T13:00:00Z', '2026-03-30T14:00:00Z')
      : service.cancelOccurrence(template.id, USER_ID, '2026-03-30T10:30:00Z');
  if (!latest) throw new Error('The actual DST edit or cancellation failed');
  const expectedIds = action === 'edit' ? [latest.id] : [];
  const ascendingRows = repository.getExceptions(template.id).sort((a, b) => a.id - b.id);
  for (const rows of [ascendingRows, [...ascendingRows].reverse()]) {
    const expanded = expandRecurrence(template, rows, '2026-03-30T00:00:00Z', '2026-03-31T00:00:00Z');
    expect(
      [...expanded, ...movedExceptionOccurrences(template, rows, expanded)].map((occurrence) => occurrence.event.id),
    ).toEqual(expectedIds);
    expect(movedExceptionOccurrences(template, rows, []).map((occurrence) => occurrence.event.id)).toEqual(expectedIds);
  }
  expect(
    service
      .getEventsForWeek(USER_ID, new Date('2026-03-30T12:00:00Z'), 'Europe/Belgrade')
      .map((occurrence) => occurrence.event.id),
  ).toEqual(expectedIds);
});

test.each([
  'expanded',
  'moved',
] as const)('a private group preview includes an edited occurrence only for a member: %s', async (placement) => {
  const { ctx } = fixture;
  const editorId = 456;
  const outsiderId = 789;
  ctx.userRepo!.create({ telegram_id: editorId, timezone: 'UTC' });
  ctx.userRepo!.create({ telegram_id: outsiderId, timezone: 'UTC' });
  joinGroup(editorId);
  const original = placement === 'moved' ? OUTSIDE_START : CURRENT_START;
  const template = ctx.eventService.createEvent({
    user_id: editorId,
    title: 'Group series',
    start_at: original,
    end_at: new Date(Date.parse(original) + 60 * 60 * 1000).toISOString(),
    timezone: 'UTC',
    recurrence_rule: 'FREQ=WEEKLY;COUNT=1',
    owner_type: 'group',
    group_id: GROUP_ID,
    created_by: editorId,
  });
  const edited = edit(template, original, 'Edited group occurrence', '2026-12-02T10:00:00Z', '2026-12-02T11:00:00Z');
  const created = ctx.eventService.createEvent({
    user_id: editorId,
    title: 'New group event',
    start_at: '2026-12-02T12:00:00Z',
    end_at: '2026-12-02T13:00:00Z',
    timezone: 'UTC',
    owner_type: 'group',
    group_id: GROUP_ID,
    created_by: editorId,
  });
  ctx.eventService.createEvent({
    user_id: USER_ID,
    title: 'Recipient private event',
    start_at: '2026-12-02T14:00:00Z',
    timezone: 'UTC',
  });
  const jobs: ImageRenderJob[] = [];
  const photos: { chatId: number; filename: string }[] = [];
  ctx.imageDelivery = makeImageDelivery(async (job) => {
    jobs.push(job);
    return png();
  }).delivery;
  ctx.sender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
    sendPhoto: async (chatId, file) => {
      photos.push({ chatId, filename: file.name });
      return { message_id: 20 + photos.length };
    },
  };
  recordCreationPreview(ctx, created);
  await flushCreationPreviews(ctx);
  await ctx.imageDelivery.whenIdle();
  expect(jobs).toHaveLength(1);
  const job = jobs[0];
  if (job?.type !== 'weekly-overview') throw new Error('Expected the private recipient weekly overview');
  expect(
    Object.fromEntries(job.data.days.flatMap((day) => day.events).map((event) => [event.id, event.isHighlighted])),
  ).toEqual({
    [edited.id]: false,
    [created.id]: true,
  });
  expect(photos).toEqual([{ chatId: USER_ID, filename: 'week.png' }]);
  expect(currentWeek('personal').find((occurrence) => occurrence.event.id === edited.id)?.event).toEqual(
    expect.objectContaining({
      id: edited.id,
      user_id: editorId,
      title: 'Edited group occurrence',
      owner_type: 'group',
      group_id: GROUP_ID,
      original_start_at: original,
      start_at: '2026-12-02T10:00:00Z',
      end_at: '2026-12-02T11:00:00Z',
    }),
  );
  // Existing rows keep their stored identity; inheritance is a read projection, not a data migration.
  expect(repository.findById(edited.id, editorId)).toEqual(
    expect.objectContaining({ owner_type: 'user', group_id: null }),
  );
  const outsider = {
    ...ctx,
    user: ctx.userRepo!.findByTelegramId(outsiderId)!,
    chatId: outsiderId,
    creationPreview: undefined,
  };
  recordCreationPreview(outsider, created);
  await flushCreationPreviews(outsider);
  await ctx.imageDelivery.whenIdle();
  expect(jobs).toHaveLength(1);
  expect(photos).toEqual([{ chatId: USER_ID, filename: 'week.png' }]);
});

test('recipient membership clips both expanded and moved occurrences to the inclusive join and exclusive leave', () => {
  const service = fixture.ctx.eventService;
  service.createEvent({
    user_id: USER_ID,
    title: 'Expanded series',
    start_at: '2026-12-01T09:00:00Z',
    end_at: '2026-12-01T10:00:00Z',
    timezone: 'UTC',
    recurrence_rule: 'FREQ=DAILY;COUNT=4',
    owner_type: 'group',
    group_id: GROUP_ID,
  });
  const moved = service.createEvent({
    user_id: USER_ID,
    title: 'Moved series',
    start_at: '2026-11-17T09:00:00Z',
    end_at: '2026-11-17T10:00:00Z',
    timezone: 'UTC',
    recurrence_rule: 'FREQ=DAILY;COUNT=4',
    owner_type: 'group',
    group_id: GROUP_ID,
  });
  edit(moved, '2026-11-17T09:00:00Z', 'Moved before join', '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z');
  edit(moved, '2026-11-18T09:00:00Z', 'Moved at join', '2026-12-02T09:00:00Z', '2026-12-02T10:00:00Z');
  edit(moved, '2026-11-19T09:00:00Z', 'Moved middle', '2026-12-03T09:00:00Z', '2026-12-03T10:00:00Z');
  edit(moved, '2026-11-20T09:00:00Z', 'Moved at leave', '2026-12-04T09:00:00Z', '2026-12-04T10:00:00Z');
  fixture.db
    .prepare('UPDATE group_members SET joined_at = ?, left_at = ? WHERE chat_id = ? AND user_id = ?')
    .run('2026-12-02T09:00:00Z', '2026-12-04T09:00:00Z', GROUP_ID, USER_ID);
  expect(currentWeek('group')).toHaveLength(8);
  const visible = currentWeek('personal').map((occurrence) => [occurrence.event.title, occurrence.occurrence_start]);
  expect(visible).toHaveLength(4);
  expect(visible).toEqual(
    expect.arrayContaining([
      ['Expanded series', '2026-12-02T09:00:00.000Z'],
      ['Expanded series', '2026-12-03T09:00:00.000Z'],
      ['Moved at join', '2026-12-02T09:00:00Z'],
      ['Moved middle', '2026-12-03T09:00:00Z'],
    ]),
  );
});

for (const scope of ['personal', 'group'] as const) {
  for (const ruleCase of [
    { name: 'COUNT truncation', rule: 'FREQ=DAILY;COUNT=1', keepsWednesday: false },
    { name: 'UNTIL truncation', rule: 'FREQ=DAILY;UNTIL=20261130T090000Z', keepsWednesday: false },
    { name: 'inclusive COUNT boundary', rule: 'FREQ=DAILY;COUNT=3', keepsWednesday: true },
  ]) {
    test(`${scope} weekly overview respects ${ruleCase.name} after an occurrence edit`, () => {
      const service = fixture.ctx.eventService;
      const original = createSeries(scope, '2026-11-30T09:00:00Z');
      const daily = service.updateEvent(original.id, USER_ID, {
        recurrence_rule: 'FREQ=DAILY;COUNT=7',
      });
      if (!daily) throw new Error('The actual series update failed');
      const edited = edit(daily, CURRENT_START, 'Edited Wednesday', CURRENT_START, '2026-12-02T10:00:00Z');
      expect(currentWeek(scope).some((occurrence) => occurrence.event.id === edited.id)).toBe(true);

      const shortened = service.updateEvent(daily.id, USER_ID, {
        recurrence_rule: ruleCase.rule,
      });
      expect(shortened?.recurrence_rule).toBe(ruleCase.rule);
      const visible = currentWeek(scope);
      expect(visible.map((occurrence) => occurrence.event.id)).toEqual(
        ruleCase.keepsWednesday ? [daily.id, daily.id, edited.id] : [daily.id],
      );
      expect(visible.map((occurrence) => new Date(occurrence.occurrence_start).toISOString())).toEqual(
        ruleCase.keepsWednesday
          ? ['2026-11-30T09:00:00.000Z', '2026-12-01T09:00:00.000Z', '2026-12-02T09:00:00.000Z']
          : ['2026-11-30T09:00:00.000Z'],
      );
    });
  }
}
