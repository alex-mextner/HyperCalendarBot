import { addDays, startOfDay } from 'date-fns';
import { t } from '../../config/constants.ts';
import type { GroupChatRepository } from '../../database/repositories/group-chat.repository.ts';
import type { CalendarEvent, EventOccurrence, User } from '../../database/types.ts';
import { localCalendarDate } from '../../utils/date.ts';
import { imageLogger } from '../../utils/logger.ts';
import type { TelegramSender } from '../ai/types.ts';
import { enrichAgenda } from '../event/agenda-enrichment.ts';
import type { EventService } from '../event/event-service.ts';
import { occurrenceOverlapsWindow, weekWindow } from '../event/week-window.ts';
import { formatWeekLabel } from './data-mapper.ts';
import type { ImageDelivery } from './image-delivery.ts';
import { queuePicture } from './queue-picture.ts';
import { weekImageJob } from './render-week.ts';

export interface CreationPreviewBatch {
  now: Date;
  events: CalendarEvent[];
  flushed: boolean;
}

/** The same caller and calendar scope that received the creation receipt. */
export interface CreationPreviewContext {
  user: User;
  chatId: number;
  topicThreadId?: number;
  isGroup: boolean;
  groupChatId?: number;
  group?: { groupChatRepo: Pick<GroupChatRepository, 'getTimezone'> };
  eventService: EventService;
  imageDelivery?: ImageDelivery;
  sender?: TelegramSender;
  creationPreview?: CreationPreviewBatch;
  supplementMode?: boolean;
}

interface Target {
  ownerId: number;
  groupId?: number;
  eventIds: Set<number>;
  occurrences: EventOccurrence[];
}

export function recordCreationPreview(ctx: CreationPreviewContext, event: CalendarEvent): void {
  if (!ctx.creationPreview || ctx.creationPreview.flushed) {
    ctx.creationPreview = { now: new Date(), events: [], flushed: false };
  }
  if (!ctx.creationPreview.events.some((saved) => saved.id === event.id)) ctx.creationPreview.events.push(event);
}

function recipientTimezone(ctx: CreationPreviewContext): string | undefined {
  if (ctx.chatId >= 0 && !ctx.isGroup) return ctx.user.timezone;
  const groupChatId = ctx.chatId < 0 ? ctx.chatId : ctx.groupChatId;
  return groupChatId ? (ctx.group?.groupChatRepo.getTimezone(groupChatId) ?? undefined) : undefined;
}

function readWeek(
  ctx: CreationPreviewContext,
  target: Pick<Target, 'ownerId' | 'groupId'>,
  timezone: string,
  now: Date,
): EventOccurrence[] {
  if (target.groupId === undefined) return ctx.eventService.getEventsForWeek(target.ownerId, now, timezone);
  if (ctx.chatId < 0) return ctx.eventService.getEventsForWeekForGroup(target.groupId, now, timezone);
  // A private proposal receipt does not grant access to its payload's group. Reuse
  // the recipient-visible query, including membership windows, then keep only that group.
  return ctx.eventService
    .getEventsForWeek(ctx.user.telegram_id, now, timezone)
    .filter((occurrence) => occurrence.event.owner_type === 'group' && occurrence.event.group_id === target.groupId);
}

function weekTargets(ctx: CreationPreviewContext, timezone: string, batch: CreationPreviewBatch): Target[] {
  const targets = new Map<string, Target>();
  for (const event of batch.events) {
    const groupId = event.owner_type === 'group' ? (event.group_id ?? undefined) : undefined;
    // Callback continuations may omit group flags; the actual recipient still
    // forbids a private calendar or another group's overview in this group chat.
    if ((ctx.chatId < 0 || ctx.isGroup) && groupId !== ctx.chatId) continue;
    const key = groupId === undefined ? `user:${event.user_id}` : `group:${groupId}`;
    let target = targets.get(key);
    if (!target) {
      target = { ownerId: event.user_id, groupId, eventIds: new Set(), occurrences: [] };
      targets.set(key, target);
    }
    target.eventIds.add(event.id);
  }
  return [...targets.values()].filter((target) => {
    target.occurrences = readWeek(ctx, target, timezone, batch.now);
    const visibleIds = new Set(target.occurrences.map((occurrence) => occurrence.event.id));
    target.eventIds = new Set([...target.eventIds].filter((id) => visibleIds.has(id)));
    return target.eventIds.size > 0;
  });
}

/** Only a picture of a newly created current-week occurrence is coalesced; unrelated reads remain independent. */
export function deferCreationImage(
  ctx: CreationPreviewContext,
  target: { scope: 'personal' | 'group'; userId: number },
  date: string,
  kind: 'day' | 'week',
): boolean {
  const batch = ctx.creationPreview;
  if (!batch || batch.flushed || ctx.supplementMode) return false;
  const timezone = recipientTimezone(ctx);
  if (!timezone) return false;
  const window = weekWindow(batch.now, timezone);
  if (kind === 'week' && date !== window.firstDate) return false;
  const from = startOfDay(localCalendarDate(date, timezone));
  if (kind === 'day' && (from.getTime() < Date.parse(window.start) || from.getTime() >= Date.parse(window.end)))
    return false;
  const until = addDays(from, 1);
  return weekTargets(ctx, timezone, batch).some((candidate) => {
    if (
      target.scope === 'group'
        ? candidate.groupId !== ctx.groupChatId
        : candidate.groupId !== undefined || candidate.ownerId !== target.userId
    )
      return false;
    return (
      kind === 'week' ||
      candidate.occurrences.some(
        (occurrence) =>
          candidate.eventIds.has(occurrence.event.id) &&
          occurrenceOverlapsWindow(
            occurrence,
            new Date(from.getTime()).toISOString(),
            new Date(until.getTime()).toISOString(),
            timezone,
          ),
      )
    );
  });
}

function claimCreationBatch(ctx: CreationPreviewContext): CreationPreviewBatch | undefined {
  const batch = ctx.creationPreview;
  if (!batch || batch.flushed || ctx.supplementMode) return;
  batch.flushed = true;
  return batch.events.length > 0 ? batch : undefined;
}

/** Queue once after the actual creation batch, including successful writes before a later failed step. */
export async function flushCreationPreviews(ctx: CreationPreviewContext): Promise<void> {
  const batch = claimCreationBatch(ctx);
  if (!batch) return;
  try {
    const timezone = recipientTimezone(ctx);
    if (!timezone || !ctx.imageDelivery || !ctx.sender?.sendPhoto) {
      imageLogger.warn({ chatId: ctx.chatId }, 'Created-event week preview unavailable');
      return;
    }
    const sender = ctx.sender;
    const window = weekWindow(batch.now, timezone);
    const language = ctx.user.language === 'ru' ? 'ru' : 'en';
    const targets = weekTargets(ctx, timezone, batch);
    const pinGeneration = targets.reduce(
      (latest, target) => [...target.eventIds].reduce((highest, id) => Math.max(highest, id), latest),
      0,
    );
    // Reserve the available per-chat capacity for the selected pin before optional owner views.
    targets.sort((a, b) => Number(b.eventIds.has(pinGeneration)) - Number(a.eventIds.has(pinGeneration)));
    for (const target of targets) {
      const ids = [...target.eventIds].sort((a, b) => a - b);
      const owner = target.groupId === undefined ? `user:${target.ownerId}` : `group:${target.groupId}`;
      await queuePicture(ctx.imageDelivery, {
        chatId: ctx.chatId,
        topicThreadId: ctx.topicThreadId,
        language,
        kind: 'week',
        label: formatWeekLabel(window.firstDate, language),
        slot: `created-week:${owner}:${window.firstDate}:${language}`,
        requestId: `created:${ids.join(',')}`,
        creationGeneration: ids.at(-1),
        weeklyPinGeneration: target.eventIds.has(pinGeneration) ? pinGeneration : undefined,
        dataOwner: target.groupId === undefined ? target.ownerId : 'group',
        filename: 'week.png',
        buildJob: () =>
          weekImageJob(
            enrichAgenda(
              readWeek(ctx, target, timezone, batch.now),
              {
                userId: target.ownerId,
                groupId: target.groupId,
                language,
              },
              ctx.eventService.agendaRepository,
            ),
            window.firstDate,
            timezone,
            language,
            target.ownerId,
            undefined,
            { now: batch.now, highlightedEventIds: target.eventIds },
          ),
        sendPhoto: async (file) =>
          (
            await (ctx.topicThreadId
              ? sender.sendPhoto!(ctx.chatId, file, ctx.topicThreadId)
              : sender.sendPhoto!(ctx.chatId, file))
          ).message_id,
        sendDocument: sender.sendDocument
          ? async (file, options) =>
              (
                await (ctx.topicThreadId
                  ? sender.sendDocument!(ctx.chatId, file, options.caption, ctx.topicThreadId)
                  : sender.sendDocument!(ctx.chatId, file, options.caption))
              ).message_id
          : undefined,
        notify: (text) =>
          ctx.topicThreadId
            ? sender.sendMessage(ctx.chatId, text, undefined, ctx.topicThreadId)
            : sender.sendMessage(ctx.chatId, text),
        failureNote: t(language).aiTools.meta.weekImageFailed(window.firstDate),
      });
    }
  } catch (err) {
    imageLogger.error({ err, chatId: ctx.chatId }, 'Created-event week preview could not be queued');
  }
}

export type CreationPreviewNotifier = (
  user: User,
  chatId: number,
  events: CalendarEvent[],
  topicThreadId?: number,
) => Promise<void>;

/** Shared by caller-initiated wizards, imports, and accepted proposals. */
export function createCreationPreviewNotifier(
  eventService: EventService,
  imageDelivery: ImageDelivery | undefined,
  sender: TelegramSender,
  groupChatRepo: GroupChatRepository,
): CreationPreviewNotifier {
  return async (user, chatId, events, topicThreadId) => {
    if (events.length === 0) return;
    const ctx: CreationPreviewContext = {
      user,
      chatId,
      topicThreadId,
      eventService,
      imageDelivery,
      sender,
      isGroup: chatId < 0,
      groupChatId: chatId < 0 ? chatId : undefined,
      group: { groupChatRepo },
    };
    for (const event of events) recordCreationPreview(ctx, event);
    await flushCreationPreviews(ctx);
  };
}
