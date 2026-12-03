import { addDays, startOfDay } from 'date-fns';
import { t } from '../../config/constants.ts';
import type { GroupChatRepository } from '../../database/repositories/group-chat.repository.ts';
import type { SecretaryRepository } from '../../database/repositories/secretary.repository.ts';
import type { CalendarEvent, EventOccurrence, User } from '../../database/types.ts';
import { localCalendarDate } from '../../utils/date.ts';
import { imageLogger } from '../../utils/logger.ts';
import type { ImageRenderJob } from '../../worker/image-render.queue.ts';
import { checkSecretaryAccess } from '../ai/tool-handlers/secretary-access.ts';
import type { TelegramSender } from '../ai/types.ts';
import { enrichAgenda } from '../event/agenda-enrichment.ts';
import type { EventService } from '../event/event-service.ts';
import { occurrenceOverlapsWindow, weekWindow } from '../event/week-window.ts';
import { formatWeekLabel } from './data-mapper.ts';
import { type ImageDelivery, ImagePreUploadGuardError } from './image-delivery.ts';
import { queuePicture } from './queue-picture.ts';
import { weekImageJob } from './render-week.ts';

export interface CreationPreviewBatch {
  now: Date;
  events: CalendarEvent[];
  flushed: boolean;
}

/** The same caller and calendar scope that received the creation receipt. */
export interface CreationPreviewContext {
  secretary?: { secretaryRepo: Pick<SecretaryRepository, 'findByOwnerAndSecretary'> };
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

function canReadCreationPreview(
  ctx: CreationPreviewContext,
  ownerId: number,
  groupId: number | null | undefined,
): boolean {
  if ((groupId !== undefined && groupId !== null) || ownerId === ctx.user.telegram_id) return true;
  return checkSecretaryAccess(ctx.user.telegram_id, ownerId, ctx.secretary?.secretaryRepo ?? null, 'read').ok;
}

function requireCreationPreviewAccess(
  ctx: CreationPreviewContext,
  ownerId: number,
  groupId: number | null | undefined,
): void {
  if (!canReadCreationPreview(ctx, ownerId, groupId))
    throw new ImagePreUploadGuardError(new Error('SECRETARY_ACCESS_DENIED'), true);
}

function readWeek(
  ctx: CreationPreviewContext,
  target: Pick<Target, 'ownerId' | 'groupId'>,
  timezone: string,
  now: Date,
): EventOccurrence[] {
  requireCreationPreviewAccess(ctx, target.ownerId, target.groupId);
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
    target.occurrences = canReadCreationPreview(ctx, target.ownerId, target.groupId)
      ? readWeek(ctx, target, timezone, batch.now)
      : [];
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
  preserveExplicitOutsideRead = false,
): boolean {
  const batch = ctx.creationPreview;
  if (!batch || batch.flushed || ctx.supplementMode) return false;
  const timezone = recipientTimezone(ctx);
  if (!timezone) return false;
  const window = weekWindow(batch.now, timezone);
  if (kind === 'week' && date !== window.firstDate) return false;
  const from = startOfDay(localCalendarDate(date, timezone));
  if (
    kind === 'day' &&
    preserveExplicitOutsideRead &&
    (from.getTime() < Date.parse(window.start) || from.getTime() >= Date.parse(window.end))
  )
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

function needsGroupTimezoneHint(
  ctx: CreationPreviewContext,
  batch: CreationPreviewBatch,
  timezone: string | undefined,
): ctx is CreationPreviewContext & { sender: TelegramSender } {
  return (
    !timezone &&
    ctx.chatId < 0 &&
    !!ctx.imageDelivery &&
    !!ctx.sender?.sendPhoto &&
    batch.events.some((event) => event.owner_type === 'group' && event.group_id === ctx.chatId)
  );
}

function creationPreviewDataOwner(target: Target): number | 'group' {
  const ownsEveryEvent = target.occurrences.every(
    ({ event }) => event.owner_type === 'user' && event.user_id === target.ownerId,
  );
  return target.groupId === undefined && ownsEveryEvent ? target.ownerId : 'group';
}

/** Queue once after the actual creation batch, including successful writes before a later failed step. */
export async function flushCreationPreviews(ctx: CreationPreviewContext): Promise<void> {
  const batch = claimCreationBatch(ctx);
  if (!batch) return;
  try {
    const timezone = recipientTimezone(ctx);
    const language = ctx.user.language === 'ru' ? 'ru' : 'en';
    if (needsGroupTimezoneHint(ctx, batch, timezone)) {
      const groupEventCount = batch.events.filter(
        (event) =>
          event.owner_type === 'group' &&
          event.group_id === ctx.chatId &&
          ctx.eventService.getEventForGroup(event.id, ctx.chatId) !== null,
      ).length;
      if (groupEventCount === 0) return;
      await ctx.sender.sendMessage(
        ctx.chatId,
        t(language).aiTools.meta.creationWeekNeedsGroupTimezone(groupEventCount),
        undefined,
        ctx.topicThreadId,
      );
      return;
    }
    if (!timezone || !ctx.imageDelivery || !ctx.sender?.sendPhoto) {
      imageLogger.warn({ chatId: ctx.chatId }, 'Created-event week preview unavailable');
      return;
    }
    const sender = ctx.sender;
    const window = weekWindow(batch.now, timezone);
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
        dataOwner: creationPreviewDataOwner(target),
        filename: 'week.png',
        ...creationPreviewJobAccess(ctx, target, timezone, batch.now, (occurrences) =>
          weekImageJob(
            enrichAgenda(
              occurrences,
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
        ),
        sendPhoto: async (file) => {
          return (
            await (ctx.topicThreadId
              ? sender.sendPhoto!(ctx.chatId, file, ctx.topicThreadId)
              : sender.sendPhoto!(ctx.chatId, file))
          ).message_id;
        },
        sendDocument: sender.sendDocument
          ? async (file, options) => {
              return (
                await (ctx.topicThreadId
                  ? sender.sendDocument!(ctx.chatId, file, options.caption, ctx.topicThreadId)
                  : sender.sendDocument!(ctx.chatId, file, options.caption))
              ).message_id;
            }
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
  createdAt?: Date,
) => Promise<void>;

/** Shared by caller-initiated wizards, imports, and accepted proposals. */
export function createCreationPreviewNotifier(
  eventService: EventService,
  imageDelivery: ImageDelivery | undefined,
  sender: TelegramSender,
  groupChatRepo: GroupChatRepository,
): CreationPreviewNotifier {
  return async (user, chatId, events, topicThreadId, createdAt) => {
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
      ...(createdAt ? { creationPreview: { now: createdAt, events: [], flushed: false } } : {}),
    };
    for (const event of events) recordCreationPreview(ctx, event);
    await flushCreationPreviews(ctx);
  };
}

function canRecoverCreationPreview(
  ctx: CreationPreviewContext,
  ownerId: number,
  groupId: number | undefined,
  ownPrivateOnly: boolean,
): boolean {
  return groupId === undefined ? ownerId === ctx.user.telegram_id && ownPrivateOnly : ctx.chatId < 0;
}

function creationPreviewOccurrenceKey(occurrence: EventOccurrence): string {
  return JSON.stringify([occurrence.event.id, occurrence.occurrence_start, occurrence.occurrence_end]);
}

function creationPreviewJobAccess(
  ctx: CreationPreviewContext,
  target: Pick<Target, 'ownerId' | 'groupId' | 'eventIds'>,
  timezone: string,
  now: Parameters<typeof readWeek>[3],
  build: (occurrences: EventOccurrence[]) => ImageRenderJob,
) {
  const snapshots = new WeakMap<ImageRenderJob['data'], { keys: readonly string[]; ownPrivateOnly: boolean }>();
  return {
    buildJob: () => {
      const occurrences = readWeek(ctx, target, timezone, now);
      if (!occurrences.some(({ event }) => target.eventIds.has(event.id))) {
        throw new ImagePreUploadGuardError(new Error('CREATION_PREVIEW_TARGET_NOT_VISIBLE'), true);
      }
      const keys = occurrences.map(creationPreviewOccurrenceKey);
      const ownPrivateOnly = occurrences.every(
        ({ event }) => event.owner_type === 'user' && event.user_id === ctx.user.telegram_id,
      );
      const job = build(occurrences);
      snapshots.set(job.data, { keys, ownPrivateOnly });
      return job;
    },
    recoverable: (job: ImageRenderJob) => {
      const snapshot = snapshots.get(job.data);
      return (
        snapshot !== undefined &&
        canRecoverCreationPreview(ctx, target.ownerId, target.groupId, snapshot.ownPrivateOnly)
      );
    },
    beforeSend: (job: ImageRenderJob) => {
      requireCreationPreviewAccess(ctx, target.ownerId, target.groupId);
      if (target.groupId !== undefined && ctx.chatId < 0) return;
      const included = snapshots.get(job.data)?.keys;
      const visible = new Set(readWeek(ctx, target, timezone, now).map(creationPreviewOccurrenceKey));
      if (!included || included.some((key) => !visible.has(key))) {
        throw new ImagePreUploadGuardError(new Error('GROUP_PREVIEW_ACCESS_DENIED'), true);
      }
    },
  };
}
