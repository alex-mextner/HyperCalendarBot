// Explicit presentation boundary: copies authorized events and never alters calendar visibility.
import type { AgendaRepository, AgendaRoster, AgendaViewer } from '../../database/repositories/agenda.repository.ts';
import type { CalendarEvent, EventOccurrence, InvitationStatus } from '../../database/types.ts';

const symbols: Record<InvitationStatus, string> = {
  pending: '⏳',
  accepted: '✅',
  declined: '❌',
  maybe: '❔',
  cancelled: '🚫',
  expired: '⌛',
};
const english: Record<InvitationStatus, string> = {
  pending: 'pending',
  accepted: 'accepted',
  declined: 'declined',
  maybe: 'maybe',
  cancelled: 'cancelled',
  expired: 'expired',
};
const russian: Record<InvitationStatus, string> = {
  pending: 'ожидается ответ',
  accepted: 'принято',
  declined: 'отклонено',
  maybe: 'возможно',
  cancelled: 'отменено',
  expired: 'истекло',
};
function safeName(value: string | null | undefined): string | undefined {
  return value?.replace(/[\p{Cc}\p{Cf}]/gu, '').trim() || undefined;
}
type StatusLabeler = (value: InvitationStatus) => string;

function groupStatus(roster: AgendaRoster, ru: boolean, status: StatusLabeler): string {
  const counts = new Map<InvitationStatus, number>();
  for (const row of roster.rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  let invitationStatus = `${ru ? 'Участники' : 'Participants'}: ${roster.rows.length}`;
  if (counts.size)
    invitationStatus += ` (${[...counts].map(([state, count]) => `${status(state)} ${count}`).join(', ')})`;
  return invitationStatus;
}

function ownerStatus(roster: AgendaRoster, ru: boolean, status: StatusLabeler): string {
  if (!roster.rows.length) return ru ? 'Нет приглашений' : 'No invitations';
  return roster.rows
    .map(
      (row) => `${safeName(row.name) ?? safeName(row.username) ?? (ru ? 'Гость' : 'Invitee')}: ${status(row.status)}`,
    )
    .join('; ');
}

/** The viewer's own row; undefined when the viewer has none, so the event carries no invitation status. */
function inviteeStatus(
  roster: AgendaRoster,
  viewer: AgendaViewer,
  ru: boolean,
  status: StatusLabeler,
): string | undefined {
  const row = roster.rows.find((row) => row.user_id === viewer.userId);
  if (!row) return undefined;
  const incomingLabel = row.invitation
    ? ru
      ? 'Ваше приглашение'
      : 'Your invitation'
    : ru
      ? 'Ваше участие'
      : 'Your participation';
  return `${incomingLabel}: ${status(row.status)}; ${ru ? 'Организатор' : 'Organizer'}: ${safeName(row.organizer) ?? (ru ? 'Организатор' : 'Organizer')}`;
}

function invitationStatusFor(roster: AgendaRoster, viewer: AgendaViewer): string | undefined {
  const ru = viewer.language === 'ru';
  const labels = ru ? russian : english;
  const status: StatusLabeler = (value) => `${symbols[value]} ${labels[value]}`;
  if (roster.group) return groupStatus(roster, ru, status);
  if (roster.owner) return ownerStatus(roster, ru, status);
  return inviteeStatus(roster, viewer, ru, status);
}

const invitationSummaryStatuses: readonly InvitationStatus[] = [
  'pending',
  'accepted',
  'declined',
  'maybe',
  'cancelled',
  'expired',
];

function invitationSummaryFor(roster: AgendaRoster, userId: number): { status: InvitationStatus; count: number }[] {
  const counts = new Map<InvitationStatus, number>();
  for (const row of roster.rows) {
    if (!roster.group && !roster.owner && row.user_id !== userId) continue;
    counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  }
  return invitationSummaryStatuses.flatMap((status) => {
    const count = counts.get(status) ?? 0;
    return count === 0 ? [] : [{ status, count }];
  });
}

export function enrichAgendaEvents(
  events: CalendarEvent[],
  viewer: AgendaViewer,
  repository?: AgendaRepository,
): CalendarEvent[] {
  const rosters = repository?.read(events, viewer);
  return events.map((event) => {
    const copy = { ...event, displayMetadata: undefined };
    const roster = rosters?.get(event.id);
    if (!roster) return copy;
    const invitationStatus = invitationStatusFor(roster, viewer);
    return invitationStatus === undefined
      ? copy
      : {
          ...copy,
          displayMetadata: {
            invitationStatus,
            invitationSummary: invitationSummaryFor(roster, viewer.userId),
            invitationSummaryScope: roster.group || roster.owner ? 'full' : 'self',
          },
        };
  });
}
export function enrichAgenda(
  occurrences: EventOccurrence[],
  viewer: AgendaViewer,
  repository?: AgendaRepository,
): EventOccurrence[] {
  const events = enrichAgendaEvents(
    occurrences.map((occurrence) => occurrence.event),
    viewer,
    repository,
  );
  return occurrences.map((occurrence, index) => ({ ...occurrence, event: events[index]! }));
}
