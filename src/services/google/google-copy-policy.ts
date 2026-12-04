import type { calendar_v3 } from 'googleapis';
import type { EventRepository } from '../../database/repositories/event.repository.ts';
import type { ParticipantGoogleSyncRepository } from '../../database/repositories/participant-google-sync.repository.ts';
import type { CalendarEvent, ParticipantGoogleSync, SyncStatus } from '../../database/types.ts';
import { storedInstantMs } from '../../utils/date.ts';
import { computeEventDiff, snapshotFromGoogleLocal, type TrackedField } from './change-detection.ts';
import { BOT_EVENT_MARKER, googleToLocal, type LocalEventFromGoogle, localToGoogle } from './event-mapper.ts';

export function isUnsettledPush(status: SyncStatus): boolean {
  return status === 'pending_push' || status === 'push_failed';
}

/** Pending local intent wins until its push settles. This is conservative local-wins, not a three-way merge. */
export function mayPullLinkedCopy(
  event: Pick<CalendarEvent, 'sync_status' | 'sync_version'>,
  incoming: calendar_v3.Schema$Event,
  copy?: ParticipantGoogleSync,
): boolean {
  if (isUnsettledPush(event.sync_status) || (copy && isUnsettledPush(copy.sync_status))) return false;
  const version = incoming.extendedProperties?.private?.hypercalendarbot_version;
  return version == null || version === String(event.sync_version);
}

/** Owner copies with unsettled local intent, or a known echo, need no domain update. */
export function skipOwnerPull(event: CalendarEvent, incoming: calendar_v3.Schema$Event): boolean {
  if (event.sync_status === 'push_failed') return true;
  if (!incoming.extendedProperties?.private?.[BOT_EVENT_MARKER]) return false;
  return !mayPullLinkedCopy(event, incoming) || Boolean(incoming.etag && incoming.etag === event.google_etag);
}

/** Oldest first; an equal creation time falls back to the id. Plain code-unit order, not the locale's, so every machine picks the same copy. */
export function byCreatedThenId(a: calendar_v3.Schema$Event, b: calendar_v3.Schema$Event): number {
  return compareText(a.created ?? '', b.created ?? '') || compareText(a.id ?? '', b.id ?? '');
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function changedLinkedCopyFields(projected: LocalEventFromGoogle, incoming: LocalEventFromGoogle): Set<TrackedField> {
  const changed = new Set(
    computeEventDiff(snapshotFromGoogleLocal(projected), snapshotFromGoogleLocal(incoming)).map(
      (change) => change.field,
    ),
  );
  if (!incoming.all_day && !projected.all_day) {
    for (const field of ['start_at', 'end_at'] as const) {
      const before = projected[field];
      const after = incoming[field];
      if (before && after && Date.parse(before) === Date.parse(after)) changed.delete(field);
    }
  }
  return changed;
}

/** Preserve local representations that Google echoes differently, such as a resolved venue or an all-day end. */
export function localFieldsFromLinkedCopy(
  event: Parameters<typeof localToGoogle>[0],
  incoming: LocalEventFromGoogle,
  gEvent: calendar_v3.Schema$Event,
): LocalEventFromGoogle {
  const projected = googleToLocal(localToGoogle(event), incoming.user_id, incoming.google_calendar_id);
  const changed = changedLinkedCopyFields(projected, incoming);
  return {
    ...incoming,
    title: changed.has('title') ? incoming.title : event.title,
    description: changed.has('description') ? incoming.description : event.description,
    start_at: changed.has('start_at') ? incoming.start_at : event.start_at,
    end_at: changed.has('end_at') ? incoming.end_at : event.end_at,
    all_day: changed.has('all_day') ? incoming.all_day : Boolean(event.all_day),
    timezone: gEvent.start?.timeZone && changed.has('timezone') ? incoming.timezone : event.timezone,
    location: changed.has('location') ? incoming.location : event.location,
    recurrence_rule: changed.has('recurrence_rule') ? incoming.recurrence_rule : event.recurrence_rule,
  };
}

/** Match stored copy identities; a marker on an unrelated calendar is never authority. */
export class LinkedGoogleCopies {
  constructor(
    private eventRepo: EventRepository,
    private participantSyncRepo?: ParticipantGoogleSyncRepository,
  ) {}

  /**
   * Whether a participant's linked copy lives in the calendar being read. Participant copies go to
   * `primary` (pushParticipantEvent), which the user's primary calendar owns, the same alias rule as
   * GOOGLE_CALENDAR_OWNS_SQL for the user's own events.
   */
  isCopyInCalendar(copy: ParticipantGoogleSync, calendarId: string, primaryCalendar: boolean): boolean {
    const copyCalendar = copy.google_calendar_id;
    return copyCalendar === calendarId || (primaryCalendar && (!copyCalendar || copyCalendar === 'primary'));
  }

  /** The marker is provenance, not authority: a stored Google id and its calendar must identify the same row. */
  isLinkedBotCopy(
    userId: number,
    calendarId: string,
    gEvent: calendar_v3.Schema$Event,
    primaryCalendar: boolean,
  ): boolean {
    if (!gEvent.id) return false;
    const marker = gEvent.extendedProperties?.private?.[BOT_EVENT_MARKER];
    const owner = this.eventRepo.findByGoogleEventId(userId, calendarId, gEvent.id, { primaryCalendar });
    if (owner) return marker === String(owner.id);
    const participant = this.participantSyncRepo?.getByUserAndGoogleEventId(userId, gEvent.id);
    return Boolean(
      participant &&
        marker === String(participant.event_id) &&
        this.isCopyInCalendar(participant, calendarId, primaryCalendar),
    );
  }
}

/** Why a reconcile must keep a row (counted), or null when the read proves its Google copy gone. */
export function reconcileKeepReason(event: CalendarEvent, readStartedAt: number): 'pending' | 'fresh' | null {
  if (isUnsettledPush(event.sync_status)) return 'pending';
  // A margin: stored sync times can be second-precise while the read start is not.
  if (storedInstantMs(event.last_synced_at ?? event.created_at) > readStartedAt - 5000) return 'fresh';
  return null;
}
