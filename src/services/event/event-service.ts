// src/services/event/event-service.ts

import type { AgendaRepository } from '../../database/repositories/agenda.repository.ts';
import type { CreateOutcome, EventRepository } from '../../database/repositories/event.repository.ts';
import type { GroupMemberRepository } from '../../database/repositories/group-member.repository.ts';
import type { ParticipantRepository } from '../../database/repositories/participant.repository.ts';
import type { CalendarEvent, CreateEventData, EventOccurrence, UpdateEventData } from '../../database/types.ts';
import { getDayRangeUtc, getNDayRangeUtc, getWeekRangeUtc } from '../../utils/date.ts';
import { eventTimestampSchema } from '../../utils/event-timestamps.ts';
import { logger } from '../../utils/logger.ts';
import { computeEventDiff, snapshotFromCalendarEvent } from '../google/change-detection.ts';
import type { ReminderMaterializer } from '../notification/materializer.ts';
import type { DomainEventBus } from '../scheduled/domain-event-bus.ts';
import type { ChangeNotifierOptions, EventChangeNotifier } from './event-change-notifier.ts';
import {
  computeFreeSpans,
  isWithinMembership,
  movedExceptionOccurrences,
  recurrenceExpansionRange,
} from './free-slots.ts';
import { expandRecurrence } from './recurrence.ts';

/**
 * How recently an identical event (same calendar, title, start, end) must have been created for a
 * repeated create to be taken as the same request. Covers a retry after a lost reply and a slow second
 * run (a model round trip takes a minute on a loaded host). An older same-title event on the same day is
 * not a repeat but is still not saved silently (EventRepository.createUnlessDuplicate, `same_day`).
 */
export const RECENT_DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

export interface FreeSlot {
  start: string;
  end: string;
  durationMinutes: number;
}

function asOneOffOccurrence(event: CalendarEvent): EventOccurrence {
  return { event, occurrence_start: event.start_at, occurrence_end: event.end_at, is_exception: false };
}

export interface EventServiceDeps {
  agendaRepository?: AgendaRepository;
  eventRepo: EventRepository;
  materializer?: ReminderMaterializer;
  participantRepo?: ParticipantRepository;
  groupMemberRepo?: GroupMemberRepository;
  changeNotifier?: EventChangeNotifier;
  domainEvents?: DomainEventBus;
}

export class EventService {
  readonly agendaRepository?: AgendaRepository;
  private eventRepo: EventRepository;
  private materializer?: ReminderMaterializer;
  private participantRepo?: ParticipantRepository;
  private groupMemberRepo?: GroupMemberRepository;
  private changeNotifier?: EventChangeNotifier;
  private domainEvents?: DomainEventBus;

  constructor(deps: EventServiceDeps) {
    this.agendaRepository = deps.agendaRepository;
    this.eventRepo = deps.eventRepo;
    this.materializer = deps.materializer;
    this.participantRepo = deps.participantRepo;
    this.groupMemberRepo = deps.groupMemberRepo;
    this.changeNotifier = deps.changeNotifier;
    this.domainEvents = deps.domainEvents;
  }

  createEvent(data: CreateEventData): CalendarEvent {
    const event = this.eventRepo.createWithEffects(data, (created) => this.materializeReminders(data, created));
    this.announceCreated(event);
    return event;
  }

  /**
   * createEvent for a request that may be a repeat (see EventRepository.createUnlessDuplicate): a repeat
   * (`duplicate`) or a same-title event on the same day (`same_day`) returns the existing event and
   * writes nothing: no second reminder set, no second "new event" signal. The reminders are written in the
   * insert's own transaction, so a failure leaves no event behind and a retry starts clean.
   */
  createEventIfNew(data: CreateEventData): { event: CalendarEvent; outcome: CreateOutcome } {
    const result = this.eventRepo.createUnlessDuplicate(data, RECENT_DUPLICATE_WINDOW_MS, (event) =>
      this.materializeReminders(data, event),
    );
    if (result.outcome === 'created') this.announceCreated(result.event);
    return result;
  }

  private materializeReminders(data: CreateEventData, event: CalendarEvent): void {
    if (!this.materializer) return;
    // Explicit reminder intervals are persisted on creation and reused after edits/restarts.
    const overrides = data.reminder_minutes
      ? JSON.stringify(data.reminder_minutes)
      : (event.reminder_overrides ?? null);
    this.materializer.materialize(
      {
        id: event.id,
        start_at: event.start_at,
        reminder_overrides: overrides,
        all_day: event.all_day,
        user_timezone: event.timezone,
      },
      event.user_id,
    );
    // For recurring events, also materialize reminders for upcoming occurrences
    if (event.recurrence_rule) {
      this.materializeRecurringOccurrences(event, overrides);
    }
  }

  private announceCreated(event: CalendarEvent): void {
    if (!this.domainEvents) return;
    if (event.owner_type === 'group' && event.group_id) {
      this.domainEvents.emit('myGroup.newEvent', {
        userId: event.created_by ?? event.user_id,
        groupChatId: event.group_id,
        newEvent: event,
        createdBy: event.created_by ?? event.user_id,
      });
    } else {
      this.domainEvents.emit('myCalendar.newEvent', { userId: event.user_id, newEvent: event });
    }
  }

  updateEvent(
    id: number,
    userId: number,
    data: UpdateEventData,
    notifierOptions?: ChangeNotifierOptions,
  ): CalendarEvent | null {
    const existing = this.domainEvents || this.changeNotifier ? this.eventRepo.findById(id, userId) : null;
    const updated = this.eventRepo.update(id, userId, data);
    if (this.materializer && updated) {
      this.materializer.materialize(
        {
          id: updated.id,
          start_at: updated.start_at,
          reminder_overrides: updated.reminder_overrides ?? null,
          all_day: updated.all_day,
          user_timezone: updated.timezone,
        },
        updated.user_id,
      );
      if (updated.recurrence_rule) {
        this.materializeRecurringOccurrences(updated, updated.reminder_overrides ?? null);
      }
    }
    if (this.domainEvents && updated && existing) {
      this.domainEvents.emit('myCalendar.updatedEvent', {
        userId: updated.user_id,
        updatedEvent: updated,
        oldEvent: existing,
      });
    }
    if (this.changeNotifier && updated && existing) {
      const changes = computeEventDiff(snapshotFromCalendarEvent(existing), snapshotFromCalendarEvent(updated));
      if (changes.length > 0) {
        this.changeNotifier
          .onEventChanged({
            event: updated,
            changes,
            source: 'bot',
            ...notifierOptions,
          })
          .catch((err) => {
            logger.error({ err, eventId: id }, 'EventChangeNotifier.onEventChanged failed');
          });
      }
    }
    return updated;
  }

  deleteEvent(id: number, userId: number): boolean {
    const event = this.eventRepo.findById(id, userId);
    if (this.changeNotifier && event) {
      this.changeNotifier.onEventDeleted({ event, source: 'bot' }).catch((err) => {
        logger.error({ err, eventId: id }, 'EventChangeNotifier.onEventDeleted failed');
      });
    }
    if (this.materializer) {
      this.materializer.deleteForEvent(id);
    }
    const deleted = this.eventRepo.remove(id, userId);
    if (this.domainEvents && deleted && event) {
      this.domainEvents.emit('myCalendar.deletedEvent', {
        userId: event.user_id,
        eventId: event.id,
        title: event.title,
      });
    }
    return deleted;
  }

  getEvent(id: number, userId: number): CalendarEvent | null {
    return this.eventRepo.findById(id, userId);
  }

  /**
   * Fetch an event by id, bypassing ONLY the soft-delete filter. Ownership
   * and group-visibility checks still apply — the caller must have had
   * access to the event before it was soft-deleted. Used by downstream
   * systems that need the title of a removed event (e.g. proposal accept/
   * reject notifications to the proposer).
   */
  getEventIncludingSoftDeleted(id: number, userId: number): CalendarEvent | null {
    return this.eventRepo.findByIdIncludingSoftDeleted(id, userId);
  }

  getLatestCreated(userId: number): CalendarEvent | null {
    return this.eventRepo.findLatestCreatedByUser(userId);
  }

  getEventOwnerId(eventId: number): number | null {
    return this.eventRepo.getOwnerId(eventId);
  }

  getEventsForDay(userId: number, date: Date, timezone: string): EventOccurrence[] {
    const { start, end } = getDayRangeUtc(date, timezone);
    return this.getEventsInRange(userId, start, end);
  }

  getEventsForWeek(userId: number, date: Date, timezone: string): EventOccurrence[] {
    const { start, end } = getWeekRangeUtc(date, timezone);
    return this.getEventsInRange(userId, start, end);
  }

  getEventsForNDays(userId: number, date: Date, days: number, timezone: string): EventOccurrence[] {
    const { start, end } = getNDayRangeUtc(date, days, timezone);
    return this.getEventsInRange(userId, start, end);
  }

  getEventsInRange(userId: number, startUtc: string, endUtc: string): EventOccurrence[] {
    const oneOff = this.eventRepo.getVisibleInRange(userId, startUtc, endUtc).map(
      (event) =>
        ({
          event,
          occurrence_start: event.start_at,
          occurrence_end: event.end_at,
          is_exception: false,
        }) satisfies EventOccurrence,
    );

    const templates = this.eventRepo.getVisibleRecurringTemplates(userId);
    const recurring: EventOccurrence[] = [];
    for (const template of templates) {
      const exceptions = this.eventRepo.getExceptions(template.id);
      let expanded = expandRecurrence(template, exceptions, startUtc, endUtc);

      // Clip group event occurrences to membership window
      if (template.owner_type === 'group' && template.group_id && this.groupMemberRepo) {
        const membership = this.groupMemberRepo.getMembership(template.group_id, userId);
        if (membership) {
          expanded = expanded.filter(
            (occ) =>
              occ.occurrence_start >= membership.joined_at &&
              (!membership.left_at || occ.occurrence_start < membership.left_at),
          );
        }
      }

      recurring.push(...expanded);
    }

    return [...oneOff, ...recurring].sort((a, b) => a.occurrence_start.localeCompare(b.occurrence_start));
  }

  private computeFreeSlots(
    occurrences: EventOccurrence[],
    dayStart: string,
    dayEnd: string,
    timezone: string,
  ): FreeSlot[] {
    const window = { startMs: Date.parse(dayStart), endMs: Date.parse(dayEnd) };
    return computeFreeSpans(occurrences, window, timezone)
      .map((span) => ({
        start: new Date(span.startMs).toISOString(),
        end: new Date(span.endMs).toISOString(),
        durationMinutes: Math.round((span.endMs - span.startMs) / 60000),
      }))
      .filter((slot) => slot.durationMinutes > 0);
  }

  /**
   * Occurrences that may occupy time inside [startUtc, endUtc], including ones that
   * started earlier and run into it. Candidates can extend beyond the range; free-slot
   * computation clips them to their exact occupied time.
   */
  private getOverlapCandidates(userId: number, startUtc: string, endUtc: string): EventOccurrence[] {
    const oneOff = this.eventRepo.getVisibleOverlapping(userId, startUtc, endUtc).map(asOneOffOccurrence);
    const recurring: EventOccurrence[] = [];
    for (const template of this.eventRepo.getVisibleRecurringTemplates(userId)) {
      let expanded = this.expandTemplateForOverlap(template, startUtc, endUtc);
      const membership =
        template.owner_type === 'group' && template.group_id && this.groupMemberRepo
          ? this.groupMemberRepo.getMembership(template.group_id, userId)
          : null;
      if (membership) {
        expanded = expanded.filter((occ) => isWithinMembership(occ.occurrence_start, membership));
      }
      recurring.push(...expanded);
    }
    return [...oneOff, ...recurring];
  }

  private getOverlapCandidatesForGroup(groupId: number, startUtc: string, endUtc: string): EventOccurrence[] {
    const oneOff = this.eventRepo.getOverlappingForGroup(groupId, startUtc, endUtc).map(asOneOffOccurrence);
    const recurring = this.eventRepo
      .getRecurringTemplatesForGroup(groupId)
      .flatMap((template) => this.expandTemplateForOverlap(template, startUtc, endUtc));
    return [...oneOff, ...recurring];
  }

  private expandTemplateForOverlap(template: CalendarEvent, startUtc: string, endUtc: string): EventOccurrence[] {
    const exceptions = this.eventRepo.getExceptions(template.id);
    const { fromUtc, toUtc } = recurrenceExpansionRange(template, startUtc, endUtc);
    const expanded = expandRecurrence(template, exceptions, fromUtc, toUtc);
    return [...expanded, ...movedExceptionOccurrences(template, exceptions, expanded)];
  }

  getFreeSlots(userId: number, date: Date, timezone: string): FreeSlot[] {
    const { start: dayStart, end: dayEnd } = getDayRangeUtc(date, timezone);
    const candidates = this.getOverlapCandidates(userId, dayStart, dayEnd);
    return this.computeFreeSlots(candidates, dayStart, dayEnd, timezone);
  }

  getFreeSlotsForGroup(groupId: number, date: Date, timezone: string): FreeSlot[] {
    const { start: dayStart, end: dayEnd } = getDayRangeUtc(date, timezone);
    const candidates = this.getOverlapCandidatesForGroup(groupId, dayStart, dayEnd);
    return this.computeFreeSlots(candidates, dayStart, dayEnd, timezone);
  }

  searchEvents(userId: number, query: string): CalendarEvent[] {
    return this.eventRepo.search(userId, query);
  }

  getUpcoming(userId: number, limit = 10): CalendarEvent[] {
    return this.eventRepo.getVisibleUpcoming(userId, limit);
  }

  /** The original recurrence instant identifies an occurrence even after it moves. */
  getOccurrence(
    templateId: number,
    originalStartAt: string,
    userId: number,
    includeCancelled = false,
  ): EventOccurrence | null {
    const template = this.eventRepo.findById(templateId, userId);
    const instant = Date.parse(originalStartAt);
    if (
      !template?.recurrence_rule ||
      !Number.isFinite(instant) ||
      !eventTimestampSchema.safeParse(originalStartAt).success
    )
      return null;
    if (!template.all_day && !originalStartAt.includes('T')) return null;
    const original = new Date(instant).toISOString();
    const generated = expandRecurrence(template, [], original, original)[0];
    if (!generated) return null;
    const exception = this.eventRepo
      .getExceptions(templateId)
      .find((event) => event.original_start_at !== null && Date.parse(event.original_start_at) === instant);
    if (exception?.is_cancelled && !includeCancelled) return null;
    return exception
      ? { event: exception, occurrence_start: exception.start_at, occurrence_end: exception.end_at, is_exception: true }
      : generated;
  }

  editOccurrence(templateId: number, occurrenceDate: string, userId: number): CalendarEvent | null {
    const occurrence = this.getOccurrence(templateId, occurrenceDate, userId);
    if (!occurrence) return null;
    if (occurrence.is_exception) return occurrence.event;
    const template = occurrence.event;
    return this.eventRepo.createException(templateId, {
      user_id: userId,
      title: template.title,
      description: template.description ?? undefined,
      category: template.category ?? undefined,
      start_at: occurrence.occurrence_start,
      end_at: occurrence.occurrence_end ?? undefined,
      all_day: template.all_day === 1,
      timezone: template.timezone,
      location: template.location ?? undefined,
      original_start_at: new Date(occurrenceDate).toISOString(),
    });
  }

  updateOccurrence(
    templateId: number,
    originalStartAt: string,
    userId: number,
    updates: UpdateEventData,
  ): CalendarEvent | null {
    const occurrence = this.getOccurrence(templateId, originalStartAt, userId);
    if (!occurrence || updates.recurrence_rule !== undefined) return null;
    const source = occurrence.event;
    const adjusted = { ...updates };
    if (updates.start_at !== undefined && updates.end_at === undefined && occurrence.occurrence_end) {
      const duration = Date.parse(occurrence.occurrence_end) - Date.parse(occurrence.occurrence_start);
      adjusted.end_at = new Date(Date.parse(updates.start_at) + duration).toISOString();
    }
    const exception = this.eventRepo.updateException(
      templateId,
      {
        user_id: userId,
        title: source.title,
        description: source.description ?? undefined,
        category: source.category ?? undefined,
        start_at: occurrence.occurrence_start,
        end_at: occurrence.occurrence_end ?? undefined,
        all_day: source.all_day === 1,
        timezone: source.timezone,
        location: source.location ?? undefined,
        original_start_at: new Date(originalStartAt).toISOString(),
      },
      adjusted,
      (updated) =>
        this.materializeReminders(
          { user_id: userId, title: updated.title, start_at: updated.start_at, timezone: updated.timezone },
          updated,
        ),
    );
    if (exception) {
      this.domainEvents?.emit('myCalendar.updatedEvent', { userId, updatedEvent: exception, oldEvent: source });
    }
    return exception;
  }

  splitRecurrence(templateId: number, occurrenceDate: string, userId: number): CalendarEvent | null {
    const template = this.eventRepo.findById(templateId, userId);
    if (!template || !template.recurrence_rule) return null;

    // Set UNTIL on original template to day before occurrenceDate
    const dayBefore = new Date(new Date(occurrenceDate).getTime() - 86400000).toISOString();
    this.eventRepo.setRecurrenceUntil(templateId, dayBefore);

    // Extract base FREQ/INTERVAL from original rule (without UNTIL/COUNT)
    const baseRule = template.recurrence_rule
      .split(';')
      .filter((p) => !p.startsWith('UNTIL=') && !p.startsWith('COUNT='))
      .join(';');

    // Create new template starting at occurrenceDate
    const durationMs = template.end_at
      ? new Date(template.end_at).getTime() - new Date(template.start_at).getTime()
      : 0;

    const newTemplate = this.eventRepo.create({
      user_id: userId,
      title: template.title,
      description: template.description ?? undefined,
      category: template.category ?? undefined,
      start_at: occurrenceDate,
      end_at: durationMs ? new Date(new Date(occurrenceDate).getTime() + durationMs).toISOString() : undefined,
      timezone: template.timezone,
      location: template.location ?? undefined,
      recurrence_rule: baseRule,
    });

    // Re-parent exceptions
    this.eventRepo.reparentExceptions(templateId, newTemplate.id, occurrenceDate);

    return newTemplate;
  }

  deleteFuture(templateId: number, occurrenceDate: string, userId: number): void {
    const template = this.eventRepo.findById(templateId, userId);
    if (!template || !template.recurrence_rule) return;

    // Set UNTIL on template to day before occurrenceDate
    const dayBefore = new Date(new Date(occurrenceDate).getTime() - 86400000).toISOString();
    this.eventRepo.setRecurrenceUntil(templateId, dayBefore);

    // Delete all exceptions >= occurrenceDate
    this.eventRepo.deleteExceptionsFrom(templateId, occurrenceDate);
  }

  getEventsInRangeForGroup(groupId: number, startUtc: string, endUtc: string): EventOccurrence[] {
    const oneOff = this.eventRepo.getInRangeForGroup(groupId, startUtc, endUtc).map(
      (event) =>
        ({
          event,
          occurrence_start: event.start_at,
          occurrence_end: event.end_at,
          is_exception: false,
        }) satisfies EventOccurrence,
    );

    const templates = this.eventRepo.getRecurringTemplatesForGroup(groupId);
    const recurring: EventOccurrence[] = [];
    for (const template of templates) {
      const exceptions = this.eventRepo.getExceptions(template.id);
      const expanded = expandRecurrence(template, exceptions, startUtc, endUtc);
      recurring.push(...expanded);
    }

    return [...oneOff, ...recurring].sort((a, b) => a.occurrence_start.localeCompare(b.occurrence_start));
  }

  getEventForGroup(eventId: number, groupId: number): CalendarEvent | null {
    return this.eventRepo.findByIdInGroup(eventId, groupId);
  }

  updateEventForGroup(eventId: number, groupId: number, data: UpdateEventData): CalendarEvent | null {
    const updated = this.eventRepo.updateInGroup(eventId, groupId, data);
    if (this.materializer && updated) {
      this.materializer.materialize(
        {
          id: updated.id,
          start_at: updated.start_at,
          reminder_overrides: updated.reminder_overrides ?? null,
          all_day: updated.all_day,
          user_timezone: updated.timezone,
        },
        updated.user_id,
      );
      if (updated.recurrence_rule) {
        this.materializeRecurringOccurrences(updated, updated.reminder_overrides ?? null);
      }
    }
    return updated;
  }

  deleteEventForGroup(eventId: number, groupId: number): boolean {
    const event = this.eventRepo.findByIdInGroup(eventId, groupId);
    if (event) {
      if (this.materializer) {
        this.materializer.deleteForEvent(eventId);
      }
    }
    return this.eventRepo.removeFromGroup(eventId, groupId);
  }

  searchEventsForGroup(groupId: number, query: string): CalendarEvent[] {
    return this.eventRepo.searchForGroup(groupId, query);
  }

  getUpcomingForGroup(groupId: number, limit = 10): EventOccurrence[] {
    const now = new Date().toISOString();
    const farFuture = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    const events = this.eventRepo.getUpcomingForGroup(groupId, limit);

    const oneOff: EventOccurrence[] = events
      .filter((e) => !e.recurrence_rule)
      .map((event) => ({
        event,
        occurrence_start: event.start_at,
        occurrence_end: event.end_at,
        is_exception: false,
      }));

    const recurring: EventOccurrence[] = [];
    const templates = events.filter((e) => e.recurrence_rule);
    for (const template of templates) {
      const exceptions = this.eventRepo.getExceptions(template.id);
      const expanded = expandRecurrence(template, exceptions, now, farFuture);
      recurring.push(...expanded.slice(0, limit));
    }

    return [...oneOff, ...recurring]
      .sort((a, b) => a.occurrence_start.localeCompare(b.occurrence_start))
      .slice(0, limit);
  }

  searchWithEventType(userId: number, query: string | null, eventType: string | null): CalendarEvent[] {
    return this.eventRepo.searchWithEventType(userId, query, eventType);
  }

  cancelOccurrence(templateId: number, userId: number, originalStartAt: string): CalendarEvent | null {
    const occurrence = this.getOccurrence(templateId, originalStartAt, userId, true);
    if (!occurrence) return null;
    if (occurrence.event.is_cancelled) return occurrence.event;
    const exception = this.eventRepo.createException(templateId, {
      user_id: userId,
      title: occurrence.event.title,
      start_at: occurrence.occurrence_start,
      end_at: occurrence.occurrence_end ?? undefined,
      all_day: occurrence.event.all_day === 1,
      timezone: occurrence.event.timezone,
      original_start_at: new Date(originalStartAt).toISOString(),
      is_cancelled: true,
    });
    this.materializer?.deleteForEvent(exception.id);
    return exception;
  }

  private materializeRecurringOccurrences(event: CalendarEvent, reminderOverrides: string | null): void {
    if (!this.materializer || !event.recurrence_rule) return;

    const HORIZON_DAYS = 7;
    const now = new Date();
    const rangeStart = now.toISOString();
    const rangeEnd = new Date(now.getTime() + HORIZON_DAYS * 24 * 60 * 60_000).toISOString();

    const exceptions = this.eventRepo.getExceptions(event.id);
    const occurrences = expandRecurrence(event, exceptions, rangeStart, rangeEnd);

    for (const occ of occurrences) {
      if (occ.is_exception && occ.event.is_cancelled) continue;
      // Skip the base occurrence — already materialized by the caller
      if (occ.occurrence_start === event.start_at) continue;

      this.materializer.materializeForOccurrence(
        occ.event.id,
        occ.occurrence_start,
        occ.event.user_id,
        occ.is_exception ? occ.event.reminder_overrides : reminderOverrides,
        occ.event.all_day,
        occ.event.timezone,
        occ.occurrence_end,
      );
    }
  }
}
