import {
  approveDeletes,
  chooseTargets,
  type DeleteTarget,
  deleteReportForAgent,
  takeDeleteConfirmation,
} from '../../services/ai/delete-confirmation.ts';
import { confirmRecipientApproval, finishRecipientApproval } from '../../services/ai/recipient-confirmation.ts';
import { executeTool } from '../../services/ai/tool-executor.ts';
import { enrichAgenda, enrichAgendaEvents } from '../../services/event/agenda-enrichment.ts';
import { agendaImageErrorMessage, sendAgendaImage } from '../../utils/agenda-image.ts';
import { editAgendaText, sendAgendaText } from '../commands/agenda-text.ts';
// src/bot/handlers/callback.handler.ts

import { TZDate } from '@date-fns/tz';
import type { AnyScene } from '@gramio/scenes';
import { InlineKeyboard } from 'gramio';
import { z } from 'zod';
import type { Lang } from '../../config/constants.ts';
import { CB, t, toLang } from '../../config/constants.ts';
import type { CalendarProposalRepository } from '../../database/repositories/calendar-proposal.repository.ts';
import type { CallSettingsRepository } from '../../database/repositories/call-settings.repository.ts';
import type { ChatHistoryRepository } from '../../database/repositories/chat-history.repository.ts';
import type { ContactRepository } from '../../database/repositories/contact.repository.ts';
import type { EditProposalRepository } from '../../database/repositories/edit-proposal.repository.ts';
import type { EventRepository } from '../../database/repositories/event.repository.ts';
import type { EventReminderRepository } from '../../database/repositories/event-reminder.repository.ts';
import type { FeedbackRepository } from '../../database/repositories/feedback.repository.ts';
import type { GoogleCalendarRepository } from '../../database/repositories/google-calendar.repository.ts';
import type { GroupChatRepository } from '../../database/repositories/group-chat.repository.ts';
import type { IntentRepository } from '../../database/repositories/intent.repository.ts';
import type { InvitationRepository } from '../../database/repositories/invitation.repository.ts';
import type { SecretaryRepository } from '../../database/repositories/secretary.repository.ts';
import type { SharingSettingsRepository } from '../../database/repositories/sharing-settings.repository.ts';
import type { UserRepository } from '../../database/repositories/user.repository.ts';
import type { CalendarEvent, CreateEventData, Invitation, UpdateEventData, User } from '../../database/types.ts';
import type { EventService } from '../../services/event/event-service.ts';
import {
  formatDayAgenda,
  formatEventDetail,
  formatInvitation,
  formatWeekAgenda,
} from '../../services/event/formatters.ts';
import type { GoogleOAuthService } from '../../services/google/oauth.ts';
import type { HolidayService } from '../../services/holiday/holiday-service.ts';
import { mapDailyAgendaData, mapWeeklyOverviewData } from '../../services/image/data-mapper.ts';
import { renderConflictImage } from '../../services/image/render-conflict.ts';
import type { ImageRenderer } from '../../services/image/render-service.ts';
import type { AdminEditSession } from '../../services/intent/admin-edit-session.ts';
import { ConflictService } from '../../services/invite/conflict-service.ts';
import { eventVenue, withMapButton } from '../../services/location/event-venue.ts';
import { formatLocationHtml } from '../../services/location/format-location.ts';
import type { NotificationPreferencesService } from '../../services/notification/preferences.ts';
import type { SceneName, ScenePauseService } from '../../services/scene-pause.ts';
import {
  formatAnsweredInvitationCard,
  invitationAnswerLabel,
} from '../../services/sharing/answered-invitation-card.ts';
import { readInvitationRoster } from '../../services/sharing/invitation-roster.ts';
import { invitationRsvpKeyboard } from '../../services/sharing/invitation-rsvp-keyboard.ts';
import type { InvitationResult, InvitationService } from '../../services/sharing/invitation-service.ts';
import { guessCountryFromTimezone, resolveTimezone } from '../../services/timezone/timezone-service.ts';
import type { StressDictionary } from '../../services/voice/stress-dictionary.ts';
import {
  fixDateOrdinals,
  fixLineBreaks,
  markStress,
  numbersToWords,
  stripMarkdown,
  transliterateEnglish,
} from '../../services/voice/stress-marker.ts';
import type { WeatherService } from '../../services/weather/weather-service.ts';
import { autoPin } from '../../utils/auto-pin.ts';
import { getDayRangeUtc, getWeekRangeUtc, localCalendarWeekDays } from '../../utils/date.ts';
import { formatProposedTime } from '../../utils/invite-time-format.ts';
import { jsonCodec } from '../../utils/json-codec.ts';
import { cmdLogger, imageLogger } from '../../utils/logger.ts';
import { escapeHtml, formatUtcOffset, type ParseMode } from '../../utils/telegram.ts';
import { getTheme } from '../../worker/templates/themes.ts';
import { buildCalendarPickerKeyboard, handleCalendarPickerCallback } from '../commands/calendars.ts';
import { handleDeleteCallback, handleDeleteConfirmCallback } from '../commands/delete.ts';
import { type DisconnectDeps, executeDisconnect } from '../commands/disconnect-google.ts';
import { handleEditCallback, handleEditFieldCallback } from '../commands/edit.ts';
import { handleFeatureTourCallback } from '../commands/feature-tour.ts';
import { handleHolidayCallback } from '../commands/holidays.ts';
import { invitePickPrompt } from '../commands/invite.ts';
import { handleMonth } from '../commands/month.ts';
import { buildSearchResultsView, findSearchResults } from '../commands/search.ts';
import { handleSettingsCallback, pendingGroupTzInput } from '../commands/settings.ts';
import { getGroupId, isGroup } from '../group-context.ts';
import {
  EVENT_PICKER_MAX_ITEMS,
  EVENT_PICKER_PAGE_SIZE,
  editFieldKeyboard,
  eventActionsKeyboard,
  eventPickerKeyboard,
  inviteContactPickerKeyboard,
  parseEventPickerPage,
} from '../keyboards.ts';
import type { AddEventState, OnboardingState, TimezoneState } from '../scenes/types.ts';
import type { BotCallbackContext } from '../types.ts';
import { type AgentContinuationDeps, continueWithAgent } from './agent-continuation.ts';
import { handleNotifyCallback } from './notify-callback.ts';
import { handleSnoozeCallback } from './snooze-callback.ts';

type HandlerFn = (
  ctx: BotCallbackContext,
  payload: string,
  parts: string[],
  user: User,
  data: string,
) => Promise<unknown>;

/**
 * Parse ai_btn payload into answer text and optional group restriction.
 * Payload format: "{text}" (private) or "{userId}:{text}" (group).
 *
 * The format is intentionally interpreted with chat context. Without that, a
 * perfectly valid private answer such as "19:00" looks exactly like the legacy
 * group prefix "19:<answer>" and gets truncated to "00". Group callbacks are
 * the only place where a numeric prefix has authorization meaning.
 */
export function parseAiBtnPayload(
  payload: string,
  allowUserRestriction = false,
): { answerText: string; restrictedToUserId?: number } {
  if (allowUserRestriction) {
    const colon = payload.indexOf(':');
    if (colon !== -1 && /^\d+$/.test(payload.slice(0, colon))) {
      return { answerText: payload.slice(colon + 1), restrictedToUserId: Number(payload.slice(0, colon)) };
    }
  }
  return { answerText: payload };
}

export interface CallbackHandlerOpts {
  calendarRepo?: GoogleCalendarRepository;
  disconnectDeps?: DisconnectDeps;
  onCalendarsDone?: (userId: number) => Promise<void>;
  renderService?: ImageRenderer;
  invitationService?: InvitationService;
  eventRepo?: EventRepository;
  chatHistoryRepo?: ChatHistoryRepository;
  /** Runs the AI on an `ai_btn` answer; the logging middleware already saved it to chat_history. */
  onAiButtonClick?: (userId: number, chatId: number, text: string) => Promise<void>;
  /** Runs the AI on a bot-composed turn (recipient confirmation), saving it to chat_history first. */
  agentContinuation?: AgentContinuationDeps;
  oauthDeps?: {
    oauthService: GoogleOAuthService;
    stateStore: { set(key: string, value: string, ttl: number): Promise<void> };
  };
  invitationNotifyDeps?: {
    userRepo: UserRepository;
    sendMessage: (
      chatId: number,
      text: string,
      options: { parse_mode: ParseMode; reply_markup?: InlineKeyboard },
    ) => Promise<void>;
    editMessage?: (chatId: number, messageId: number, text: string, markup?: InlineKeyboard) => Promise<void>;
    sendPhoto?: (chatId: number, photo: File) => Promise<void>;
    sendDocument?: (chatId: number, document: File, caption: string) => Promise<void>;
  };
  onboardingScene?: AnyScene;
  editProposalDeps?: {
    editProposalRepo: EditProposalRepository;
    sendMessage: (chatId: number, text: string, options?: { parse_mode: ParseMode }) => Promise<void>;
    enqueueSyncJob?: (job: { type: string; userId: number; eventId: number; action: string }) => Promise<void>;
  };
  /** Set only when the bot can place calls; without it /settings hides call reminders. */
  callSettingsRepo?: CallSettingsRepository;
  sharingSettingsRepo?: SharingSettingsRepository;
  feedbackDeps?: {
    feedbackRepo: FeedbackRepository;
    adminReplySession: Map<number, { threadId: number; userId: number; chatId?: number; topicThreadId?: number }>;
    sendMessage: (chatId: number, text: string) => Promise<void>;
    adminId?: number;
  };
  userRepo?: UserRepository;
  intentDeps?: {
    intentRepo: IntentRepository;
    intentMatcher?: { reload: () => void };
    adminEditSessions?: Map<number, AdminEditSession>;
    adminId?: number;
  };
  secretaryDeps?: SecretaryDeps;
  proposalDeps?: ProposalDeps;
  snoozeDeps?: SnoozeDeps;
  forceInviteDeps?: ForceInviteDeps;
  proposeTimeSessions?: Map<number, { invitationId: number }>;
  invitationRepo?: InvitationRepository;
  voiceDeps?: {
    sileroTts?: { synthesize: (text: string) => Promise<Buffer> };
    kokoroTts?: { synthesize: (text: string) => Promise<Buffer> };
    sendVoice: (chatId: number, audio: Buffer) => Promise<void>;
    stressDictionary?: StressDictionary;
  };
  contactRepo?: ContactRepository;
  timezoneScene?: AnyScene;
  connectTelegramScene?: AnyScene;
  telegramDeps?: {
    sessionRepo: import('../../database/repositories/telegram-session.repository.ts').TelegramSessionRepository;
    masterKey: Buffer | null;
  };
  groupRepo?: GroupChatRepository;
  scenePauseDeps?: {
    sceneStorage: { get(key: string): Promise<unknown>; delete(key: string): unknown };
    scenePauseService: ScenePauseService;
  };
  triggerSync?: (userId: number) => Promise<void>;
  locationVerification?: import('../../services/location/location-verification-service.ts').LocationVerificationService;
  pendingGeoStore?: import('../../services/location/pending-geo-store.ts').PendingGeoStore;
  weatherService?: WeatherService;
}

/**
 * Answer a `page:N` callback of an event picker (delete/edit/invite) and
 * re-render the picker keyboard for that page, one item beyond the page
 * telling whether a further page exists. Personal events come from a SQL
 * query ordered by start, so fetching through this page is a stable prefix.
 * Group occurrences are not: their SQL limit applies to rows before recurring
 * templates expand, so every group page (and the command's first page) slices
 * the same EVENT_PICKER_MAX_ITEMS + 1 list. A malformed or out-of-range page
 * is ignored.
 */
async function renderEventPickerPage(
  ctx: BotCallbackContext,
  eventService: EventService,
  groupRepo: GroupChatRepository | undefined,
  user: User,
  rawPage: string,
  prefix: string,
  text: string,
): Promise<unknown> {
  await ctx.answer();
  const page = parseEventPickerPage(rawPage);
  if (page === null) return;
  const lang = (user.language ?? 'en') as 'en' | 'ru';
  const groupId = getGroupId(ctx);
  const pageOffset = page * EVENT_PICKER_PAGE_SIZE;

  const overfetched =
    groupId !== null
      ? eventService
          .getUpcomingForGroup(groupId, EVENT_PICKER_MAX_ITEMS + 1)
          .slice(pageOffset)
          .map((o) => ({ ...o.event, start_at: o.occurrence_start }))
      : eventService.getUpcoming(user.telegram_id, pageOffset + EVENT_PICKER_PAGE_SIZE + 1).slice(pageOffset);
  const timezone = groupId !== null ? (groupRepo?.getTimezone(groupId) ?? 'UTC') : user.timezone;

  const hasMore = overfetched.length > EVENT_PICKER_PAGE_SIZE;
  const pageItems = overfetched.slice(0, EVENT_PICKER_PAGE_SIZE);
  return ctx.editText(text, {
    reply_markup: eventPickerKeyboard(pageItems, timezone, prefix, lang, {
      page,
      hasMore,
      onPage: (p) => `${prefix}:page:${p}`,
    }),
  });
}

/**
 * Route all inline keyboard callbacks.
 * Callback data format: "prefix:payload" or "prefix:p1:p2"
 */
export function createCallbackHandler(
  eventService: EventService,
  editValueScene: AnyScene,
  holidayService: HolidayService,
  prefsService: NotificationPreferencesService,
  opts: CallbackHandlerOpts = {},
) {
  const {
    calendarRepo,
    disconnectDeps,
    onCalendarsDone,
    renderService,
    invitationService,
    eventRepo,
    chatHistoryRepo,
    onAiButtonClick,
    agentContinuation,
    oauthDeps,
    invitationNotifyDeps,
    onboardingScene,
    editProposalDeps,
    callSettingsRepo,
    sharingSettingsRepo,
    feedbackDeps,
    userRepo,
    intentDeps,
    secretaryDeps,
    proposalDeps,
    snoozeDeps,
    forceInviteDeps,
    proposeTimeSessions,
    invitationRepo,
    voiceDeps,
    contactRepo,
    timezoneScene,
    connectTelegramScene,
    telegramDeps,
    groupRepo,
    scenePauseDeps,
    triggerSync,
    locationVerification,
    pendingGeoStore,
    weatherService,
  } = opts;
  const dispatch = new Map<string, HandlerFn>();
  dispatch.set('ric', async (ctx, payload, _parts, user) => {
    const answer = async (text?: string) => {
      await ctx.answer(text ? { text } : undefined).catch(() => {});
    };
    if (!agentContinuation || ctx.from.id !== user.telegram_id) {
      await answer(t(user.language).aiTools.meta.recipientUnverified);
      return;
    }
    const approved = confirmRecipientApproval(payload, ctx.from.id, Number(ctx.chatId));
    if (!approved) {
      await answer(t(user.language).aiTools.meta.recipientUnverified);
      return;
    }
    await answer();
    try {
      await continueWithAgent(
        user,
        `Confirmed recipient Telegram ID ${approved.recipientId} for event ${approved.eventId}. Send that invitation with force=true; do not change the ID or use a conflicting username.`,
        agentContinuation,
      );
      finishRecipientApproval(payload, false);
    } catch (error) {
      finishRecipientApproval(payload, true);
      throw error;
    }
  });

  // Bot-rendered delete list (ask_user with event_ids): delete exactly the tapped set here, so a
  // model that deletes a different set, or no AI at all, cannot change what was confirmed.
  dispatch.set('dlc', async (ctx, payload, _parts, user) => {
    const tr = t(toLang(user.language)).aiTools.meta;
    const [confirmationId = '', choice = ''] = payload.split(':');
    const chatId = Number(ctx.chatId);
    const targets =
      agentContinuation && ['u', 'a', 'x'].includes(choice)
        ? takeDeleteConfirmation(confirmationId, ctx.from.id, chatId)
        : null;
    if (!agentContinuation || !targets) {
      await ctx.answer({ text: tr.deleteConfirmExpired, show_alert: true }).catch(() => {});
      return;
    }
    await ctx.answer().catch(() => {});
    const question = ctx.message?.text ?? '';
    const entities = ctx.message?.entities?.map((entity) => entity.payload) ?? [];
    const withResult = (result: string) => (question ? `${question}\n\n${result}` : result);
    if (choice === 'x') {
      await ctx.editText(withResult(tr.deleteCancelled), { entities });
      return;
    }

    const chosen = chooseTargets(targets, choice === 'a' ? 'all' : 'upcoming');
    approveDeletes(
      user.telegram_id,
      chatId,
      chosen.map((target) => target.eventId),
    );
    const groupInfo = chatId === user.telegram_id ? undefined : { isGroup: true, groupChatId: chatId };
    const agentCtx = agentContinuation.buildContext(user, chatId, '', groupInfo);
    const deleted: DeleteTarget[] = [];
    const failed: DeleteTarget[] = [];
    for (const target of chosen) {
      const result = await executeTool(agentCtx, 'delete_event', {
        event_id: target.eventId,
        scope: target.scope,
        ...(target.ownerId !== undefined && { owner_id: target.ownerId }),
      });
      (result.success ? deleted : failed).push(target);
    }
    const kept = targets.filter((target) => !chosen.includes(target));
    const summary = [tr.deleteDone(deleted.length)];
    if (kept.length > 0) summary.push(tr.deleteKeptPast(kept.length));
    if (failed.length > 0) summary.push(tr.deleteFailed(failed.map((target) => `«${target.title}»`).join(', ')));
    // The deletes are done: a failed edit (e.g. over 4096 characters) must not skip the report.
    const result = summary.join('\n');
    try {
      await ctx.editText(withResult(result), { entities });
    } catch {
      await ctx
        .editText(result)
        .catch((err: unknown) => cmdLogger.warn({ err }, 'Failed to edit the delete confirmation'));
    }
    await continueWithAgent(
      user,
      deleteReportForAgent({ deleted, kept, failed }, user.timezone),
      agentContinuation,
      chatId,
      agentCtx.changedDays,
    ).catch((err: unknown) => cmdLogger.error({ err }, 'AI continuation after delete confirmation failed'));
  });

  // Scene help — user asked AI for help during wizard
  dispatch.set(CB.SCENE_HELP, async (ctx, _payload, _parts, user) => {
    await ctx.answer();
    if (!scenePauseDeps) return;

    const rawScene = await scenePauseDeps.sceneStorage.get(`@gramio/scenes:${user.telegram_id}`);
    if (!rawScene) return;

    const KNOWN_SCENES: SceneName[] = ['add_event', 'timezone', 'onboarding', 'edit_value', 'import'];
    let sceneName: SceneName = 'add_event';
    let step = 0;
    let sceneState: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(rawScene as string) as Record<string, unknown>;
      const parsedName = (parsed.name as string) ?? 'add_event';
      sceneName = (KNOWN_SCENES.includes(parsedName as SceneName) ? parsedName : 'add_event') as SceneName;
      step = (parsed.step as number) ?? 0;
      sceneState = (parsed.state as Record<string, unknown>) ?? {};
    } catch {
      // proceed with defaults
    }

    await scenePauseDeps.scenePauseService.save(user.telegram_id, { sceneName, step, sceneState });

    const lang = user.language as 'en' | 'ru';
    await ctx.send(t(lang).callbackErrors.sceneHelpPrompt);
  });

  // Event view — also the search-results picker (CB.EVENT_VIEW is search.ts's only prefix)
  dispatch.set(CB.EVENT_VIEW, async (ctx, payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    if (payload === 'cancel') {
      await ctx.answer();
      return ctx.editText(t(lang).callbackErrors.closed);
    }
    if (payload === 'noop') {
      await ctx.answer();
      return;
    }
    // Search-results page — payload: "page:N:{query}"
    if (payload.startsWith('page:')) {
      await ctx.answer();
      const rest = payload.slice('page:'.length);
      const colonIdx = rest.indexOf(':');
      const page = colonIdx === -1 ? null : parseEventPickerPage(rest.slice(0, colonIdx));
      const query = rest.slice(colonIdx + 1).trim();
      if (page === null || !query) return;
      const groupId = getGroupId(ctx);
      const timezone = groupId !== null ? (groupRepo?.getTimezone(groupId) ?? user.timezone) : user.timezone;
      const results = findSearchResults(eventService, user, groupId, query);
      const { text, keyboard } = buildSearchResultsView(results, page, timezone, user.language as 'en' | 'ru', query);
      return editAgendaText(ctx, text, { reply_markup: keyboard });
    }
    const eventId = Number(payload);
    const event = eventService.getEvent(eventId, user.telegram_id);
    if (!event) return ctx.answer({ text: t(lang).callbackErrors.notFound });
    const detail = formatEventDetail(
      enrichAgendaEvents(
        [event],
        {
          userId: user.telegram_id,
          language: user.language as 'en' | 'ru',
          groupId: isGroup(ctx) ? (getGroupId(ctx) ?? undefined) : undefined,
        },
        eventService.agendaRepository,
      )[0]!,
      user.timezone,
      user.language,
    );
    await ctx.answer();
    return editAgendaText(ctx, detail, {
      parse_mode: 'HTML',
      reply_markup: withMapButton(eventActionsKeyboard(eventId, user.language as 'en' | 'ru'), event, lang),
    });
  });

  // Event edit — payload: "42" (one-off), "42:2026-03-15T10:00:00Z" (recurring), or "page:N"
  dispatch.set(CB.EVENT_EDIT, async (ctx, payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    if (payload === 'cancel') {
      await ctx.answer();
      return ctx.editText(t(lang).callbackErrors.editCancelled);
    }
    if (payload === 'noop') {
      await ctx.answer();
      return;
    }
    if (payload.startsWith('page:')) {
      const rawPage = payload.slice('page:'.length);
      return renderEventPickerPage(ctx, eventService, groupRepo, user, rawPage, CB.EVENT_EDIT, t(lang).edit_pick);
    }
    const colonIdx = payload.indexOf(':');
    if (colonIdx === -1) {
      return handleEditCallback(ctx, eventService, user, Number(payload));
    }
    const eventId = Number(payload.slice(0, colonIdx));
    const occurrenceDate = payload.slice(colonIdx + 1);
    return handleEditCallback(ctx, eventService, user, eventId, occurrenceDate);
  });

  // Edit field
  dispatch.set(CB.EDIT_FIELD, async (ctx, payload, _parts, user) => {
    const [eidStr, field] = payload.split(':');
    if (field === 'cancel' || eidStr === 'cancel') {
      await ctx.answer();
      return ctx.editText(t((user.language ?? 'en') as Lang).callbackErrors.editCancelled);
    }
    return handleEditFieldCallback(ctx, user, Number(eidStr), field!, editValueScene);
  });

  // Event delete — payload: "42", "42:2026-03-15T10:00:00Z", or "page:N"
  dispatch.set(CB.EVENT_DELETE, async (ctx, payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    if (payload === 'cancel') {
      await ctx.answer();
      return ctx.editText(t(lang).callbackErrors.deletionCancelled);
    }
    if (payload === 'noop') {
      await ctx.answer();
      return;
    }
    if (payload.startsWith('page:')) {
      const rawPage = payload.slice('page:'.length);
      return renderEventPickerPage(ctx, eventService, groupRepo, user, rawPage, CB.EVENT_DELETE, t(lang).delete_pick);
    }
    const colonIdx = payload.indexOf(':');
    if (colonIdx === -1) {
      return handleDeleteCallback(ctx, eventService, user, Number(payload));
    }
    const eventId = Number(payload.slice(0, colonIdx));
    const occurrenceDate = payload.slice(colonIdx + 1);
    return handleDeleteCallback(ctx, eventService, user, eventId, occurrenceDate);
  });

  // Delete confirm
  dispatch.set(CB.EVENT_DELETE_CONFIRM, async (ctx, payload, _parts, user) => {
    return handleDeleteConfirmCallback(ctx, eventService, user, Number(payload));
  });

  // Recurring event edit scope — er:{eventId}:{occurrenceDate}:{scope}
  dispatch.set(CB.EVENT_RECURRENCE, async (ctx, payload, _parts, user) => {
    const [eidStr, ...rest] = payload.split(':');
    const eventId = Number(eidStr);
    const scope = rest.pop(); // 'this' or 'future'
    const occurrenceDate = rest.join(':'); // ISO date contains ':'
    const lang = (user.language ?? 'en') as Lang;

    if (scope === 'this') {
      const exception = eventService.editOccurrence(eventId, occurrenceDate, user.telegram_id);
      if (!exception) return ctx.answer({ text: t(lang).callbackErrors.error });
      await ctx.answer();
      return editAgendaText(
        ctx,
        formatEventDetail(
          enrichAgendaEvents(
            [exception],
            {
              userId: user.telegram_id,
              language: lang,
              groupId: isGroup(ctx) ? (getGroupId(ctx) ?? undefined) : undefined,
            },
            eventService.agendaRepository,
          )[0]!,
          user.timezone,
          lang,
        ),
        {
          parse_mode: 'HTML',
          reply_markup: editFieldKeyboard(exception.id, lang),
        },
      );
    }

    if (scope === 'future') {
      const newTemplate = eventService.splitRecurrence(eventId, occurrenceDate, user.telegram_id);
      if (!newTemplate) return ctx.answer({ text: t(lang).callbackErrors.error });
      await ctx.answer();
      return editAgendaText(
        ctx,
        formatEventDetail(
          enrichAgendaEvents(
            [newTemplate],
            {
              userId: user.telegram_id,
              language: lang,
              groupId: isGroup(ctx) ? (getGroupId(ctx) ?? undefined) : undefined,
            },
            eventService.agendaRepository,
          )[0]!,
          user.timezone,
          lang,
        ),
        {
          parse_mode: 'HTML',
          reply_markup: editFieldKeyboard(newTemplate.id, lang),
        },
      );
    }

    await ctx.answer();
  });

  // Recurring event delete scope — erd:{eventId}:{occurrenceDate}:{scope}
  dispatch.set(CB.RECURRENCE_DELETE, async (ctx, payload, _parts, user) => {
    const [eidStr, ...rest] = payload.split(':');
    const eventId = Number(eidStr);
    const scope = rest.pop();
    const occurrenceDate = rest.join(':');
    const lang = (user.language ?? 'en') as Lang;

    if (scope === 'this') {
      const event = eventService.getEvent(eventId, user.telegram_id);
      eventService.cancelOccurrence(eventId, user.telegram_id, occurrenceDate);
      await ctx.answer();
      return ctx.editText(t(lang).event_deleted(event?.title ?? '?'));
    }

    if (scope === 'future') {
      const event = eventService.getEvent(eventId, user.telegram_id);
      eventService.deleteFuture(eventId, occurrenceDate, user.telegram_id);
      await ctx.answer();
      return ctx.editText(t(lang).event_deleted(event?.title ?? '?'));
    }

    await ctx.answer();
  });

  // Month navigation
  dispatch.set(CB.MONTH_NAV, async (ctx, payload) => {
    await ctx.answer();
    return handleMonth(ctx, eventService, payload);
  });

  // Notifications
  dispatch.set(CB.NOTIFY, async (ctx, payload, _parts, user) => {
    return handleNotifyCallback(ctx, prefsService, user, payload);
  });

  // Holidays
  dispatch.set(CB.HOLIDAYS, async (ctx, payload, _parts, user) => {
    return handleHolidayCallback(ctx, holidayService, user, payload);
  });

  // Google Calendar callbacks
  dispatch.set(CB.GCAL, async (ctx, payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    const subParts = payload.split(':');
    const subAction = subParts[0];
    const subPayload = subParts.slice(1).join(':');

    if (subAction === 'sync') {
      await ctx.answer({ text: t(lang).gcal_status_sync_started });
      triggerSync?.(user.telegram_id).catch(() => {});
      return;
    }
    if (subAction === 'cal' && calendarRepo) {
      if (subPayload === 'open') {
        const calendars = calendarRepo.getCalendars(user.telegram_id);
        const keyboard = buildCalendarPickerKeyboard(calendars, lang);
        await ctx.answer();
        await ctx.send(t(lang).gcal_calendar_picker, { reply_markup: keyboard });
        return;
      }
      await handleCalendarPickerCallback(ctx, calendarRepo, user.telegram_id, subPayload, lang, onCalendarsDone);
      return;
    }
    if (subAction === 'disconnect') {
      if (subPayload === 'yes' && disconnectDeps) {
        await executeDisconnect(user.telegram_id, disconnectDeps);
        await ctx.answer();
        return ctx.editText(t(lang).gcal_disconnected);
      }
      await ctx.answer();
      return ctx.editText(t(lang).callbackErrors.disconnectCancelled);
    }
    if (subAction === 'onboard') {
      if (subPayload === 'later') {
        await ctx.answer();
        await ctx.message?.delete();
        return;
      }
      if (subPayload === 'connect') {
        if (oauthDeps) {
          const stateId = crypto.randomUUID();
          await oauthDeps.stateStore.set(
            `oauth:state:${stateId}`,
            JSON.stringify({ telegram_user_id: user.telegram_id, created_at: Date.now() }),
            300,
          );
          const authUrl = oauthDeps.oauthService.generateAuthUrl(stateId);
          const kb = new InlineKeyboard().url(t(lang).gcal_connect_button, authUrl);
          await ctx.answer();
          await ctx.editText(t(lang).gcal_connect_prompt, { reply_markup: kb });
        } else {
          await ctx.answer({ text: t(lang).gcal_connect_prompt });
        }
        return;
      }
    }
  });

  function agendaView(ctx: BotCallbackContext, user: User) {
    const chat = ctx.message?.chat;
    if (chat?.type === 'private') return { timezone: user.timezone, groupId: undefined };
    const groupId = getGroupId(ctx);
    if (!groupId || !Number.isSafeInteger(groupId) || groupId >= 0) return null;
    const group = groupRepo?.findByChatId(groupId);
    if (!group?.is_active || !group.timezone) return null;
    try {
      new Intl.DateTimeFormat('en', { timeZone: group.timezone });
    } catch {
      return null;
    }
    return { timezone: group.timezone, groupId };
  }

  // Image: daily agenda
  dispatch.set(CB.IMG_DAILY, async (ctx, payload, _parts, user) => {
    if (!renderService) {
      await ctx.answer();
      return;
    }
    const dateIso = payload;
    const lang = (user.language ?? 'en') as Lang;
    await ctx.answer();

    const view = agendaView(ctx, user);
    if (!view) return;
    const { timezone, groupId } = view;
    const now = new Date();
    const [year, month, day] = dateIso.split('-').map(Number);
    const dayDate = new TZDate(year!, month! - 1, day!, 12, timezone);
    const { start, end } = getDayRangeUtc(dayDate, timezone);
    const occurrences = enrichAgenda(
      groupId === undefined
        ? eventService.getEventsForDay(user.telegram_id, dayDate, timezone)
        : eventService.getEventsInRangeForGroup(groupId, start, end),
      { userId: user.telegram_id, language: lang, groupId },
      eventService.agendaRepository,
    );

    const userNow = new TZDate(now, timezone);
    const todayIso = userNow.toISOString().slice(0, 10);
    const isToday = dateIso === todayIso;
    const currentTimeMinutes = isToday ? userNow.getHours() * 60 + userNow.getMinutes() : undefined;

    const holidays = holidayService.getHolidaysForDate(user.telegram_id, dateIso);

    const imgData = mapDailyAgendaData({
      occurrences,
      dateIso,
      timezone,
      locale: user.language as 'ru' | 'en',
      theme: getTheme(),
      currentTimeMinutes,
      isHoliday: holidays.length > 0,
      holidayName: holidays[0]?.name,
    });

    try {
      const buffer = await renderService.renderDirect({
        type: 'daily-agenda',
        data: imgData,
        userId: user.telegram_id,
      });
      const file = new File([buffer], 'agenda.png', { type: 'image/png' });
      if (ctx.message) {
        const sent = await sendAgendaImage(file, {
          language: lang,
          sendPhoto: (photo) => ctx.message!.sendPhoto(photo),
          sendDocument: (document, options) => ctx.message!.sendDocument(document, options),
        });
        if (!sent) return;
        const chatId = Number(ctx.chatId ?? user.telegram_id);
        autoPin(chatId, sent.id, {
          pinChatMessage: (cid, messageId, options) =>
            ctx.bot.api.pinChatMessage({
              chat_id: cid,
              message_id: messageId,
              disable_notification: options.disable_notification,
            }),
          sendMessage: (cid, text) => ctx.bot.api.sendMessage({ chat_id: cid, text }).then(() => {}),
          isGroupChat: isGroup(ctx),
          groupChatRepo: groupRepo,
        }).catch((err) => {
          imageLogger.error({ err }, 'autoPin failed');
        });
      } else {
        await ctx.answer({ text: t(lang).callbackErrors.couldNotSendImage });
      }
    } catch (err) {
      imageLogger.error({ err }, 'Render failed');
      if (ctx.message) {
        await ctx.message.send(agendaImageErrorMessage(err) ?? t(lang).callbackErrors.imageGenerationFailed);
      } else {
        await ctx.answer({ text: t(lang).callbackErrors.renderFailed });
      }
    }
  });

  // Image: weekly overview
  dispatch.set(CB.IMG_WEEKLY, async (ctx, payload, _parts, user) => {
    if (!renderService) {
      await ctx.answer();
      return;
    }
    const weekStartIso = payload;
    const lang = (user.language ?? 'en') as Lang;
    await ctx.answer();

    const view = agendaView(ctx, user);
    if (!view) return;
    const { timezone, groupId } = view;
    const now = new Date();
    const [year, month, day] = weekStartIso.split('-').map(Number);
    const weekStartDate = new TZDate(year!, month! - 1, day!, 12, timezone);
    const { start, end } = getWeekRangeUtc(weekStartDate, timezone);
    const occurrences = enrichAgenda(
      groupId === undefined
        ? eventService.getEventsInRange(user.telegram_id, start, end)
        : eventService.getEventsInRangeForGroup(groupId, start, end),
      { userId: user.telegram_id, language: lang, groupId },
      eventService.agendaRepository,
    );

    const occurrencesByDay = new Map<string, typeof occurrences>();
    for (const dayKey of localCalendarWeekDays(start, timezone)) {
      occurrencesByDay.set(dayKey, []);
    }
    for (const occ of occurrences) {
      const occDate = new TZDate(new Date(occ.occurrence_start), timezone).toISOString().slice(0, 10);
      const dayList = occurrencesByDay.get(occDate);
      if (dayList) {
        dayList.push(occ);
      }
    }

    const userNow = new TZDate(now, timezone);
    const todayIso = userNow.toISOString().slice(0, 10);

    const imgData = mapWeeklyOverviewData({
      occurrencesByDay,
      weekStartIso,
      timezone,
      locale: user.language as 'ru' | 'en',
      theme: getTheme(),
      todayIso,
    });

    try {
      const buffer = await renderService.renderDirect({
        type: 'weekly-overview',
        data: imgData,
        userId: user.telegram_id,
      });
      const file = new File([buffer], 'week.png', { type: 'image/png' });
      if (ctx.message) {
        const sent = await sendAgendaImage(file, {
          language: lang,
          sendPhoto: (photo) => ctx.message!.sendPhoto(photo),
          sendDocument: (document, options) => ctx.message!.sendDocument(document, options),
        });
        if (!sent) return;
        const chatId = Number(ctx.chatId ?? user.telegram_id);
        autoPin(chatId, sent.id, {
          pinChatMessage: (cid, messageId, options) =>
            ctx.bot.api.pinChatMessage({
              chat_id: cid,
              message_id: messageId,
              disable_notification: options.disable_notification,
            }),
          sendMessage: (cid, text) => ctx.bot.api.sendMessage({ chat_id: cid, text }).then(() => {}),
          isGroupChat: isGroup(ctx),
          groupChatRepo: groupRepo,
        }).catch((err) => {
          imageLogger.error({ err }, 'autoPin failed');
        });
      } else {
        await ctx.answer({ text: t(lang).callbackErrors.couldNotSendImage });
      }
    } catch (err) {
      imageLogger.error({ err }, 'Render failed');
      if (ctx.message) {
        await ctx.message.send(agendaImageErrorMessage(err) ?? t(lang).callbackErrors.imageGenerationFailed);
      } else {
        await ctx.answer({ text: t(lang).callbackErrors.renderFailed });
      }
    }
  });

  // Invitation actions
  dispatch.set(CB.INVITATION_ACTION, async (ctx, _payload, parts, user) => {
    if (!invitationService) return;
    const subAction = parts[1];
    const invId = Number(parts[2]);
    const lang = (user.language ?? 'en') as Lang;

    if (subAction === 'keep') {
      await ctx.answer(t(lang).invitation_accepted);
      return;
    }

    if (subAction === 'propose') {
      const offsetStr = parts[3];
      const inv = invitationRepo?.findById(invId);
      if (!inv) {
        await ctx.answer({ text: t(lang).invitation_not_found });
        return;
      }
      const event = eventRepo?.findById(inv.event_id, inv.inviter_id);

      if (offsetStr === '+30' || offsetStr === '+60') {
        const offsetMs = offsetStr === '+30' ? 30 * 60_000 : 60 * 60_000;
        const baseTime = event?.start_at ? new Date(event.start_at).getTime() : Date.now();
        const proposedTime = new Date(baseTime + offsetMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const propResult = invitationService.proposeTime(invId, user.telegram_id, proposedTime);
        if (!propResult.success) {
          await ctx.answer({
            text: propResult.reason ? t(lang)[propResult.reason] : (propResult.error ?? t(lang).callbackErrors.error),
          });
          return;
        }
        const formatted = formatProposedTime(proposedTime, user.timezone, lang);
        const proposalSent = t(lang).invite_propose_sent(formatted);
        await ctx.answer();
        await ctx.editText(proposalSent, { parse_mode: 'HTML' }).catch(() => {});
        // The +30/+60 buttons sit on a separate prompt, so the invitation card still has its RSVP buttons.
        // Replace it with the notice a typed proposal leaves: the location refresh skips pending cards
        // with a proposed time, relying on no such card still showing live buttons.
        // Re-read first: an answer given before this stale tap, or during the awaits above, must stay visible.
        const latest = invitationRepo?.findById(invId);
        if (
          latest?.status === 'pending' &&
          latest.proposed_time === proposedTime &&
          latest.message_id &&
          latest.chat_id &&
          invitationNotifyDeps?.editMessage
        ) {
          await invitationNotifyDeps
            .editMessage(latest.chat_id, latest.message_id, proposalSent)
            .catch((err: unknown) => {
              cmdLogger.warn(
                { err, invitationId: invId },
                'Failed to replace the invitation card after a quick proposal',
              );
            });
        }
        if (invitationNotifyDeps && event) {
          notifyInviterProposal(
            inv,
            user,
            formatted,
            event.title ?? `Event #${inv.event_id}`,
            invitationNotifyDeps,
          ).catch(() => {});
        }
      } else {
        if (proposeTimeSessions) {
          proposeTimeSessions.set(user.telegram_id, { invitationId: invId });
        }
        await ctx.answer();
        const msgs = t(lang);
        const quickKeyboard = new InlineKeyboard()
          .text(msgs.invite_propose_plus30, `${CB.INVITATION_ACTION}:propose:${invId}:+30`)
          .text(msgs.invite_propose_plus60, `${CB.INVITATION_ACTION}:propose:${invId}:+60`);
        await ctx.message?.send(msgs.invite_propose_ask, { reply_markup: quickKeyboard });
      }
      return;
    }

    if (subAction === 'reschedule') {
      const moveEventToProposedTime = (eventId: number, proposedTime: string) => {
        const event = eventRepo?.findById(eventId, user.telegram_id);
        if (!event || !eventService) return null;
        const durationMs = event.end_at ? new Date(event.end_at).getTime() - new Date(event.start_at).getTime() : 0;
        const newEnd =
          durationMs > 0 ? new Date(new Date(proposedTime).getTime() + durationMs).toISOString() : undefined;
        return eventService.updateEvent(event.id, user.telegram_id, {
          start_at: proposedTime,
          ...(newEnd ? { end_at: newEnd } : {}),
        });
      };
      const reschedResult = invitationService.rescheduleFromProposal(invId, user.telegram_id, moveEventToProposedTime);
      if (reschedResult.reason === 'invite_proposal_closed') {
        await answerProposalClosed(ctx, lang);
        return;
      }
      if (!reschedResult.success) {
        await ctx.answer({ text: reschedResult.error ?? t(lang).callbackErrors.error });
        return;
      }
      const invitation = reschedResult.invitation!;
      const proposedTime = reschedResult.proposedTime!;
      const event = eventRepo?.findById(invitation.event_id, user.telegram_id);
      const formattedTimeInviter = formatProposedTime(proposedTime, user.timezone, lang);
      await ctx.answer();
      await ctx
        .editText(t(lang).invite_rescheduled_inviter(formattedTimeInviter), { parse_mode: 'HTML' })
        .catch(() => {});
      if (invitationNotifyDeps) {
        const eventTitle = event?.title ?? `Event #${invitation.event_id}`;
        const inviteeUser = invitationNotifyDeps.userRepo.findByTelegramId(invitation.invitee_id);
        const inviteeLang = (inviteeUser?.language ?? 'en') as Lang;
        const inviteeTz = inviteeUser?.timezone ?? 'UTC';
        const formattedTimeInvitee = formatProposedTime(proposedTime, inviteeTz, inviteeLang);
        invitationNotifyDeps
          .sendMessage(
            invitation.invitee_id,
            t(inviteeLang).invite_rescheduled_invitee(eventTitle, formattedTimeInvitee),
            { parse_mode: 'HTML' },
          )
          .catch(() => {});
      }
      return;
    }

    if (subAction === 'dismiss') {
      const keepResult = invitationService.keepOriginalTime(invId, user.telegram_id);
      if (keepResult.reason === 'invite_proposal_closed') {
        await answerProposalClosed(ctx, lang);
        return;
      }
      if (!keepResult.success) {
        await ctx.answer({ text: keepResult.error ?? t(lang).callbackErrors.error });
        return;
      }
      const invitation = keepResult.invitation!;
      const event = eventRepo?.findById(invitation.event_id, user.telegram_id);
      const inviteeUser = invitationNotifyDeps?.userRepo.findByTelegramId(invitation.invitee_id);
      const inviteeLang = (inviteeUser?.language ?? 'en') as Lang;
      const inviteeTz = inviteeUser?.timezone ?? 'UTC';
      const formattedOriginal = event?.start_at ? formatProposedTime(event.start_at, inviteeTz, inviteeLang) : '';
      await ctx.answer();
      await ctx.editText(t(lang).invite_kept_inviter, { parse_mode: 'HTML' }).catch(() => {});
      if (invitationNotifyDeps) {
        const eventTitle = event?.title ?? `Event #${invitation.event_id}`;
        invitationNotifyDeps
          .sendMessage(invitation.invitee_id, t(inviteeLang).invite_kept_invitee(eventTitle, formattedOriginal), {
            parse_mode: 'HTML',
          })
          .catch(() => {});
        if (invitationNotifyDeps.editMessage && invitation.message_id && invitation.chat_id) {
          const inviterUser = invitationNotifyDeps.userRepo.findByTelegramId(invitation.inviter_id);
          const inviterName = inviterUser?.first_name ?? inviterUser?.username ?? `#${invitation.inviter_id}`;
          const originalText = event
            ? formatInvitation(
                event,
                event.timezone,
                inviteeLang,
                inviterName,
                invitation.inviter_id,
                inviterUser?.username ?? undefined,
                inviteeUser?.timezone ?? null,
                !!inviteeUser?.onboarding_completed,
                invitationRepo ? readInvitationRoster(invitationRepo, event.id, invitation.chat_id) : null,
              )
            : t(inviteeLang).invitation_received(escapeHtml(eventTitle), escapeHtml(inviterName));
          invitationNotifyDeps
            .editMessage(
              invitation.chat_id,
              invitation.message_id,
              originalText,
              invitationRsvpKeyboard(invitation.id, inviteeLang, event ?? null),
            )
            .catch(() => {});
        }
      }
      return;
    }

    let result: InvitationResult | undefined;
    if (subAction === 'accept') {
      result = invitationService.acceptInvitation(invId, user.telegram_id);
    } else if (subAction === 'decline') {
      result = invitationService.declineInvitation(invId, user.telegram_id);
    } else if (subAction === 'maybe') {
      result = invitationService.maybeInvitation(invId, user.telegram_id);
    }

    if (!result) {
      await ctx.answer();
      return;
    }

    if (result.success) {
      const answer = subAction === 'accept' ? 'accepted' : subAction === 'decline' ? 'declined' : 'maybe';
      await ctx.answer(invitationAnswerLabel(answer, lang));

      const event = eventRepo?.findById(result.invitation?.event_id ?? 0, result.invitation?.inviter_id ?? 0);
      // A group chat must be identified to be checked against the roster's privacy rule; fail closed.
      const rosterChatId = isGroup(ctx) ? getGroupId(ctx) : user.telegram_id;
      const editText = await formatAnsweredInvitationCard(
        answer,
        event ?? null,
        {
          userId: user.telegram_id,
          language: lang,
          timezone: user.timezone,
          groupId: isGroup(ctx) ? (getGroupId(ctx) ?? undefined) : undefined,
        },
        { agendaRepository: eventService.agendaRepository, weatherService },
        event && invitationRepo && rosterChatId !== null
          ? readInvitationRoster(invitationRepo, event.id, rosterChatId)
          : null,
      );
      await editAgendaText(ctx, editText, { parse_mode: 'HTML' }).catch(() => {});

      // Notify inviter about the response
      if (invitationNotifyDeps && result.invitation) {
        notifyInviter(
          result.invitation,
          subAction as 'accept' | 'decline' | 'maybe',
          user,
          invitationNotifyDeps,
          eventRepo,
          renderService,
        ).catch(() => {});
      }

      // Start onboarding if not completed
      if (!user.onboarding_completed && onboardingScene) {
        await ctx.scene.enter(onboardingScene);
      }
    } else {
      await ctx.answer(result.reason ? t(lang)[result.reason] : (result.error ?? t(lang).callbackErrors.error));
    }
  });

  // Group RSVP — any member of a group event responds for themselves.
  // Callback data: "grsvp:<eventId>:going|notgoing". callback_data is forgeable, so it is NOT an
  // authorization boundary: the RSVP is bound to the group whose message carried the button. The
  // chat Telegram reports for that message is the real group id, and `recordGroupAttendance`
  // requires an active invitation linking the event to that group before writing anything.
  dispatch.set(CB.GROUP_RSVP, async (ctx, _payload, parts, user) => {
    if (!invitationService) return;
    const lang = (user.language ?? 'en') as Lang;
    const eventId = Number(parts[1]);
    const action = parts[2];
    if (!Number.isInteger(eventId) || (action !== 'going' && action !== 'notgoing')) {
      cmdLogger.warn({ userId: user.telegram_id, data: parts.join(':') }, 'Malformed group RSVP callback');
      await ctx.answer();
      return;
    }
    // Fail closed: a group RSVP can only originate from a group/supergroup message. Without a
    // group chat id (private chat, channel, or no chat at all) the tap cannot be bound to a
    // group, so we reject it and write nothing.
    const groupChatId = getGroupId(ctx);
    if (groupChatId === null) {
      cmdLogger.warn({ userId: user.telegram_id, eventId }, 'Group RSVP tap outside a group chat');
      await ctx.answer({ text: t(lang).group_rsvp_not_authorized });
      return;
    }
    const status = action === 'going' ? 'accepted' : 'declined';
    const result = invitationService.recordGroupAttendance(eventId, user.telegram_id, status, groupChatId);
    if (!result.success) {
      await ctx.answer({ text: t(lang).group_rsvp_not_authorized });
      return;
    }
    // Toast only — never edit the shared group message, or one member's tap would replace the
    // RSVP keyboard for everyone else in the chat.
    await ctx.answer(action === 'going' ? t(lang).group_rsvp_recorded : t(lang).group_rsvp_removed);
  });

  // Edit proposal accept/reject
  dispatch.set(CB.EDIT_PROPOSAL, async (ctx, _payload, parts, user) => {
    if (!editProposalDeps) return;
    const subAction = parts[1];
    const proposalId = Number(parts[2]);
    const lang = (user.language ?? 'en') as Lang;
    const proposal = editProposalDeps.editProposalRepo.findById(proposalId);

    if (!proposal) {
      await ctx.answer({ text: t(lang).callbackErrors.proposalNotFound });
      return;
    }

    if (proposal.status !== 'pending') {
      await ctx.answer({ text: t(lang).callbackErrors.proposalAlreadyProcessed(proposal.status) });
      return;
    }

    const ownerId = eventService.getEventOwnerId(proposal.event_id);
    if (!ownerId) {
      await ctx.answer({ text: t(lang).callbackErrors.notFound });
      return;
    }
    if (ownerId !== user.telegram_id) {
      await ctx.answer({ text: t(lang).callbackErrors.notAuthorized });
      return;
    }

    // Resolve the event title up front — bypass soft-delete so the
    // proposer's notification always shows which event their proposal
    // referenced, even if the owner has since removed it. The lookup
    // still enforces ownership via the user.telegram_id check, so this
    // is not an IDOR (we already verified `ownerId === user.telegram_id`).
    const eventForTitle = eventService.getEventIncludingSoftDeleted(proposal.event_id, user.telegram_id);
    const eventTitle = eventForTitle?.title ?? `#${proposal.event_id}`;

    if (subAction === 'accept') {
      const isGoogleSync = proposal.source === 'google_sync';
      let updateData: UpdateEventData;
      let changesForDisplay: import('../../services/google/change-detection.ts').FieldChange[] = [];

      if (isGoogleSync) {
        changesForDisplay = JSON.parse(
          proposal.changes,
        ) as import('../../services/google/change-detection.ts').FieldChange[];
        updateData = {};
        for (const change of changesForDisplay) {
          if (change.field === 'all_day') {
            (updateData as Record<string, unknown>)[change.field] = change.newValue ? 1 : 0;
          } else {
            (updateData as Record<string, unknown>)[change.field] = change.newValue;
          }
        }
      } else {
        updateData = JSON.parse(proposal.changes) as UpdateEventData;
      }

      editProposalDeps.editProposalRepo.updateStatus(proposalId, 'accepted');
      const updated = eventService.updateEvent(proposal.event_id, user.telegram_id, updateData, {
        source: 'proposal_accept',
        skipProposalExpiry: true,
        excludeUserIds: [proposal.proposer_id],
      });
      await ctx.answer();
      await ctx.editText(
        updated
          ? t(lang).callbackErrors.proposalAccepted(updated.title)
          : t(lang).callbackErrors.proposalAcceptedNoEvent,
      );

      const proposerUser = userRepo?.findByTelegramId(proposal.proposer_id);
      const proposerLang = (proposerUser?.language ?? lang) as Lang;
      if (isGoogleSync && changesForDisplay.length > 0) {
        const { formatChanges } = await import('../../services/google/change-detection.ts');
        const diffText = formatChanges(changesForDisplay, proposerLang);
        editProposalDeps
          .sendMessage(proposal.proposer_id, t(proposerLang).sync.proposalAccepted(eventTitle, diffText))
          .catch(() => {});
      } else {
        editProposalDeps
          .sendMessage(proposal.proposer_id, t(proposerLang).callbackErrors.proposalAcceptedNotification(eventTitle))
          .catch(() => {});
      }
    } else if (subAction === 'reject') {
      editProposalDeps.editProposalRepo.updateStatus(proposalId, 'rejected');
      await ctx.answer();
      await ctx.editText(t(lang).callbackErrors.proposalRejected);

      if (proposal.source === 'google_sync' && editProposalDeps.enqueueSyncJob) {
        editProposalDeps
          .enqueueSyncJob({
            type: 'push-participant-event',
            userId: proposal.proposer_id,
            eventId: proposal.event_id,
            action: 'update',
          })
          .catch(() => {});
      }

      const proposerUser = userRepo?.findByTelegramId(proposal.proposer_id);
      const proposerLang = (proposerUser?.language ?? lang) as Lang;
      if (proposal.source === 'google_sync') {
        const changesForDisplay = JSON.parse(
          proposal.changes,
        ) as import('../../services/google/change-detection.ts').FieldChange[];
        const { formatChanges } = await import('../../services/google/change-detection.ts');
        const diffText = formatChanges(changesForDisplay, proposerLang);
        editProposalDeps
          .sendMessage(proposal.proposer_id, t(proposerLang).sync.proposalRejected(eventTitle, diffText))
          .catch(() => {});
      } else {
        editProposalDeps
          .sendMessage(proposal.proposer_id, t(proposerLang).callbackErrors.proposalRejectedNotification(eventTitle))
          .catch(() => {});
      }
    }
  });

  // AI ask_user button responses — trigger AI continuation
  dispatch.set('ai_btn', async (ctx, _payload, _parts, user, data) => {
    const firstColon = data.indexOf(':');
    const { answerText, restrictedToUserId } = parseAiBtnPayload(data.slice(firstColon + 1), isGroup(ctx));
    const lang = (user.language ?? 'en') as Lang;

    // In groups, only the user who triggered the question can answer
    const clickerId = ctx.from.id;
    if (restrictedToUserId !== undefined && clickerId !== restrictedToUserId) {
      await ctx.answer({ text: t(lang).callbackErrors.notYourQuestion, show_alert: false });
      return;
    }

    await ctx.answer();
    // Keep the question: after a destructive confirmation it is the user's only record of
    // what they agreed to. Appending at the end leaves the entity offsets valid.
    const question = ctx.message?.text ?? '';
    const entities = ctx.message?.entities?.map((entity) => entity.payload) ?? [];
    const answered = `✅ ${answerText}`;
    // A later tap from a client that still shows the buttons finds an answer already recorded,
    // the same option or another one: the AI must not get a second answer (a destructive
    // confirmation would run again, or run after the user declined it).
    if (/(?:^|\n\n)✅ [^\n]*$/.test(question)) {
      cmdLogger.info({ userId: user.telegram_id }, 'ai_btn tap on an already answered question ignored');
      return;
    }
    const kept = question ? `${question}\n\n${answered}` : answered;
    try {
      try {
        await ctx.editText(kept, { entities });
      } catch (err) {
        // Question plus answer can exceed Telegram's 4096 characters: record the answer alone.
        // editMessageText reports MESSAGE_TOO_LONG, sendMessage 'message is too long'.
        if (kept === answered || !/MESSAGE_TOO_LONG|message is too long/i.test(String(err))) throw err;
        await ctx.editText(answered);
      }
    } catch (err) {
      // Two taps racing on the same question: the second edit changes nothing, so stop here.
      if (String(err).includes('message is not modified')) return;
      // The edit only shows the answer in the chat; as with the delete confirmation, a failed
      // edit must not drop the user's answer.
      cmdLogger.warn({ err }, 'Failed to record the ask_user answer');
    }
    const cbChatId = ctx.chatId;
    if (onAiButtonClick && cbChatId) {
      onAiButtonClick(user.telegram_id, cbChatId, answerText).catch((e) => {
        cmdLogger.error({ err: e }, 'AI button continuation failed');
      });
    }
  });

  // Share navigator callbacks
  dispatch.set(CB.SHARE_EVENT, async (ctx, payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    const subParts = payload.split(':');
    const subAction = subParts[0]!;

    const view = agendaView(ctx, user);
    if (!view) {
      await ctx.answer();
      return;
    }
    const { timezone, groupId } = view;
    const viewer = { userId: user.telegram_id, language: lang, groupId };

    if (subAction === 'today' || subAction === 'tomorrow' || subAction === 'week') {
      const date = new TZDate(new Date(), timezone);
      if (subAction === 'tomorrow') date.setDate(date.getDate() + 1);
      const { start, end } = subAction === 'week' ? getWeekRangeUtc(date, timezone) : getDayRangeUtc(date, timezone);
      const occurrences = enrichAgenda(
        groupId === undefined
          ? subAction === 'week'
            ? eventService.getEventsForWeek(user.telegram_id, date, timezone)
            : eventService.getEventsForDay(user.telegram_id, date, timezone)
          : eventService.getEventsInRangeForGroup(groupId, start, end),
        viewer,
        eventService.agendaRepository,
      );
      await ctx.answer();
      if (occurrences.length === 0) return ctx.editText(t(lang).no_events_to_share);
      const agenda =
        subAction === 'week'
          ? formatWeekAgenda(occurrences, start, end, timezone, lang)
          : formatDayAgenda(occurrences, date.toISOString(), timezone, lang);
      if (!ctx.message) return;
      await sendAgendaText(ctx.message, `${agenda}\n\n${t(lang).callbackErrors.forwardHint}`);
      // Delivery is evidence: do not report success before all chunks were accepted.
      await ctx.editText(t(lang).callbackErrors.sentBelow);
      return;
    }

    if (subAction === 'evt') {
      const eventId = Number(subParts[1]);
      const event =
        groupId === undefined
          ? eventService.getEvent(eventId, user.telegram_id)
          : eventService.getEventForGroup(eventId, groupId);
      if (!event) return ctx.answer({ text: t(lang).callbackErrors.notFound });
      const detail = formatEventDetail(
        enrichAgendaEvents([event], viewer, eventService.agendaRepository)[0]!,
        timezone,
        lang,
      );
      await ctx.answer();
      if (!ctx.message) return;
      await sendAgendaText(ctx.message, `${detail}\n\n${t(lang).callbackErrors.forwardHint}`);
      await ctx.editText(t(lang).callbackErrors.sentBelow);
      return;
    }

    await ctx.answer();
  });

  // Invite: user picked an event → show contact picker
  dispatch.set(CB.INVITE_PICK, async (ctx, payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    if (payload === 'cancel') {
      await ctx.answer();
      await ctx.editText(t(lang).callbackErrors.cancelled);
      return;
    }
    if (payload === 'noop') {
      await ctx.answer();
      return;
    }
    if (payload.startsWith('page:')) {
      const rawPage = payload.slice('page:'.length);
      await renderEventPickerPage(ctx, eventService, groupRepo, user, rawPage, CB.INVITE_PICK, invitePickPrompt(lang));
      return;
    }
    const eventId = Number(payload);
    const event = eventService.getEvent(eventId, user.telegram_id);
    if (!event) return ctx.answer({ text: t(lang).callbackErrors.notFound });
    await ctx.answer();
    const contacts = contactRepo ? contactRepo.list(user.telegram_id) : [];
    await ctx.editText(
      lang === 'ru'
        ? `📨 Приглашение на: <b>${event.title}</b>\nВыберите кого пригласить:`
        : `📨 Inviting to: <b>${event.title}</b>\nChoose who to invite:`,
      { parse_mode: 'HTML', reply_markup: inviteContactPickerKeyboard(contacts, eventId, lang) },
    );
  });

  // Invite contact — invc:{eventId}:{telegramId|picker|chat|cancel}
  dispatch.set(CB.INVITE_CONTACT, async (ctx, payload, _parts, user) => {
    const invLang = (user.language ?? 'en') as Lang;
    if (payload === 'cancel') {
      await ctx.answer();
      await ctx.editText(t(invLang).callbackErrors.cancelled);
      return;
    }
    const colonIdx = payload.indexOf(':');
    const eventId = Number(payload.slice(0, colonIdx));
    const sub = payload.slice(colonIdx + 1);

    if (sub === 'picker' || sub === 'chat') {
      const event = eventService.getEvent(eventId, user.telegram_id);
      if (!event) {
        await ctx.answer({ text: t(invLang).callbackErrors.notFound });
        return;
      }
      await ctx.answer();
      await ctx.editText(t(invLang).callbackErrors.invitePickContact(event.title), { parse_mode: 'HTML' });
      const { Keyboard } = await import('gramio');
      if (sub === 'picker') {
        const kb = new Keyboard()
          .requestUsers(t(invLang).callbackErrors.inviteSelectUser, eventId, {
            user_is_bot: false,
            max_quantity: 10,
            request_name: true,
            request_username: true,
          })
          .resized()
          .oneTime();
        await ctx.send(t(invLang).callbackErrors.inviteTapButton, { reply_markup: kb });
      } else {
        const kb = new Keyboard()
          .requestChat(t(invLang).callbackErrors.inviteSelectGroup, eventId, {
            chat_is_channel: false,
          })
          .resized()
          .oneTime();
        await ctx.send(t(invLang).callbackErrors.inviteTapButton, { reply_markup: kb });
      }
      return;
    }

    // sub = telegramId — send invitation to known contact
    if (forceInviteDeps) {
      const inviteeId = Number(sub);
      const ownerId = eventService.getEventOwnerId(eventId);
      if (!ownerId) {
        await ctx.answer({ text: t(invLang).callbackErrors.notFound });
        return;
      }
      if (ownerId !== user.telegram_id) {
        await ctx.answer({ text: t(invLang).callbackErrors.notAuthorized });
        return;
      }
      const event = eventService.getEvent(eventId, user.telegram_id);
      const eventTitle = event?.title ?? `Event #${eventId}`;
      const inviterName = user.first_name ?? user.username ?? `User ${user.telegram_id}`;
      const result = forceInviteDeps.invitationService.sendInvitation(eventId, user.telegram_id, inviteeId);
      if (!result.success || !result.invitation) {
        await ctx.answer({ text: result.error ?? t(invLang).callbackErrors.error });
        return;
      }
      const invitation = result.invitation;
      const inviteeUser = userRepo?.findByTelegramId(inviteeId);
      const inviteeLang = (inviteeUser?.language ?? 'en') as Lang;
      const inviteeText = event
        ? formatInvitation(
            event,
            event.timezone,
            inviteeLang,
            inviterName,
            user.telegram_id,
            user.username ?? undefined,
            inviteeUser?.timezone ?? null,
            !!inviteeUser?.onboarding_completed,
            invitationRepo ? readInvitationRoster(invitationRepo, event.id, inviteeId) : null,
          )
        : t(inviteeLang).invitation_received(escapeHtml(eventTitle), escapeHtml(inviterName));
      await ctx.answer();
      await ctx.editText(t(invLang).invite_delivered(eventTitle), { parse_mode: 'HTML' });
      forceInviteDeps
        .sendMessage(inviteeId, inviteeText, {
          parse_mode: 'HTML',
          reply_markup: invitationRsvpKeyboard(invitation.id, inviteeLang, event),
        })
        .then((sent) => {
          forceInviteDeps.invRepo.setMessageInfo(invitation.id, sent.message_id, inviteeId);
        })
        .catch((err: unknown) => {
          cmdLogger.error({ err: err, inviteeId }, 'Invite contact send failed');
        });
    } else {
      await ctx.answer({ text: t(invLang).callbackErrors.notConfigured });
    }
  });

  // Invite force — callback: "inv_force:{eventId}:{inviteeIds}"
  dispatch.set(CB.INV_FORCE, async (ctx, payload, _parts, user) => {
    if (!forceInviteDeps) {
      await ctx.answer();
      return;
    }
    const invLang = (user.language ?? 'en') as Lang;
    const colonIdx = payload.indexOf(':');
    const eventId = Number(payload.slice(0, colonIdx));
    const inviteeIdsStr = payload.slice(colonIdx + 1);

    // Security: verify user is event owner
    const ownerId = eventService.getEventOwnerId(eventId);
    if (!ownerId) {
      await ctx.answer({ text: t(invLang).callbackErrors.notFound });
      return;
    }
    if (ownerId !== user.telegram_id) {
      await ctx.answer({ text: t(invLang).callbackErrors.notAuthorized });
      return;
    }

    const inviteeIds = inviteeIdsStr.split(',').map(Number).filter(Boolean);
    const eventForInv = eventService.getEvent(eventId, user.telegram_id);
    const eventTitle = eventForInv?.title ?? `Event #${eventId}`;
    const inviterName = user.first_name ?? user.username ?? `User ${user.telegram_id}`;

    await ctx.answer();
    await ctx.editText(t(invLang).callbackErrors.inviteSending);

    for (const inviteeId of inviteeIds) {
      const result = forceInviteDeps.invitationService.sendInvitation(eventId, user.telegram_id, inviteeId);
      if (!result.success || !result.invitation) continue;

      const invitation = result.invitation;
      const inviteeUser = userRepo?.findByTelegramId(inviteeId);
      const inviteeLang = (inviteeUser?.language ?? 'en') as Lang;
      const inviteeText = eventForInv
        ? formatInvitation(
            eventForInv,
            eventForInv.timezone,
            inviteeLang,
            inviterName,
            user.telegram_id,
            user.username ?? undefined,
            inviteeUser?.timezone ?? null,
            !!inviteeUser?.onboarding_completed,
            invitationRepo ? readInvitationRoster(invitationRepo, eventForInv.id, inviteeId) : null,
          )
        : t(inviteeLang).invitation_received(escapeHtml(eventTitle), escapeHtml(inviterName));
      forceInviteDeps
        .sendMessage(inviteeId, inviteeText, {
          parse_mode: 'HTML',
          reply_markup: invitationRsvpKeyboard(invitation.id, inviteeLang, eventForInv),
        })
        .then((sent) => {
          forceInviteDeps.invRepo.setMessageInfo(invitation.id, sent.message_id, inviteeId);
        })
        .catch((err: unknown) => {
          cmdLogger.error({ err: err, inviteeId }, 'Force invite send failed');
        });
    }

    await ctx.editText(t(invLang).invite_delivered(eventTitle), { parse_mode: 'HTML' });
  });

  // Invite retime — prompt to change event time
  dispatch.set(CB.INV_RETIME, async (ctx, payload, _parts, user) => {
    const invLang = (user.language ?? 'en') as Lang;
    const eventId = Number(payload);
    const ownerId = eventService.getEventOwnerId(eventId);
    if (!ownerId) {
      await ctx.answer({ text: t(invLang).callbackErrors.notFound });
      return;
    }
    if (ownerId !== user.telegram_id) {
      await ctx.answer({ text: t(invLang).callbackErrors.notAuthorized });
      return;
    }
    await ctx.answer();
    await ctx.editText(
      invLang === 'ru'
        ? '🕐 Используйте /edit чтобы изменить время события, затем повторите приглашение.'
        : '🕐 Use /edit to change the event time, then resend the invitation.',
    );
  });

  // Invite cancel
  dispatch.set(CB.INV_CANCEL, async (ctx, _payload, _parts, user) => {
    const invLang = (user.language ?? 'en') as Lang;
    await ctx.answer();
    await ctx.editText(t(invLang).callbackErrors.invitationCancelled);
  });

  // Feature tour
  dispatch.set(CB.FEATURE_TOUR, async (ctx, payload) => {
    return handleFeatureTourCallback(ctx, payload);
  });

  // Settings category picker
  dispatch.set('stg', async (ctx, payload, _parts, user) => {
    if (payload === 'change_tz') {
      if (!timezoneScene) {
        cmdLogger.error('timezoneScene not wired into createCallbackHandler');
        const lang = (user.language ?? 'en') as Lang;
        await ctx.answer(t(lang).callbackErrors.unavailable);
        return;
      }
      if (!ctx.message || !ctx.chatId) {
        cmdLogger.warn({ userId: user.telegram_id }, 'settings change_tz: missing message or chatId');
        await ctx.answer();
        return;
      }
      await ctx.answer();
      await ctx.scene.enter(timezoneScene, { settingsMsgId: ctx.message.id, settingsChatId: ctx.chatId });
      return;
    }
    const tgDeps =
      telegramDeps && connectTelegramScene
        ? {
            sessionRepo: telegramDeps.sessionRepo,
            masterKey: telegramDeps.masterKey,
            enterScene: async () => {
              await ctx.scene.enter(connectTelegramScene);
            },
          }
        : undefined;
    return handleSettingsCallback(
      ctx,
      user,
      payload,
      prefsService,
      callSettingsRepo,
      sharingSettingsRepo,
      userRepo,
      tgDeps,
    );
  });

  // Geo-location timezone: confirm update
  dispatch.set(CB.GEO_TZ_CONFIRM, async (ctx, payload, _parts, user) => {
    const tz = payload; // IANA timezone string, e.g. "Europe/Moscow"
    const lang = (user.language ?? 'en') as Lang;
    // Validate that the timezone is a real IANA zone
    try {
      Intl.DateTimeFormat(undefined, { timeZone: tz });
    } catch {
      await ctx.answer({ text: t(lang).callbackErrors.error });
      return;
    }
    if (!userRepo) {
      cmdLogger.warn({ userId: user.telegram_id }, 'GEO_TZ_CONFIRM: userRepo not available');
      await ctx.answer({ text: t(lang).callbackErrors.error });
      return;
    }
    const countryCode = guessCountryFromTimezone(tz);
    userRepo.update(user.telegram_id, {
      timezone: tz,
      ...(countryCode ? { country_code: countryCode } : {}),
    });
    const offset = formatUtcOffset(tz);
    await ctx.answer();
    await ctx.editText(t(lang).geo_tz_updated(tz, offset), { reply_markup: undefined });
  });

  // Geo-location timezone: dismiss (keep current)
  dispatch.set(CB.GEO_TZ_DISMISS, async (ctx, _payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    await ctx.answer();
    await ctx.editText(t(lang).geo_tz_dismissed, { reply_markup: undefined });
  });

  /** The confirmation edited into the picker or pin message: the title and the resolved place, linked. */
  function locationResolvedHtml(lang: Lang, eventId: number, userId: number): string {
    const event = eventRepo?.findById(eventId, userId);
    const place = event ? formatLocationHtml(event) : '';
    return t(lang).aiTools.location.locationResolved(escapeHtml(event?.title ?? ''), place);
  }

  // Location geo: user chose what to do with a geolocation pin (geo/city/other)
  dispatch.set(CB.LOCATION_GEO, async (ctx, _payload, parts, user) => {
    await ctx.answer();
    const lang = (user.language ?? 'en') as Lang;
    const msgs = t(lang);

    if (!locationVerification || !userRepo || !pendingGeoStore) return;

    const action = parts[1]; // 'geo', 'city', 'other'

    if (action === 'geo') {
      const eventId = Number.parseInt(parts[2] ?? '', 10);
      if (Number.isNaN(eventId)) return;

      const geo = await pendingGeoStore.get(user.telegram_id);
      if (!geo) {
        await ctx.editText(msgs.callbackErrors.error, { reply_markup: undefined });
        return;
      }

      const success = await locationVerification.resolveFromSharedLocation(eventId, geo, user.telegram_id);
      await pendingGeoStore.delete(user.telegram_id);

      if (success) {
        await ctx.editText(locationResolvedHtml(lang, eventId, user.telegram_id), {
          parse_mode: 'HTML',
          reply_markup: undefined,
        });
      } else {
        await ctx.editText(msgs.callbackErrors.error, { reply_markup: undefined });
      }
    } else if (action === 'city') {
      const lat = Number.parseFloat(parts[2] ?? '');
      const lng = Number.parseFloat(parts[3] ?? '');
      if (Number.isNaN(lat) || Number.isNaN(lng)) return;

      await pendingGeoStore.delete(user.telegram_id);

      const tz = resolveTimezone(lat, lng);
      const offset = formatUtcOffset(tz);
      if (tz !== user.timezone) {
        userRepo.update(user.telegram_id, { timezone: tz });
      }

      const reverseResult = await locationVerification.reverseGeocodeForCity(lat, lng);
      if (reverseResult?.city) {
        userRepo.update(user.telegram_id, { city: reverseResult.city });
      }

      await ctx.editText(
        tz !== user.timezone ? msgs.geo_tz_updated(tz, offset) : msgs.tz_same_from_location(tz, offset),
        { reply_markup: undefined },
      );
    } else if (action === 'other') {
      // Keep the pin in store — AI will see it via system prompt and can attach it
      // to any event the user names in chat. The pin auto-expires in 30 minutes.
      await ctx.editText(msgs.aiTools.location.geoOtherAck, { reply_markup: undefined });
    }
  });

  // Location candidate: `loc_cand:<eventId>:<pickerId>:<index|keep>` — the creator picked a place or kept the typed text
  dispatch.set(CB.LOCATION_CANDIDATE, async (ctx, _payload, parts, user) => {
    await ctx.answer();
    const lang = (user.language ?? 'en') as Lang;
    const msgs = t(lang);

    if (!locationVerification) return;

    const eventId = Number.parseInt(parts[1] ?? '', 10);
    if (Number.isNaN(eventId)) return;
    const pickerId = parts[2] ?? '';
    const choice = parts[3];

    if (choice === 'keep') {
      const kept = await locationVerification.keepTypedLocation(eventId, user.telegram_id, pickerId);
      await ctx.editText(
        kept
          ? msgs.aiTools.location.keptAsTyped(kept.title, kept.location ?? '')
          : msgs.aiTools.location.locationChoiceOutdated,
        { reply_markup: undefined },
      );
      return;
    }

    const choiceIndex = Number.parseInt(choice ?? '', 10);
    const resolved =
      !Number.isNaN(choiceIndex) &&
      (await locationVerification.handleLocationChoice(eventId, user.telegram_id, pickerId, choiceIndex));

    if (resolved) {
      await ctx.editText(locationResolvedHtml(lang, eventId, user.telegram_id), {
        parse_mode: 'HTML',
        reply_markup: undefined,
      });
      // The creator chose from text and links: show the chosen point on Telegram's map once. The
      // picker itself keeps map links; a venue per candidate would flood the chat.
      const event = eventService.getEvent(eventId, user.telegram_id);
      const venue = event ? eventVenue(event) : null;
      if (venue) {
        await ctx.sendVenue(venue).catch((err: unknown) => {
          cmdLogger.warn({ err, eventId, userId: user.telegram_id }, 'Failed to send the chosen place as a venue');
        });
      }
    } else {
      cmdLogger.warn({ eventId, userId: user.telegram_id }, 'Location picker is outdated or its event is gone');
      await ctx.editText(msgs.aiTools.location.locationChoiceOutdated, { reply_markup: undefined });
    }
  });

  /**
   * The event behind a Map button, if the presser may see it: their own or group-visible event, or
   * an event their personal invitation (or, in a group chat, the group's invitation) points to.
   */
  function eventForMap(eventId: number, userId: number, chatId: number | undefined): CalendarEvent | null {
    const visible = eventService.getEvent(eventId, userId);
    if (visible) return visible;
    const invitation =
      invitationRepo?.findActiveOrRespondedByEventAndInvitee(eventId, userId) ??
      (chatId !== undefined && chatId < 0
        ? invitationRepo?.findActiveOrRespondedByEventAndInvitee(eventId, chatId)
        : null);
    return invitation ? eventService.getEvent(eventId, invitation.inviter_id) : null;
  }

  // Map button: `ev_map:<eventId>` — send the event's confirmed place as a native Telegram venue
  dispatch.set(CB.EVENT_MAP, async (ctx, payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    const eventId = Number.parseInt(payload, 10);
    const event = Number.isNaN(eventId) ? null : eventForMap(eventId, user.telegram_id, ctx.chatId);
    const venue = event ? eventVenue(event) : null;
    if (!venue) {
      await ctx.answer({ text: t(lang).callbackErrors.notFound });
      return;
    }
    await ctx.answer();
    await ctx.sendVenue(venue).catch((err: unknown) => {
      cmdLogger.warn({ err, eventId, userId: user.telegram_id }, 'Failed to send the event place as a venue');
    });
  });

  // Group settings: timezone picker
  dispatch.set(CB.GROUP_SETTINGS_TZ, async (ctx, payload, _parts, user) => {
    if (!groupRepo) return;
    const chatId = ctx.chatId ?? null;
    if (!chatId) {
      await ctx.answer();
      return;
    }
    if (payload === 'select') {
      await ctx.answer();
      const prompt =
        user.language === 'ru'
          ? '🌍 Введите название города для группы:\n\nПримеры: Белград, Belgrade, Нью-Йорк, Bangkok'
          : '🌍 Enter city name for the group:\n\nExamples: Belgrade, New York, Bangkok';
      pendingGroupTzInput.set(user.telegram_id, { chatId, ts: Date.now(), lang: user.language as 'en' | 'ru' });
      await ctx.send(prompt);
      return;
    }
    // Stale callback from old region/city buttons — just dismiss it
    await ctx.answer();
  });

  // Feedback: admin closes a thread
  dispatch.set('fb_close', async (ctx, payload, _parts, user) => {
    if (!feedbackDeps) return;
    const lang = (user.language ?? 'en') as Lang;
    if (!feedbackDeps.adminId || user.telegram_id !== feedbackDeps.adminId) {
      await ctx.answer({ text: t(lang).callbackErrors.notAuthorized });
      return;
    }
    const threadId = Number(payload);
    const thread = feedbackDeps.feedbackRepo.getThread(threadId);
    if (!thread) {
      await ctx.answer({ text: t(lang).callbackErrors.threadNotFound });
      return;
    }
    feedbackDeps.feedbackRepo.closeThread(threadId);
    await ctx.answer({ text: t(lang).callbackErrors.threadClosed });
    await ctx.editText(`✅ Thread #${threadId} closed`).catch(() => {});
    const threadUser = userRepo?.findByTelegramId(thread.user_id);
    const threadUserLang = (threadUser?.language ?? lang) as Lang;
    feedbackDeps
      .sendMessage(thread.user_id, t(threadUserLang).callbackErrors.feedbackThreadResolved(thread.subject))
      .catch((e: unknown) => {
        cmdLogger.error({ err: e }, 'Failed to notify user of thread close');
      });
  });

  // Feedback: admin initiates a reply
  dispatch.set('fb_reply', async (ctx, payload, _parts, user) => {
    if (!feedbackDeps) return;
    const lang = (user.language ?? 'en') as Lang;
    if (!feedbackDeps.adminId || user.telegram_id !== feedbackDeps.adminId) {
      await ctx.answer({ text: t(lang).callbackErrors.notAuthorized });
      return;
    }
    const threadId = Number(payload);
    const thread = feedbackDeps.feedbackRepo.getThread(threadId);
    if (!thread) {
      await ctx.answer({ text: t(lang).callbackErrors.threadNotFound });
      return;
    }
    feedbackDeps.adminReplySession.set(user.telegram_id, {
      threadId,
      userId: thread.user_id,
      chatId: thread.chat_id ?? undefined,
      topicThreadId: thread.topic_thread_id ?? undefined,
    });
    await ctx.answer({ text: t(lang).callbackErrors.sendReplyMessage });
  });

  // Voice response opt-in prompt response
  dispatch.set('voice_prompt', async (ctx, payload, _parts, user) => {
    if (!userRepo) {
      await ctx.answer();
      return;
    }
    const enabled = payload === 'yes' ? 1 : 0;
    userRepo.update(user.telegram_id, { voice_response_enabled: enabled });
    await ctx.answer();

    const lang = (user.language ?? 'en') as Lang;
    const msgs = t(lang);

    if (!enabled) {
      await ctx.editText(msgs.voice_response_disabled);
      return;
    }

    // On opt-in: resend the last AI response as voice so user hears it immediately
    const isRu = user.language === 'ru';
    const chatIdNum = ctx.chatId ? Number(ctx.chatId) : null;
    const ruReady = isRu && voiceDeps?.sileroTts && voiceDeps?.stressDictionary;
    const enReady = !isRu && voiceDeps?.kokoroTts;

    if (!voiceDeps || !chatHistoryRepo || !chatIdNum || (!ruReady && !enReady)) {
      await ctx.editText(msgs.voice_response_enabled);
      return;
    }

    await ctx.editText('⌛');

    try {
      const recent = chatHistoryRepo.getRecent(user.telegram_id, 10);
      const lastAssistant = [...recent].reverse().find((m) => m.role === 'assistant');
      let responseText = '';
      if (lastAssistant) {
        try {
          const blocks = JSON.parse(lastAssistant.content) as { type: string; text?: string }[];
          responseText = Array.isArray(blocks)
            ? blocks
                .filter((b) => b.type === 'text')
                .map((b) => b.text ?? '')
                .join('')
            : lastAssistant.content;
        } catch {
          responseText = lastAssistant.content;
        }
      }

      if (responseText.trim()) {
        const plainText = stripMarkdown(responseText);
        const noLineBreaks = fixLineBreaks(plainText);
        let audio: Buffer | undefined;
        if (isRu && voiceDeps.sileroTts) {
          const withOrdinals = fixDateOrdinals(noLineBreaks);
          const withNumbers = numbersToWords(withOrdinals);
          const withStress = markStress(withNumbers, voiceDeps.stressDictionary!);
          audio = await voiceDeps.sileroTts.synthesize(transliterateEnglish(withStress));
        } else if (!isRu && voiceDeps.kokoroTts) {
          audio = await voiceDeps.kokoroTts.synthesize(noLineBreaks);
        }
        if (audio) {
          await voiceDeps.sendVoice(chatIdNum, audio);
        }
      }
    } catch (err) {
      cmdLogger.error({ err: err }, 'Voice opt-in TTS error');
      await ctx.editText(msgs.voice_demo_failed).catch(() => {});
      return;
    }

    await ctx.editText(msgs.voice_response_enabled).catch(() => {});
  });

  // Intent verification: accept
  dispatch.set('intent_accept', async (ctx, payload, _parts, user) => {
    if (!intentDeps) return;
    if (intentDeps.intentRepo.isManagedBasis()) {
      await ctx.answer({
        text:
          user.language === 'ru'
            ? 'Интенты управляются единым сидом: изменение через репозиторий.'
            : 'Intents use the source-managed seed. Update the repository.',
      });
      return;
    }
    const intentId = Number(payload);
    const lang = (user.language ?? 'en') as Lang;
    if (!intentDeps.adminId || user.telegram_id !== intentDeps.adminId) {
      await ctx.answer({ text: t(lang).callbackErrors.notAuthorized });
      return;
    }
    intentDeps.intentRepo.updateStatus(intentId, 'approved');
    intentDeps.intentMatcher?.reload();
    await ctx.answer(t(lang).callbackErrors.intentApproved);
    const currentText = ctx.message?.text ?? '';
    await ctx.editText(`${currentText}\n\n✅ APPROVED`).catch(() => {});
  });

  // Intent verification: reject
  dispatch.set('intent_reject', async (ctx, payload, _parts, user) => {
    if (!intentDeps) return;
    if (intentDeps.intentRepo.isManagedBasis()) {
      await ctx.answer({
        text:
          user.language === 'ru'
            ? 'Интенты управляются единым сидом: изменение через репозиторий.'
            : 'Intents use the source-managed seed. Update the repository.',
      });
      return;
    }
    const intentId = Number(payload);
    const lang = (user.language ?? 'en') as Lang;
    if (!intentDeps.adminId || user.telegram_id !== intentDeps.adminId) {
      await ctx.answer({ text: t(lang).callbackErrors.notAuthorized });
      return;
    }
    intentDeps.intentRepo.updateStatus(intentId, 'rejected');
    await ctx.answer(t(lang).callbackErrors.intentRejected);
    const currentText = ctx.message?.text ?? '';
    await ctx.editText(`${currentText}\n\n❌ REJECTED`).catch(() => {});
  });

  // Intent verification: edit — store admin edit session
  dispatch.set('intent_edit', async (ctx, payload, _parts, user) => {
    if (!intentDeps) return;
    if (intentDeps.intentRepo.isManagedBasis()) {
      await ctx.answer({
        text:
          user.language === 'ru'
            ? 'Интенты управляются единым сидом: изменение через репозиторий.'
            : 'Intents use the source-managed seed. Update the repository.',
      });
      return;
    }
    const intentId = Number(payload);
    const lang = (user.language ?? 'en') as Lang;
    if (!intentDeps.adminId || user.telegram_id !== intentDeps.adminId) {
      await ctx.answer({ text: t(lang).callbackErrors.notAuthorized });
      return;
    }
    if (intentDeps.adminEditSessions) {
      intentDeps.adminEditSessions.set(user.telegram_id, {
        intentId,
        state: 'awaiting_instructions',
        createdAt: Date.now(),
      });
    }
    await ctx.answer(t(lang).callbackErrors.sendEditInstructions);
  });

  // Secretary accept/decline
  dispatch.set('sec', async (ctx, _payload, _parts, user, data) => {
    if (!secretaryDeps) return;
    if (data.startsWith('sec:accept:')) {
      const id = Number(data.slice('sec:accept:'.length));
      await handleSecretaryAccept(id, user.telegram_id, secretaryDeps);
      await ctx.answer();
      return;
    }
    if (data.startsWith('sec:decline:')) {
      const id = Number(data.slice('sec:decline:'.length));
      await handleSecretaryDecline(id, user.telegram_id, secretaryDeps);
      await ctx.answer();
    }
  });

  // Group proposal accept/decline
  dispatch.set('prop', async (ctx, _payload, _parts, user, data) => {
    if (data.startsWith('prop:accept:') && proposalDeps) {
      const id = Number(data.slice('prop:accept:'.length));
      await handleProposalAccept(id, user.telegram_id, proposalDeps);
      await ctx.answer();
      return;
    }
    if (data.startsWith('prop:decline:') && proposalDeps) {
      const id = Number(data.slice('prop:decline:'.length));
      await handleProposalDecline(id, user.telegram_id, proposalDeps);
      await ctx.answer();
    }
  });

  // Snooze reminder — callback data: "snooze:{minutes}:{eventId}"
  dispatch.set('snooze', async (ctx, _payload, parts, user) => {
    if (!snoozeDeps) return;
    const minutes = Number(parts[1]);
    const eventId = Number(parts[2]);
    await handleSnoozeCallback(ctx, user.telegram_id, eventId, minutes, snoozeDeps.reminderRepo, snoozeDeps.eventRepo);
  });

  // Connected-Telegram timezone detection: user confirms update
  dispatch.set(CB.CT_TZ_UPDATE, async (ctx, payload, _parts, user) => {
    const iana = payload;
    const lang = (user.language ?? 'en') as Lang;
    try {
      Intl.DateTimeFormat(undefined, { timeZone: iana });
    } catch {
      await ctx.answer({ text: t(lang).callbackErrors.error });
      return;
    }
    if (!userRepo) {
      cmdLogger.warn({ userId: user.telegram_id }, 'CT_TZ_UPDATE: userRepo not available');
      await ctx.answer({ text: t(lang).callbackErrors.error });
      return;
    }
    const countryCode = guessCountryFromTimezone(iana);
    userRepo.update(user.telegram_id, {
      timezone: iana,
      ...(countryCode ? { country_code: countryCode } : {}),
    });
    await ctx.answer();
    await ctx.editText(t(lang).connectTelegram.tzUpdated(iana), { reply_markup: undefined });
  });

  // Connected-Telegram timezone detection: user skips
  dispatch.set(CB.CT_TZ_SKIP, async (ctx, _payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    await ctx.answer();
    await ctx.editText(t(lang).connectTelegram.tzSkipped, { reply_markup: undefined });
  });

  // Timezone detection consent: user allows
  dispatch.set(CB.CT_TZ_CONSENT_YES, async (ctx, _payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    if (!telegramDeps?.sessionRepo) {
      cmdLogger.warn({ userId: user.telegram_id }, 'CT_TZ_CONSENT_YES: sessionRepo not available');
      await ctx.answer({ text: t(lang).callbackErrors.error });
      return;
    }
    telegramDeps.sessionRepo.setTzConsentAt(user.telegram_id, new Date().toISOString());
    await ctx.answer();
    await ctx.editText(t(lang).connectTelegram.tzConsentYes, { reply_markup: undefined });
  });

  // Timezone detection consent: user refuses
  dispatch.set(CB.CT_TZ_CONSENT_NO, async (ctx, _payload, _parts, user) => {
    const lang = (user.language ?? 'en') as Lang;
    if (!telegramDeps?.sessionRepo) {
      cmdLogger.warn({ userId: user.telegram_id }, 'CT_TZ_CONSENT_NO: sessionRepo not available');
      await ctx.answer({ text: t(lang).callbackErrors.error });
      return;
    }
    telegramDeps.sessionRepo.setTzConsentAt(user.telegram_id, 'never');
    await ctx.answer();
    await ctx.editText(t(lang).connectTelegram.tzConsentNo, { reply_markup: undefined });
  });

  return async (ctx: BotCallbackContext) => {
    const data = ctx.data as string;
    if (!data) return;

    const parts = data.split(':');
    const action = parts[0]!;
    const payload = parts.slice(1).join(':');

    const user = ctx.dbUser;
    if (!user) {
      // dbUser is created on the fly from the update's `from` (see createUserResolver), so it is
      // absent only when the update carries no usable `from` — an anonymous group admin or a
      // channel. A group RSVP tap from such a sender can't be attributed to a person, so prompt
      // them to DM the bot instead of dropping the tap in silence.
      if (action === CB.GROUP_RSVP) {
        // No dbUser means no resolved language; fall back to the tapper's Telegram client language
        // (`from.languageCode`) when present, else English.
        const hintLang = toLang(ctx.from?.languageCode);
        await ctx
          .answer({ text: t(hintLang).group_rsvp_start_hint, show_alert: true })
          .catch((e) => cmdLogger.debug({ err: e }, 'answer() group RSVP start hint'));
      }
      return;
    }

    try {
      const handler = dispatch.get(action);
      if (handler) {
        await handler(ctx, payload, parts, user, data);
      } else {
        cmdLogger.warn({ action, payload }, 'Unknown callback action');
        await ctx.answer();
        if (!scenePauseDeps) return;

        const rawScene = await scenePauseDeps.sceneStorage.get(`@gramio/scenes:${user.telegram_id}`);
        if (!rawScene) return;

        try {
          const parsed = jsonCodec(
            z.object({
              name: z.string(),
              step: z.number(),
              state: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
            }),
          ).parse(rawScene as string);
          const sceneName = parsed.name;
          const step = parsed.step;
          const state = parsed.state ?? {};
          // Build pause state matching scene name to its typed state
          if (sceneName === 'add_event') {
            await scenePauseDeps.scenePauseService.save(user.telegram_id, {
              sceneName: 'add_event',
              step,
              sceneState: state as AddEventState,
            });
          } else if (sceneName === 'timezone') {
            await scenePauseDeps.scenePauseService.save(user.telegram_id, {
              sceneName: 'timezone',
              step,
              sceneState: state as TimezoneState,
            });
          } else if (sceneName === 'onboarding') {
            await scenePauseDeps.scenePauseService.save(user.telegram_id, {
              sceneName: 'onboarding',
              step,
              sceneState: state as OnboardingState,
            });
          } else if (sceneName === 'edit_value' || sceneName === 'import') {
            await scenePauseDeps.scenePauseService.save(user.telegram_id, { sceneName, step, sceneState: {} });
          }
        } catch {
          // proceed with defaults — scene state unparseable
        }

        const lang = user.language as 'en' | 'ru';
        await ctx.send(t(lang).callbackErrors.sceneHelpPrompt);
        return;
      }
    } catch (error) {
      const errStr = String(error);
      // Duplicate click — message already updated, silently acknowledge
      if (errStr.includes('message is not modified')) {
        await ctx.answer().catch((e) => cmdLogger.debug({ err: e }, 'answer() after duplicate click'));
        return;
      }
      cmdLogger.error({ err: error, action }, 'Callback handler error');
      const lang = (user?.language ?? 'en') as Lang;
      await ctx
        .answer({ text: t(lang).callbackErrors.error })
        .catch((e) => cmdLogger.debug({ err: e }, 'answer() in error handler'));
    }
  };
}

export interface SnoozeDeps {
  reminderRepo: Pick<EventReminderRepository, 'insert' | 'getLastSentForEvent'>;
  eventRepo: Pick<EventRepository, 'findById'>;
}

export interface ForceInviteDeps {
  invitationService: InvitationService;
  invRepo: Pick<import('../../database/repositories/invitation.repository.ts').InvitationRepository, 'setMessageInfo'>;
  deepLinkService: import('../../services/sharing/deep-link-service.ts').DeepLinkService;
  sendMessage: (
    chatId: number,
    text: string,
    options: { parse_mode: ParseMode; reply_markup?: InlineKeyboard },
  ) => Promise<{ message_id: number }>;
}

export interface SecretaryDeps {
  secretaryRepo: Pick<SecretaryRepository, 'findById' | 'updateStatus'>;
  userRepo: Pick<UserRepository, 'findByTelegramId'>;
  sendMessage: (chatId: number, text: string) => Promise<void>;
  editMessage: (chatId: number, messageId: number, text: string) => Promise<void>;
}

function formatUserRef(user: { first_name?: string | null; username?: string | null; telegram_id: number }): string {
  if (user.username) return `@${user.username}`;
  if (user.first_name) return user.first_name;
  return `User ${user.telegram_id}`;
}

export async function handleSecretaryAccept(id: number, callerId: number, deps: SecretaryDeps): Promise<void> {
  const record = deps.secretaryRepo.findById(id);
  if (!record || record.secretary_id !== callerId || record.status !== 'pending') return;

  deps.secretaryRepo.updateStatus(id, 'active');

  const secretary = deps.userRepo.findByTelegramId(record.secretary_id);
  const secretaryRef = secretary ? formatUserRef(secretary) : `User ${record.secretary_id}`;
  await deps.sendMessage(
    record.owner_id,
    `Пользователь ${secretaryRef} принял приглашение и теперь является секретарём твоего календаря.`,
  );

  if (record.dm_message_id !== null) {
    const owner = deps.userRepo.findByTelegramId(record.owner_id);
    const ownerRef = owner ? formatUserRef(owner) : `User ${record.owner_id}`;
    await deps.editMessage(
      record.secretary_id,
      record.dm_message_id,
      `✅ Принято. Ты теперь секретарь ${ownerRef}. Напиши мне, чтобы управлять её/его календарём.`,
    );
  }
}

export async function handleSecretaryDecline(id: number, callerId: number, deps: SecretaryDeps): Promise<void> {
  const record = deps.secretaryRepo.findById(id);
  if (!record || record.secretary_id !== callerId || record.status !== 'pending') return;

  deps.secretaryRepo.updateStatus(id, 'declined');

  const secretary = deps.userRepo.findByTelegramId(record.secretary_id);
  const secretaryRef = secretary ? formatUserRef(secretary) : `User ${record.secretary_id}`;
  await deps.sendMessage(record.owner_id, `${secretaryRef} отклонил приглашение секретаря.`);

  if (record.dm_message_id !== null) {
    await deps.editMessage(record.secretary_id, record.dm_message_id, 'Приглашение отклонено.');
  }
}

export interface ProposalDeps {
  proposalRepo: Pick<CalendarProposalRepository, 'findById' | 'updateStatus'>;
  eventService: {
    createEvent: (userId: number, data: Omit<CreateEventData, 'user_id'>) => { id: number; title?: string } | null;
    updateEvent: (id: number, userId: number, data: UpdateEventData) => { id: number } | null;
    deleteEvent: (id: number, userId: number) => boolean;
  };
  userRepo: Pick<UserRepository, 'findByTelegramId'>;
  sendMessage: (chatId: number, text: string) => Promise<void>;
  editMessage: (chatId: number, messageId: number, text: string) => Promise<void>;
}

export async function handleProposalAccept(id: number, callerId: number, deps: ProposalDeps): Promise<void> {
  const proposal = deps.proposalRepo.findById(id);
  if (!proposal || proposal.target_id !== callerId) return;

  if (proposal.status !== 'pending') {
    if (proposal.dm_message_id !== null) {
      await deps.editMessage(proposal.target_id, proposal.dm_message_id, 'Предложение истекло или уже обработано.');
    }
    return;
  }

  const ProposalPayloadSchema = z.object({
    action: z.string(),
    event: z
      .object({
        title: z.string(),
        description: z.string().optional(),
        category: z.string().optional(),
        start_at: z.string(),
        end_at: z.string().optional(),
        all_day: z.boolean().optional(),
        timezone: z.string(),
        location: z.string().optional(),
        recurrence_rule: z.string().optional(),
        recurrence_end_at: z.string().optional(),
        reminder_minutes: z.array(z.number()).optional(),
        owner_type: z.enum(['user', 'group']).optional(),
        group_id: z.number().optional(),
        created_by: z.number().optional(),
        event_type: z.literal('birthday').optional(),
      })
      .optional(),
    event_id: z.number().optional(),
    changes: z
      .object({
        title: z.string().optional(),
        description: z.string().nullable().optional(),
        category: z.string().nullable().optional(),
        start_at: z.string().optional(),
        end_at: z.string().nullable().optional(),
        all_day: z.boolean().optional(),
        timezone: z.string().optional(),
        location: z.string().nullable().optional(),
        recurrence_rule: z.string().nullable().optional(),
        recurrence_end_at: z.string().nullable().optional(),
        reminder_overrides: z.string().nullable().optional(),
        google_calendar_id: z.string().nullable().optional(),
        google_event_id: z.string().nullable().optional(),
        google_etag: z.string().nullable().optional(),
        sync_status: z
          .enum(['local_only', 'synced', 'pending_push', 'pending_pull', 'conflict', 'push_failed'])
          .optional(),
        sync_version: z.number().optional(),
        last_synced_at: z.string().nullable().optional(),
      })
      .optional(),
  });
  const payloadData = jsonCodec(ProposalPayloadSchema).parse(proposal.payload);

  let result: { id: number; title?: string } | boolean | null | undefined;
  if (proposal.action === 'create' && payloadData.event) {
    result = deps.eventService.createEvent(proposal.target_id, payloadData.event);
  } else if (proposal.action === 'update' && payloadData.event_id !== undefined && payloadData.changes) {
    result = deps.eventService.updateEvent(payloadData.event_id, proposal.target_id, payloadData.changes);
  } else if (proposal.action === 'delete' && payloadData.event_id !== undefined) {
    result = deps.eventService.deleteEvent(payloadData.event_id, proposal.target_id);
  }

  if (result === null || result === undefined || result === false) {
    deps.proposalRepo.updateStatus(id, 'expired');
    await deps.sendMessage(proposal.target_id, 'Событие больше не существует — предложение аннулировано.');
    await deps.sendMessage(proposal.proposer_id, 'Событие больше не существует — предложение аннулировано.');
    return;
  }

  const proposer = deps.userRepo.findByTelegramId(proposal.proposer_id);
  const proposerRef = proposer ? formatUserRef(proposer) : `User ${proposal.proposer_id}`;
  const target = deps.userRepo.findByTelegramId(proposal.target_id);
  const targetRef = target ? formatUserRef(target) : `User ${proposal.target_id}`;

  if (proposal.dm_message_id !== null) {
    await deps.editMessage(
      proposal.target_id,
      proposal.dm_message_id,
      '✅ Принято. Изменение применено к твоему календарю.',
    );
  }

  if (proposal.group_message_id !== null) {
    await deps.editMessage(
      proposal.group_chat_id,
      proposal.group_message_id,
      `✅ ${targetRef} принял(а) предложение от ${proposerRef}: ${proposal.summary}`,
    );
  }

  deps.proposalRepo.updateStatus(id, 'accepted');
  await deps.sendMessage(proposal.proposer_id, `✅ ${targetRef} принял(а) твоё предложение: ${proposal.summary}`);
}

export async function handleProposalDecline(id: number, callerId: number, deps: ProposalDeps): Promise<void> {
  const proposal = deps.proposalRepo.findById(id);
  if (!proposal || proposal.target_id !== callerId) return;

  deps.proposalRepo.updateStatus(id, 'declined');

  const proposer = deps.userRepo.findByTelegramId(proposal.proposer_id);
  const proposerRef = proposer ? formatUserRef(proposer) : `User ${proposal.proposer_id}`;
  const target = deps.userRepo.findByTelegramId(proposal.target_id);
  const targetRef = target ? formatUserRef(target) : `User ${proposal.target_id}`;

  if (proposal.dm_message_id !== null) {
    await deps.editMessage(proposal.target_id, proposal.dm_message_id, 'Предложение отклонено.');
  }

  if (proposal.group_message_id !== null) {
    await deps.editMessage(
      proposal.group_chat_id,
      proposal.group_message_id,
      `❌ ${targetRef} отклонил(а) предложение от ${proposerRef}: ${proposal.summary}`,
    );
  }

  await deps.sendMessage(proposal.proposer_id, `❌ ${targetRef} отклонил(а) твоё предложение: ${proposal.summary}`);
}

async function notifyInviterProposal(
  invitation: Invitation,
  respondent: User,
  formattedTime: string,
  eventTitle: string,
  deps: {
    userRepo: UserRepository;
    sendMessage: (
      chatId: number,
      text: string,
      options: { parse_mode: ParseMode; reply_markup?: InlineKeyboard },
    ) => Promise<void>;
  },
): Promise<void> {
  const inviter = deps.userRepo.findByTelegramId(invitation.inviter_id);
  if (!inviter) return;
  const inviterLang = (inviter.language ?? 'en') as Lang;
  const name = respondent.first_name ?? respondent.username ?? `#${respondent.telegram_id}`;
  const text = t(inviterLang).invite_propose_notify(name, eventTitle, formattedTime);
  const keyboard = new InlineKeyboard()
    .text(t(inviterLang).invite_reschedule_btn, `${CB.INVITATION_ACTION}:reschedule:${invitation.id}`)
    .text(t(inviterLang).invite_keep_btn, `${CB.INVITATION_ACTION}:dismiss:${invitation.id}`);
  await deps.sendMessage(invitation.inviter_id, text, { parse_mode: 'HTML', reply_markup: keyboard });
}

/** Replaces the inviter's proposal notice, whose Reschedule/Keep buttons can no longer act on anything. */
async function answerProposalClosed(ctx: BotCallbackContext, lang: Lang): Promise<void> {
  const text = t(lang).invite_proposal_closed;
  await ctx.answer({ text });
  await ctx.editText(text, { parse_mode: 'HTML' }).catch((err: unknown) => {
    cmdLogger.warn({ err }, 'Failed to close the inviter proposal notice');
  });
}

async function notifyInviter(
  invitation: Invitation,
  action: 'accept' | 'decline' | 'maybe',
  respondent: User,
  deps: {
    userRepo: UserRepository;
    sendMessage: (chatId: number, text: string, options: { parse_mode: ParseMode }) => Promise<void>;
    sendPhoto?: (chatId: number, photo: File) => Promise<void>;
    sendDocument?: (chatId: number, document: File, caption: string) => Promise<void>;
  },
  eventRepo?: EventRepository,
  renderService?: ImageRenderer,
): Promise<void> {
  const inviter = deps.userRepo.findByTelegramId(invitation.inviter_id);
  if (!inviter) return;

  const inviterLang = (inviter.language ?? 'en') as Lang;
  const msgs = t(inviterLang);
  const respondentName = respondent.first_name ?? respondent.username ?? `#${respondent.telegram_id}`;

  const event = eventRepo?.findById(invitation.event_id, invitation.inviter_id);
  const eventTitle = event?.title ?? `Event #${invitation.event_id}`;

  const text =
    action === 'accept'
      ? msgs.invitation_response_accepted(respondentName, eventTitle)
      : action === 'decline'
        ? msgs.invitation_response_declined(respondentName, eventTitle)
        : msgs.invitation_response_maybe(respondentName, eventTitle);

  await deps.sendMessage(invitation.inviter_id, text, { parse_mode: 'HTML' });
  if (action === 'accept' && renderService && deps.sendPhoto && event?.start_at && event.end_at) {
    const sendPhoto = deps.sendPhoto;
    const twoHoursMs = 2 * 60 * 60 * 1000;
    const windowStart = new Date(new Date(event.start_at).getTime() - twoHoursMs).toISOString();
    const windowEnd = new Date(new Date(event.end_at).getTime() + twoHoursMs).toISOString();
    const organizerRawEvents = eventRepo
      ? eventRepo.findVisibleOverlapping(invitation.inviter_id, windowStart, windowEnd)
      : [];
    const inviteeConflicts = eventRepo
      ? new ConflictService(eventRepo, deps.userRepo).checkConflicts(
          invitation.inviter_id,
          [respondent.telegram_id],
          event.start_at,
          event.end_at,
          inviter.timezone ?? 'UTC',
        )
      : [];
    const organizerLabel = inviter.first_name ?? inviter.username ?? `#${invitation.inviter_id}`;
    const locale = (inviterLang === 'ru' ? 'ru' : 'en') as 'ru' | 'en';
    renderConflictImage(
      renderService,
      invitation.inviter_id,
      organizerLabel,
      organizerRawEvents.map((e) => ({
        startAt: e.start_at,
        endAt: e.end_at ?? new Date(new Date(e.start_at).getTime() + 30 * 60 * 1000).toISOString(),
        title: e.title ?? '',
      })),
      inviteeConflicts,
      event.start_at,
      event.end_at,
      locale,
    )
      .then((buffer) => {
        const photo = new File([buffer], 'conflict.png', { type: 'image/png' });
        return sendAgendaImage(photo, {
          sendPhoto: (file) => sendPhoto(invitation.inviter_id, file),
          sendDocument: deps.sendDocument
            ? (file, options) => deps.sendDocument!(invitation.inviter_id, file, options.caption)
            : undefined,
        });
      })
      .catch((err) => {
        cmdLogger.error({ err }, 'Failed to render/send conflict image');
      });
  }
}
