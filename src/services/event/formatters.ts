// src/services/event/formatters.ts

import { addDays, startOfDay } from 'date-fns';
import { type Lang, type Messages, t, toLang } from '../../config/constants.ts';
import type { CalendarEvent, EventOccurrence } from '../../database/types.ts';
import {
  formatDateHeader,
  formatDateShort,
  formatDuration,
  formatTime,
  formatTimeRange,
  formatTimeWithTimezones,
  localCalendarDate,
  localCalendarWeekDays,
} from '../../utils/date.ts';
import { escapeHtml } from '../../utils/telegram.ts';
import type { HolidayEntry } from '../holiday/holiday-service.ts';
import { formatLocationHtml } from '../location/format-location.ts';
import type { InvitationRoster, RosterPerson } from '../sharing/invitation-roster.ts';
import { formatDayWeatherLine, formatEventWeatherLine, formatWeekWeatherLine } from '../weather/format.ts';
import type { DayWeather, EventForecast } from '../weather/types.ts';
import { occurrenceOverlapsWindow } from './week-window.ts';

/** Telegram's limit for one text message. */
const TELEGRAM_MESSAGE_LIMIT = 4096;
/** Invitees an invitation card lists by name; the rest are counted. */
const ROSTER_MAX_SHOWN = 10;

function formatDisplayDetails(event: CalendarEvent): string {
  const lines: string[] = [];
  const place = formatLocationHtml(event);
  if (place) lines.push(`📍 ${place}`);
  if (event.description?.trim()) lines.push(`📝 ${escapeHtml(event.description)}`);
  const status = event.displayMetadata?.invitationStatus;
  if (status?.trim()) lines.push(`✉️ ${escapeHtml(status)}`);
  return lines.length ? `\n${lines.join('\n')}` : '';
}

function birthdayAge(birthYear: number | null | undefined, occurrenceStart: string): number | null {
  if (birthYear == null) return null;
  return new Date(occurrenceStart).getUTCFullYear() - birthYear;
}

export function formatDayAgenda(
  occurrences: EventOccurrence[],
  dateIso: string,
  timezone: string,
  lang: string,
  holidays?: HolidayEntry[],
  calendarColors?: Map<string, string>,
  dayWeather?: DayWeather | null,
): string {
  const l = t(lang as Lang).eventCard;
  const weatherSuffix = dayWeather ? `\n${formatDayWeatherLine(lang as Lang, dayWeather)}` : '';
  const header = `📅 ${formatDateHeader(dateIso, timezone, lang)}${weatherSuffix}`;

  const holidayLines = (holidays ?? []).map((h) => `  🎉 ${escapeHtml(h.name)}`);

  if (occurrences.length === 0 && holidayLines.length === 0) {
    return `${header}\n\n${l.dayAgendaEmpty}`;
  }

  const eventLines = occurrences.map((occ) => {
    const isAllDay = occ.event.all_day === 1;
    const time = isAllDay ? l.allDayInline : formatTimeRange(occ.occurrence_start, occ.occurrence_end, timezone);
    const isBirthday = occ.event.event_type === 'birthday';
    const isRecurring = !isBirthday && !!(occ.event.recurrence_rule || occ.event.parent_event_id);
    let title = escapeHtml(occ.event.title);
    if (isBirthday) {
      const age = birthdayAge(occ.event.birth_year, occ.occurrence_start);
      const suffix = age !== null ? l.birthdayAgeSuffix(age) : '';
      title = `🎁 ${title}${escapeHtml(suffix)}`;
    }
    const colorDot =
      calendarColors && occ.event.google_calendar_id ? (calendarColors.get(occ.event.google_calendar_id) ?? '') : '';
    const dotPrefix = colorDot ? `${colorDot} ` : '';
    return `  ${time}  ${dotPrefix}${title}${isRecurring ? ' 🔁' : ''}${formatDisplayDetails(occ.event)}`;
  });

  const allLines = [...holidayLines, ...eventLines];
  return `${header}\n\n${allLines.join('\n')}`;
}

export function formatWeekAgenda(
  occurrences: EventOccurrence[],
  startDateIso: string,
  endDateIso: string,
  timezone: string,
  lang: string,
  holidaysByDate?: Map<string, HolidayEntry[]>,
  weatherByDate?: { [date: string]: DayWeather },
): string {
  const l = t(lang as Lang).eventCard;
  const days = localCalendarWeekDays(startDateIso, timezone);
  const lines: string[] = [];

  for (const dayKey of days) {
    const dayStart = startOfDay(localCalendarDate(dayKey, timezone));
    const dayLabel = formatDateShort(dayStart.toISOString(), timezone, lang);
    const dayW = weatherByDate?.[dayKey];
    const wSuffix = dayW ? `  ${formatWeekWeatherLine(lang as Lang, dayW)}` : '';
    lines.push(
      ...weekDayLines(
        dayLabel,
        wSuffix,
        weekDayOccurrences(occurrences, dayStart, timezone),
        holidaysByDate?.get(dayKey) ?? [],
        timezone,
        l,
        dayStart.getTime(),
      ),
    );
    lines.push('');
  }

  const headerStart = formatDateShort(startDateIso, timezone, lang);
  const headerEnd = formatDateShort(endDateIso, timezone, lang);
  return `📅 ${l.weekHeader} ${headerStart}–${headerEnd}\n\n${lines.join('\n').trim()}`;
}

type EventCardMessages = Messages['eventCard'];

function weekDayOccurrences(occurrences: EventOccurrence[], dayStart: Date, timezone: string): EventOccurrence[] {
  const from = dayStart.toISOString();
  const until = addDays(dayStart, 1).toISOString();
  return occurrences.filter((occurrence) => occurrenceOverlapsWindow(occurrence, from, until, timezone));
}

/** Lines of one week-agenda day: holidays first, then either the empty marker or the event count plus event lines. */
function weekDayLines(
  dayLabel: string,
  wSuffix: string,
  dayEvents: EventOccurrence[],
  dayHolidays: HolidayEntry[],
  timezone: string,
  l: EventCardMessages,
  dayStart: number,
): string[] {
  const lines: string[] = [];
  // Weather rides on the first holiday line only when the day has no event-count line to carry it.
  dayHolidays.forEach((h, hi) => {
    const suffix = hi === 0 && dayEvents.length === 0 ? wSuffix : '';
    lines.push(`${dayLabel}${suffix}  🎉 ${escapeHtml(h.name)}`);
  });

  if (dayEvents.length === 0 && dayHolidays.length === 0) {
    lines.push(`${dayLabel}${wSuffix}  ${l.weekAgendaDayEmpty}`);
  } else if (dayEvents.length > 0) {
    lines.push(`${dayLabel}${wSuffix}  ▪ ${dayEvents.length} ${l.eventsWord(dayEvents.length)}`);
    for (const occ of dayEvents) lines.push(weekEventLine(occ, timezone, l, dayStart));
  }
  return lines;
}

function weekEventLine(occ: EventOccurrence, timezone: string, l: EventCardMessages, dayStart: number): string {
  const isAllDay = occ.event.all_day === 1;
  const time = isAllDay
    ? l.allDayInline
    : Date.parse(occ.occurrence_start) < dayStart
      ? '↳'
      : formatTime(occ.occurrence_start, timezone);
  const isBirthday = occ.event.event_type === 'birthday';
  const isRecurring = !isBirthday && !!(occ.event.recurrence_rule || occ.event.parent_event_id);
  let title = escapeHtml(occ.event.title);
  if (isBirthday) {
    const age = birthdayAge(occ.event.birth_year, occ.occurrence_start);
    const suffix = age !== null ? l.birthdayAgeSuffix(age) : '';
    title = `🎁 ${title}${escapeHtml(suffix)}`;
  }
  return `  ${time} ${title}${isRecurring ? ' 🔁' : ''}${formatDisplayDetails(occ.event)}`;
}

export function formatEventDetail(
  event: CalendarEvent,
  timezone: string,
  lang: string,
  opts?: { includeTitle?: boolean; forecast?: EventForecast | null },
): string {
  const includeTitle = opts?.includeTitle ?? true;
  const forecast = opts?.forecast;
  const l = t(lang as Lang).eventCard;
  const lines: string[] = [];
  const isBirthday = event.event_type === 'birthday';

  if (includeTitle) lines.push(detailTitleLine(event, isBirthday, l));
  lines.push(detailDateLine(event, timezone, lang, l));

  const details = formatDisplayDetails(event);
  if (details) lines.push(details.slice(1));
  if (event.category) {
    lines.push(`🏷 ${escapeHtml(event.category)}`);
  }
  if (event.recurrence_rule && !isBirthday) {
    lines.push(`🔁 ${formatRecurrenceHuman(event.recurrence_rule, lang)}`);
  }
  if (forecast) {
    lines.push(formatEventWeatherLine(lang as Lang, forecast));
  }

  return lines.join('\n');
}

function detailTitleLine(event: CalendarEvent, isBirthday: boolean, l: EventCardMessages): string {
  if (!isBirthday) return `📌 <b>${escapeHtml(event.title)}</b>`;
  const age = birthdayAge(event.birth_year, event.start_at);
  const ageSuffix = age !== null ? l.birthdayAgeSuffix(age) : '';
  return `🎁 <b>${escapeHtml(event.title)}${escapeHtml(ageSuffix)}</b>`;
}

function detailDateLine(event: CalendarEvent, timezone: string, lang: string, l: EventCardMessages): string {
  const dateStr = formatDateShort(event.start_at, timezone, lang);
  if (event.all_day) return `📅 ${dateStr}, ${l.allDayInline}`;
  const time = formatTimeRange(event.start_at, event.end_at, timezone);
  if (!event.end_at) return `🕐 ${dateStr}, ${time}`;
  const duration = formatDuration(event.start_at, event.end_at, lang);
  return `🕐 ${dateStr}, ${time} (${duration})`;
}

function formatRoster(roster: InvitationRoster, lang: Lang, shown: number): string {
  const msgs = t(lang).invitationRoster;
  const nameHtml = (person: RosterPerson) => {
    const name = escapeHtml(person.name ?? msgs.unnamed);
    return person.userId === roster.readerId ? msgs.reader(name) : name;
  };
  const lines = [
    msgs.header,
    msgs.organizer(nameHtml(roster.organizer)),
    ...roster.invitees.slice(0, shown).map((invitee) => msgs.answer[invitee.answer](nameHtml(invitee))),
  ];
  if (roster.invitees.length > shown) lines.push(msgs.more(roster.invitees.length - shown));
  return lines.join('\n');
}

/**
 * An invitation card with its roster block after the event details. Invitees that would push the card
 * past Telegram's message limit are counted instead of named; a card with no room keeps no roster.
 */
export function appendInvitationRoster(card: string, roster: InvitationRoster | null, lang: Lang): string {
  if (!roster) return card;
  for (let shown = Math.min(ROSTER_MAX_SHOWN, roster.invitees.length); shown >= 0; shown--) {
    const withRoster = `${card}\n\n${formatRoster(roster, lang, shown)}`;
    if (withRoster.length <= TELEGRAM_MESSAGE_LIMIT) return withRoster;
  }
  return card;
}

export function formatInvitation(
  event: CalendarEvent,
  timezone: string,
  lang: string,
  inviterName: string,
  inviterId: number,
  inviterUsername?: string | null,
  recipientTimezone?: string | null,
  recipientOnboarded?: boolean,
  roster: InvitationRoster | null = null,
): string {
  const inviterLink = inviterUsername
    ? `@${escapeHtml(inviterUsername)}`
    : `<a href="tg://user?id=${inviterId}">${escapeHtml(inviterName)}</a>`;
  const header = t(lang as Lang).invitation_received(escapeHtml(event.title), inviterLink);

  // Title is already in the header — skip it in the detail block to avoid duplication.
  let card: string;
  if (!event.all_day) {
    const timeLabel = formatTimeWithTimezones(
      event.start_at,
      event.end_at,
      timezone,
      recipientTimezone ?? null,
      recipientOnboarded ?? false,
      lang,
    );
    const eventDetail = formatEventDetail(event, timezone, lang, { includeTitle: false });
    // Replace the plain time range in the event detail with the timezone-annotated one
    const annotatedDetail = eventDetail.replace(formatTimeRange(event.start_at, event.end_at, timezone), timeLabel);
    card = `${header}\n\n${annotatedDetail}`;
  } else {
    card = `${header}\n\n${formatEventDetail(event, timezone, lang, { includeTitle: false })}`;
  }

  // Add timezone note for non-onboarded recipients so they know whose timezone is shown
  if (!recipientOnboarded) {
    card += t(lang as Lang).invite_timezone_note(escapeHtml(inviterName), timezone);
  }

  return appendInvitationRoster(card, roster, toLang(lang));
}

export function formatEventListItem(event: CalendarEvent, timezone: string, index: number, lang = 'en'): string {
  const l = t(lang as Lang).eventCard;
  const isAllDay = event.all_day === 1;
  const timePart = isAllDay ? l.allDayInline : formatTime(event.start_at, timezone);
  const isBirthday = event.event_type === 'birthday';
  const isRecurring = !isBirthday && !!(event.recurrence_rule || event.parent_event_id);
  let title = escapeHtml(event.title);
  if (isBirthday) {
    const age = birthdayAge(event.birth_year, event.start_at);
    const suffix = age !== null ? l.birthdayAgeSuffix(age) : '';
    title = `🎁 ${title}${escapeHtml(suffix)}`;
  }
  return `${index + 1}. ${timePart} — ${title}${isRecurring ? ' 🔁' : ''}${formatDisplayDetails(event)}`;
}

export function formatRecurrenceHuman(rrule: string, lang: string): string {
  // recurrence_rule may contain multiple lines (RRULE + EXDATE/RDATE from Google).
  // Extract only the RRULE line for human formatting; ignore EXDATE/RDATE.
  const ruleLine = rrule.split('\n').find((l) => l.startsWith('RRULE:')) ?? rrule;
  const ruleBody = ruleLine.startsWith('RRULE:') ? ruleLine.slice(6) : ruleLine;
  const parts = new Map(
    ruleBody.split(';').map((p) => {
      const [k, v] = p.split('=');
      return [k!, v!] as [string, string];
    }),
  );

  const l = t(lang as Lang).eventCard;
  const freq = parts.get('FREQ');
  const interval = Number(parts.get('INTERVAL') ?? 1);
  const count = parts.get('COUNT');
  const until = parts.get('UNTIL');

  let base: string;

  if (interval > 1) {
    const unitFn: Record<string, ((n: number) => string) | undefined> = {
      DAILY: l.recurrenceUnitDays,
      WEEKLY: l.recurrenceUnitWeeks,
      MONTHLY: l.recurrenceUnitMonths,
      YEARLY: l.recurrenceUnitYears,
    };
    const unit = unitFn[freq!]?.(interval) ?? freq ?? '';
    base = l.recurrenceEvery(interval, unit);
  } else {
    const freqMap: Record<string, string | undefined> = {
      DAILY: l.recurrenceFreqDaily,
      WEEKLY: l.recurrenceFreqWeekly,
      MONTHLY: l.recurrenceFreqMonthly,
      YEARLY: l.recurrenceFreqYearly,
    };
    base = freqMap[freq!] ?? rrule;
  }

  if (count) {
    base += l.recurrenceCountSuffix(count);
  }

  if (until) {
    const untilDate = parseUntilDate(until);
    if (untilDate) {
      const day = untilDate.getUTCDate();
      const mon = l.recurrenceMonthShort[untilDate.getUTCMonth()]!;
      base += l.recurrenceUntilSuffix(day, mon);
    }
  }

  return base;
}

export function ruPlural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 19) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

function parseUntilDate(until: string): Date | null {
  const match = until.match(/^(\d{4})(\d{2})(\d{2})/);
  if (!match) return null;
  return new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
}
