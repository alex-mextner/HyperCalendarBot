import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { AgendaRepository } from '../../../../src/database/repositories/agenda.repository.ts';
import { EventRepository } from '../../../../src/database/repositories/event.repository.ts';
import { GroupChatRepository } from '../../../../src/database/repositories/group-chat.repository.ts';
import { GroupMemberRepository } from '../../../../src/database/repositories/group-member.repository.ts';
import { ParticipantRepository } from '../../../../src/database/repositories/participant.repository.ts';
import {
  handleRenderDayImage,
  handleRenderMonthImage,
  handleRenderWeekImage,
} from '../../../../src/services/ai/tool-handlers/render.ts';
import type { AgentContext } from '../../../../src/services/ai/types.ts';
import { EventService } from '../../../../src/services/event/event-service.ts';
import type { ImageRenderJob } from '../../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../../fixtures/image-delivery.ts';
import { png } from '../../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture, USER_ID } from './events-fixtures.ts';

const FOREIGN_OWNER = 456;
const GROUP = -10;
const descriptions = {
  own: 'OWN_DESCRIPTION_PRIVATE_TO_CALENDAR',
  foreign: 'FOREIGN_DESCRIPTION_PRIVATE_TO_INVITEE',
  group: 'GROUP_DESCRIPTION_AUTHORIZED_HERE',
};
let fixture: EventToolFixture;
let repository: EventRepository;
let foreignId: number;
const rendered: ImageRenderJob[] = [];
const destinations: number[] = [];

beforeEach(() => {
  setSystemTime(new Date('2026-12-02T08:00:00Z'));
  fixture = createEventToolFixture();
  rendered.length = 0;
  destinations.length = 0;
  const { ctx, db } = fixture;
  ctx.user.language = 'en';
  ctx.userRepo.create({ telegram_id: FOREIGN_OWNER, first_name: 'Other owner', timezone: 'UTC' });
  const groups = new GroupChatRepository(db);
  groups.upsertGroup({ chat_id: GROUP, title: 'Synthetic destination', added_by: USER_ID });
  groups.setTimezone(GROUP, 'UTC');
  const members = new GroupMemberRepository(db);
  members.upsert(GROUP, USER_ID);
  db.prepare('UPDATE group_members SET joined_at = ? WHERE chat_id = ? AND user_id = ?').run(
    '2026-01-01T00:00:00Z',
    GROUP,
    USER_ID,
  );
  repository = new EventRepository(db);
  const participants = new ParticipantRepository(db);
  ctx.eventService = new EventService({
    eventRepo: repository,
    groupMemberRepo: members,
    participantRepo: participants,
    agendaRepository: new AgendaRepository(db),
  });
  const common = { start_at: '2026-12-02T09:00:00Z', end_at: '2026-12-02T10:00:00Z', timezone: 'UTC' };
  ctx.eventService.createEvent({
    ...common,
    user_id: USER_ID,
    title: 'Owned personal event',
    description: descriptions.own,
    location: 'OWN_LOCATION',
  });
  const foreign = ctx.eventService.createEvent({
    ...common,
    user_id: FOREIGN_OWNER,
    title: 'Accepted foreign personal event',
    description: descriptions.foreign,
    location: 'FOREIGN_LOCATION',
  });
  foreignId = foreign.id;
  participants.add(foreign.id, USER_ID, 'accepted');
  const group = ctx.eventService.createEvent({
    ...common,
    user_id: FOREIGN_OWNER,
    owner_type: 'group',
    group_id: GROUP,
    title: 'Destination group event',
    description: descriptions.group,
    location: 'GROUP_LOCATION',
  });
  participants.add(group.id, USER_ID, 'accepted', 'attendee', GROUP);
  ctx.eventService.createEvent({
    ...common,
    user_id: FOREIGN_OWNER,
    title: 'Uninvited foreign event',
    description: 'NEVER_AUTHORIZED_DESCRIPTION',
  });
  ctx.sender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
    sendPhoto: async (chatId) => {
      destinations.push(chatId);
      return { message_id: 100 + destinations.length };
    },
  };
  ctx.imageDelivery = makeImageDelivery(async (job) => {
    rendered.push(job);
    return png();
  }).delivery;
});

afterEach(async () => {
  await fixture.ctx.imageDelivery?.whenIdle();
  fixture.db.close();
  setSystemTime();
});

function rows(job: ImageRenderJob) {
  switch (job.type) {
    case 'daily-agenda':
      return [...job.data.allDayEvents, ...job.data.timedEvents];
    case 'weekly-overview':
      return job.data.days.flatMap((day) => day.events);
    case 'monthly-calendar':
      return job.data.weeks.flatMap((week) => week.flatMap((day) => day.events));
    default:
      throw new Error(`Unexpected image kind: ${job.type}`);
  }
}

type Scope = 'personal' | 'group';
const handlers = [
  ['day', (ctx: AgentContext, scope: Scope) => handleRenderDayImage(ctx, { date: '2026-12-02', scope })],
  ['week', (ctx: AgentContext, scope: Scope) => handleRenderWeekImage(ctx, { week_start: '2026-11-30', scope })],
  ['month', (ctx: AgentContext, scope: Scope) => handleRenderMonthImage(ctx, { month: '2026-12', scope })],
] as const;

describe.each(handlers)('%s image destination privacy', (_kind, run) => {
  async function render(scope: Scope) {
    const { ctx } = fixture;
    expect((await run(ctx, scope)).success).toBe(true);
    await ctx.imageDelivery!.whenIdle();
    expect(rendered).toHaveLength(1);
    expect(destinations).toEqual([ctx.chatId]);
    return rows(rendered[0]!);
  }

  test.each([
    'present',
    'false',
    'missing',
  ] as const)('a personal image sent to a group withholds every description and roster when the group flag is %s', async (groupFlag) => {
    const { ctx } = fixture;
    ctx.chatId = GROUP;
    ctx.groupChatId = GROUP;
    ctx.isGroup = groupFlag === 'present';
    if (groupFlag === 'missing') Reflect.deleteProperty(ctx, 'isGroup');
    ctx.messageText = 'Show my personal calendar here';
    const events = await render('personal');
    expect(events.map((event) => event.title).sort()).toEqual([
      'Accepted foreign personal event',
      'Destination group event',
      'Owned personal event',
    ]);
    expect(events.find((event) => event.title === 'Owned personal event')?.location).toContain('OWN_LOCATION');
    expect(events.find((event) => event.title === 'Accepted foreign personal event')?.location).toContain(
      'FOREIGN_LOCATION',
    );
    expect(events.find((event) => event.title === 'Destination group event')?.location).toContain('GROUP_LOCATION');
    expect(events.find((event) => event.title === 'Accepted foreign personal event')?.description).toBeUndefined();
    for (const event of events) {
      expect(event.description).toBeUndefined();
      expect(event.displayMetadata).toBeUndefined();
    }
    const data = JSON.stringify(rendered[0]!.data);
    for (const description of Object.values(descriptions)) {
      expect(data).not.toContain(description);
    }
    expect(data).not.toContain('Other owner');
    // Presentation redaction must not erase the actual invitation's stored details.
    expect(repository.findById(foreignId, FOREIGN_OWNER)?.description).toBe(descriptions.foreign);
  });

  test('a private personal image retains descriptions already visible to the owner or accepted invitee', async () => {
    const events = await render('personal');
    expect(events.map((event) => event.title).sort()).toEqual([
      'Accepted foreign personal event',
      'Destination group event',
      'Owned personal event',
    ]);
    expect(events.find((event) => event.title === 'Owned personal event')?.description).toBe(descriptions.own);
    const foreign = events.find((event) => event.title === 'Accepted foreign personal event');
    expect(foreign?.description).toBe(descriptions.foreign);
    expect(foreign?.displayMetadata?.invitationSummaryScope).toBe('self');
    expect(events.find((event) => event.title === 'Destination group event')?.description).toBe(descriptions.group);
    expect(JSON.stringify(rendered[0]!.data)).not.toContain('NEVER_AUTHORIZED_DESCRIPTION');
  });

  test('an actual group-scope image retains its group description and authorized participant summary', async () => {
    const { ctx } = fixture;
    ctx.chatId = GROUP;
    ctx.groupChatId = GROUP;
    ctx.isGroup = true;
    const events = await render('group');
    expect(events).toHaveLength(1);
    expect(events[0]?.title).toBe('Destination group event');
    expect(events[0]?.description).toBe(descriptions.group);
    expect(events[0]?.displayMetadata?.invitationSummaryScope).toBe('full');
    expect(events[0]?.location).toContain('GROUP_LOCATION');
    const data = JSON.stringify(rendered[0]!.data);
    expect(data).not.toContain(descriptions.foreign);
    expect(data).not.toContain(descriptions.own);
    expect(data).not.toContain('NEVER_AUTHORIZED_DESCRIPTION');
  });
});
