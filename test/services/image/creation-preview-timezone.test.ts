import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { recoverImageDeliveries } from '../../../src/bootstrap/image-render.ts';
import { GroupChatRepository } from '../../../src/database/repositories/group-chat.repository.ts';
import { ImageDeliveryRepository } from '../../../src/database/repositories/image-delivery.repository.ts';
import type { TelegramSender } from '../../../src/services/ai/types.ts';
import {
  type CreationPreviewContext,
  flushCreationPreviews,
  recordCreationPreview,
} from '../../../src/services/image/creation-preview.ts';
import { imageLogger } from '../../../src/utils/logger.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { createEventToolFixture, type EventToolFixture } from '../ai/tool-handlers/events-fixtures.ts';

const GROUP_ID = -123;
const OTHER_GROUP_ID = -456;
const TOPIC_ID = 44;
let fixture: EventToolFixture;
const restores: (() => void)[] = [];

beforeEach(() => {
  setSystemTime(new Date('2026-12-02T09:30:00Z'));
  fixture = createEventToolFixture();
});

afterEach(async () => {
  try {
    await fixture.ctx.imageDelivery?.whenIdle();
    fixture.db.close();
  } finally {
    for (const restore of restores.splice(0)) restore();
    setSystemTime();
  }
});

function setup(language: 'ru' | 'en') {
  const groups = new GroupChatRepository(fixture.db);
  for (const chatId of [GROUP_ID, OTHER_GROUP_ID]) {
    groups.upsertGroup({ chat_id: chatId, added_by: fixture.ctx.user.telegram_id });
  }
  const messages: Parameters<TelegramSender['sendMessage']>[] = [];
  const photos: Parameters<NonNullable<TelegramSender['sendPhoto']>>[] = [];
  const pins: Parameters<NonNullable<TelegramSender['pinChatMessage']>>[] = [];
  const sender: TelegramSender = {
    sendMessage: async (...args) => {
      messages.push(args);
      return { message_id: 1 };
    },
    editMessageText: async () => {},
    sendPhoto: async (...args) => {
      photos.push(args);
      return { message_id: 2 };
    },
    pinChatMessage: async (...args) => {
      pins.push(args);
      return true;
    },
    unpinChatMessage: async () => true,
  };
  const rendered: ImageRenderJob[] = [];
  const store = new ImageDeliveryRepository(fixture.db);
  const { delivery } = makeImageDelivery(
    async (job) => {
      rendered.push(job);
      return png();
    },
    { store },
  );
  recoverImageDeliveries(delivery, sender);
  fixture.ctx.imageDelivery = delivery;
  const ctx: CreationPreviewContext = {
    ...fixture.ctx,
    user: { ...fixture.ctx.user, language },
    chatId: GROUP_ID,
    topicThreadId: TOPIC_ID,
    isGroup: true,
    group: { groupChatRepo: groups },
    sender,
  };
  const personalReads = spyOn(ctx.eventService, 'getEventsForWeek');
  const groupReads = spyOn(ctx.eventService, 'getEventsForWeekForGroup');
  restores.push(
    () => personalReads.mockRestore(),
    () => groupReads.mockRestore(),
  );
  return { ctx, groups, sender, messages, photos, pins, rendered, store, delivery, personalReads, groupReads };
}

function groupEvent(groupId: number, title: string) {
  return fixture.ctx.eventService.createEvent({
    user_id: fixture.ctx.user.telegram_id,
    title,
    start_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    timezone: 'UTC',
    owner_type: 'group',
    group_id: groupId,
  });
}

function expectNoPreview(h: ReturnType<typeof setup>): void {
  expect(h.personalReads).not.toHaveBeenCalled();
  expect(h.groupReads).not.toHaveBeenCalled();
  expect(h.rendered).toEqual([]);
  expect(h.photos).toEqual([]);
  expect(h.pins).toEqual([]);
  expect(h.store.weekPin(GROUP_ID, TOPIC_ID)).toBeNull();
}

const hintCases: { language: 'ru' | 'en'; count: number; expected: string }[] = [
  {
    language: 'ru',
    count: 1,
    expected: 'Событие сохранено. Для обзора недели укажите часовой пояс группы в /settings.',
  },
  {
    language: 'ru',
    count: 2,
    expected: 'События сохранены. Для обзора недели укажите часовой пояс группы в /settings.',
  },
  {
    language: 'en',
    count: 1,
    expected: 'Event saved. Set the group timezone in /settings to view the weekly overview.',
  },
  {
    language: 'en',
    count: 2,
    expected: 'Events saved. Set the group timezone in /settings to view the weekly overview.',
  },
];

test.each(hintCases)('an unconfigured group gets one truthful saved-event hint in its creation topic: %j', async ({
  language,
  count,
  expected,
}) => {
  const h = setup(language);
  expect(h.groups.getTimezone(GROUP_ID)).toBeNull();
  expect(h.ctx.user.timezone).toBe('UTC');
  for (let i = 0; i < count; i++) recordCreationPreview(h.ctx, groupEvent(GROUP_ID, `Group event ${i + 1}`));
  await flushCreationPreviews(h.ctx);
  await flushCreationPreviews(h.ctx);
  await h.delivery.whenIdle();
  expect(h.messages).toEqual([[GROUP_ID, expected, undefined, TOPIC_ID]]);
  expect(
    fixture.db
      .query<{ count: number }, [number]>(
        "SELECT COUNT(*) AS count FROM events WHERE owner_type = 'group' AND group_id = ?",
      )
      .get(GROUP_ID)?.count,
  ).toBe(count);
  expectNoPreview(h);
});

test.each([
  null,
  'UTC',
])('a batch for another group produces no preview or hint with destination timezone %s', async (timezone) => {
  const h = setup('en');
  if (timezone) h.groups.setTimezone(GROUP_ID, timezone);
  recordCreationPreview(h.ctx, groupEvent(OTHER_GROUP_ID, 'Other group event'));
  await flushCreationPreviews(h.ctx);
  await h.delivery.whenIdle();
  expect(h.messages).toEqual([]);
  expectNoPreview(h);
});

test.each([0, 1])('the timezone hint counts only the %i destination events still saved at flush', async (remaining) => {
  const h = setup('en');
  const removed = groupEvent(GROUP_ID, 'Created and deleted in the same turn');
  recordCreationPreview(h.ctx, removed);
  expect(h.ctx.eventService.deleteEventForGroup(removed.id, GROUP_ID)).toBe(true);
  expect(h.ctx.eventService.getEventForGroup(removed.id, GROUP_ID)).toBeNull();
  if (remaining) recordCreationPreview(h.ctx, groupEvent(GROUP_ID, 'Still saved group event'));
  await flushCreationPreviews(h.ctx);
  await flushCreationPreviews(h.ctx);
  await h.delivery.whenIdle();
  expect(h.messages).toEqual(
    remaining
      ? [
          [
            GROUP_ID,
            'Event saved. Set the group timezone in /settings to view the weekly overview.',
            undefined,
            TOPIC_ID,
          ],
        ]
      : [],
  );
  expectNoPreview(h);
});

const missingImageInfraCases: { timezone: string | null; missing: 'delivery' | 'photo' }[] = [
  { timezone: null, missing: 'delivery' },
  { timezone: 'UTC', missing: 'delivery' },
  { timezone: null, missing: 'photo' },
  { timezone: 'UTC', missing: 'photo' },
];

test.each(
  missingImageInfraCases,
)('missing image infrastructure reports its absence without a timezone hint: %j', async ({ timezone, missing }) => {
  const h = setup('en');
  if (timezone) h.groups.setTimezone(GROUP_ID, timezone);
  if (missing === 'delivery') h.ctx.imageDelivery = undefined;
  else h.sender.sendPhoto = undefined;
  const warn = spyOn(imageLogger, 'warn').mockImplementation(() => {});
  restores.push(() => warn.mockRestore());
  recordCreationPreview(h.ctx, groupEvent(GROUP_ID, 'Saved without image infrastructure'));
  await flushCreationPreviews(h.ctx);
  await h.delivery.whenIdle();
  expect(warn).toHaveBeenCalledWith({ chatId: GROUP_ID }, 'Created-event week preview unavailable');
  expect(h.messages).toEqual([]);
  expectNoPreview(h);
});
