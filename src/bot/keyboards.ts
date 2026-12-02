// src/bot/keyboards.ts
import { InlineKeyboard, Keyboard } from 'gramio';
import { CB, t } from '../config/constants.ts';
import type { CalendarEvent, Contact } from '../database/types.ts';
import { describeDeliveryError } from '../services/ai/deliver-message.ts';
import { formatTime } from '../utils/date.ts';
import { botLogger } from '../utils/logger.ts';

// ── Onboarding ──

export function languageKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text('English', `${CB.ONBOARD_LANG}:en`).text('Русский', `${CB.ONBOARD_LANG}:ru`);
}

export function timezoneMethodKeyboard(lang: 'en' | 'ru'): Keyboard {
  const locationText = lang === 'ru' ? '📍 Отправить геолокацию' : '📍 Share Location';
  return new Keyboard().requestLocation(locationText).resized().oneTime();
}

export function cityInputPrompt(lang: 'en' | 'ru'): string {
  return lang === 'ru'
    ? '🌍 В каком городе вы находитесь?\n\nПримеры: Белград, Belgrade, Нью-Йорк, бангкок, Алматы, Киев'
    : '🌍 What city are you in?\n\nExamples: Belgrade, New York, Bangkok, Almaty, Kyiv';
}

export function timezoneConfirmKeyboard(lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? 'Да ✓' : 'Yes ✓', `${CB.ONBOARD_TZ}:confirm`)
    .text(lang === 'ru' ? 'Нет, другой город' : 'No, different city', `${CB.ONBOARD_TZ_RETRY}:`);
}

export function countryKeyboard(countryCode: string | null, lang: 'en' | 'ru'): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (countryCode) {
    const label = lang === 'ru' ? `Да, ${countryCode}` : `Yes, ${countryCode}`;
    kb.text(label, `${CB.ONBOARD_COUNTRY}:${countryCode}`);
  }
  kb.text(lang === 'ru' ? 'Пропустить' : 'Skip', `${CB.ONBOARD_COUNTRY}:skip`);
  return kb;
}

// ── Settings keyboards ──

const TOP_COUNTRIES: [string, string][] = [
  ['RU', '🇷🇺 Россия'],
  ['US', '🇺🇸 США'],
  ['DE', '🇩🇪 Германия'],
  ['GB', '🇬🇧 Великобритания'],
  ['FR', '🇫🇷 Франция'],
  ['UA', '🇺🇦 Украина'],
  ['BY', '🇧🇾 Беларусь'],
  ['KZ', '🇰🇿 Казахстан'],
  ['PL', '🇵🇱 Польша'],
  ['RS', '🇷🇸 Сербия'],
  ['TR', '🇹🇷 Турция'],
  ['IL', '🇮🇱 Израиль'],
  ['ES', '🇪🇸 Испания'],
  ['IT', '🇮🇹 Италия'],
  ['NL', '🇳🇱 Нидерланды'],
  ['SE', '🇸🇪 Швеция'],
  ['NO', '🇳🇴 Норвегия'],
  ['FI', '🇫🇮 Финляндия'],
  ['CZ', '🇨🇿 Чехия'],
  ['AT', '🇦🇹 Австрия'],
  ['CH', '🇨🇭 Швейцария'],
  ['PT', '🇵🇹 Португалия'],
  ['GR', '🇬🇷 Греция'],
  ['RO', '🇷🇴 Румыния'],
  ['HU', '🇭🇺 Венгрия'],
  ['CA', '🇨🇦 Канада'],
  ['AU', '🇦🇺 Австралия'],
  ['JP', '🇯🇵 Япония'],
  ['CN', '🇨🇳 Китай'],
  ['IN', '🇮🇳 Индия'],
];

export function countryPickerKeyboard(currentCode?: string | null, lang: 'en' | 'ru' = 'en'): InlineKeyboard {
  const kb = new InlineKeyboard();
  TOP_COUNTRIES.forEach(([code, label], i) => {
    const mark = code === currentCode ? '✅ ' : '';
    kb.text(`${mark}${label}`, `stg:set_country:${code}`);
    if (i % 2 === 1) kb.row();
  });
  return kb.row().text(lang === 'ru' ? '🔙 Назад' : '🔙 Back', 'stg:general');
}

const REMINDER_PRESETS = [0, 5, 10, 15, 30, 60, 120] as const;

function fmtReminderPreset(m: number, lang: 'en' | 'ru'): string {
  if (m === 0) return lang === 'ru' ? 'в начале' : 'at start';
  if (m >= 60) return lang === 'ru' ? `${m / 60}ч` : `${m / 60}hr`;
  return lang === 'ru' ? `${m}мин` : `${m}min`;
}

export function reminderIntervalsKeyboard(activeIntervals: number[], lang: 'en' | 'ru' = 'en'): InlineKeyboard {
  const kb = new InlineKeyboard();
  REMINDER_PRESETS.forEach((m, i) => {
    const active = activeIntervals.includes(m);
    kb.text(`${active ? '✅' : '☐'} ${fmtReminderPreset(m, lang)}`, `stg:toggle_reminder:${m}`);
    if (i % 2 === 1) kb.row();
  });
  return kb.row().text(lang === 'ru' ? '🔙 Назад' : '🔙 Back', `${CB.NOTIFY}:menu`);
}

// ── Event actions ──

export function eventActionsKeyboard(eventId: number, lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? '✏️ Редактировать' : '✏️ Edit', `${CB.EVENT_EDIT}:${eventId}`)
    .text(lang === 'ru' ? '🗑 Удалить' : '🗑 Delete', `${CB.EVENT_DELETE}:${eventId}`);
}

export function deleteConfirmKeyboard(eventId: number, lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? 'Да, удалить' : 'Yes, delete', `${CB.EVENT_DELETE_CONFIRM}:${eventId}`)
    .text(lang === 'ru' ? 'Отмена' : 'Cancel', `${CB.EVENT_DELETE}:cancel`);
}

export const EVENT_PICKER_PAGE_SIZE = 10;
/** Last reachable picker page: bounds the over-fetch a forged page callback can trigger. */
export const EVENT_PICKER_MAX_PAGE = 49;
/**
 * Events reachable across all picker pages. Lists that cannot be fetched page by page as a stable
 * prefix (group occurrences, whose SQL limit applies before recurring expansion, and search) are
 * fetched with this bound + 1 for every page, so all pages slice the same list.
 */
export const EVENT_PICKER_MAX_ITEMS = (EVENT_PICKER_MAX_PAGE + 1) * EVENT_PICKER_PAGE_SIZE;

/** Parse the `N` of a `page:N` picker callback; null for anything but an in-range integer. */
export function parseEventPickerPage(raw: string): number | null {
  if (!/^\d{1,3}$/.test(raw)) return null;
  const page = Number(raw);
  return page <= EVENT_PICKER_MAX_PAGE ? page : null;
}

/**
 * One button per event, numbered across pages (page 2 starts at 11) so the
 * buttons match the numbered list text. With `pagination`, a ◀️ N ▶️ row is
 * added when there is more than one page.
 */
export function eventPickerKeyboard(
  events: CalendarEvent[],
  timezone: string,
  prefix: string,
  lang: 'en' | 'ru' = 'en',
  pagination?: { page: number; hasMore: boolean; onPage: (page: number) => string },
): InlineKeyboard {
  const kb = new InlineKeyboard();
  const offset = (pagination?.page ?? 0) * EVENT_PICKER_PAGE_SIZE;
  for (const [i, e] of events.entries()) {
    const time = formatTime(e.start_at, timezone);
    kb.text(`${offset + i + 1}. ${time} ${e.title.slice(0, 20)}`, `${prefix}:${e.id}`).row();
  }
  if (pagination && (pagination.page > 0 || pagination.hasMore)) {
    const { page, hasMore, onPage } = pagination;
    if (page > 0) kb.text('◀️', onPage(page - 1));
    kb.text(`${page + 1}`, `${prefix}:noop`);
    if (hasMore && page < EVENT_PICKER_MAX_PAGE) kb.text('▶️', onPage(page + 1));
    kb.row();
  }
  kb.text(lang === 'ru' ? 'Отмена' : 'Cancel', `${prefix}:cancel`);
  return kb;
}

export function editFieldKeyboard(eventId: number, lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? 'Название' : 'Title', `${CB.EDIT_FIELD}:${eventId}:title`)
    .text(lang === 'ru' ? 'Время' : 'Time', `${CB.EDIT_FIELD}:${eventId}:time`)
    .row()
    .text(lang === 'ru' ? 'Длительность' : 'Duration', `${CB.EDIT_FIELD}:${eventId}:duration`)
    .text(lang === 'ru' ? 'Описание' : 'Description', `${CB.EDIT_FIELD}:${eventId}:description`)
    .row()
    .text(lang === 'ru' ? 'Место' : 'Location', `${CB.EDIT_FIELD}:${eventId}:location`)
    .text(lang === 'ru' ? 'Отмена' : 'Cancel', `${CB.EDIT_FIELD}:cancel`);
}

export function recurringEditKeyboard(eventId: number, occurrenceDate: string, lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? 'Только это' : 'This only', `${CB.EVENT_RECURRENCE}:${eventId}:${occurrenceDate}:this`)
    .row()
    .text(lang === 'ru' ? 'Все будущие' : 'All future', `${CB.EVENT_RECURRENCE}:${eventId}:${occurrenceDate}:future`);
}

// Occurrence-aware event actions keyboard (for recurring event detail view)
export function eventActionsKeyboardOcc(eventId: number, occurrenceDate: string, lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? '✏️ Редактировать' : '✏️ Edit', `${CB.EVENT_EDIT}:${eventId}:${occurrenceDate}`)
    .text(lang === 'ru' ? '🗑 Удалить' : '🗑 Delete', `${CB.EVENT_DELETE}:${eventId}:${occurrenceDate}`);
}

// Recurrence selection for add-event scene
export function recurrenceKeyboard(lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? 'Не повторять' : "Don't repeat", `${CB.ADD_RECURRENCE}:none`)
    .row()
    .text(lang === 'ru' ? 'Каждый день' : 'Daily', `${CB.ADD_RECURRENCE}:DAILY`)
    .text(lang === 'ru' ? 'Каждую неделю' : 'Weekly', `${CB.ADD_RECURRENCE}:WEEKLY`)
    .row()
    .text(lang === 'ru' ? 'Каждый месяц' : 'Monthly', `${CB.ADD_RECURRENCE}:MONTHLY`)
    .text(lang === 'ru' ? 'Каждый год' : 'Yearly', `${CB.ADD_RECURRENCE}:YEARLY`)
    .row()
    .text(lang === 'ru' ? 'Другое...' : 'Custom...', `${CB.ADD_RECURRENCE}:custom`)
    .row()
    .text(lang === 'ru' ? '🚫 Отмена' : '🚫 Cancel', CB.ADD_CANCEL);
}

// Recurrence end for add-event scene
export function recurrenceEndKeyboard(lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? 'Бесконечно' : 'No end', `${CB.ADD_REC_END}:forever`)
    .row()
    .text(lang === 'ru' ? 'До даты' : 'Until date', `${CB.ADD_REC_END}:until`)
    .text(lang === 'ru' ? 'N повторений' : 'N times', `${CB.ADD_REC_END}:count`)
    .row()
    .text(lang === 'ru' ? '🚫 Отмена' : '🚫 Cancel', CB.ADD_CANCEL);
}

// Cancel button for add-event scene steps that show no other keyboard
export function cancelKeyboard(lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard().text(lang === 'ru' ? '🚫 Отмена' : '🚫 Cancel', CB.ADD_CANCEL);
}

// Skip button for optional scene steps
export function skipKeyboard(lang: 'en' | 'ru', stepIndex: number): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? 'Пропустить' : 'Skip', `${CB.ADD_SKIP}:${stepIndex}`)
    .row()
    .text(lang === 'ru' ? '🚫 Отмена' : '🚫 Cancel', CB.ADD_CANCEL);
}

// Scope keyboard for recurring event edit/delete actions
export function recurrenceScopeKeyboard(
  prefix: string,
  eventId: number,
  occurrenceDate: string,
  lang: 'en' | 'ru',
): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? 'Только это' : 'This only', `${prefix}:${eventId}:${occurrenceDate}:this`)
    .row()
    .text(lang === 'ru' ? 'Все будущие' : 'All future', `${prefix}:${eventId}:${occurrenceDate}:future`);
}

// ── Holiday keyboards ──

export function holidaysMenuKeyboard(lang: 'en' | 'ru'): InlineKeyboard {
  return new InlineKeyboard()
    .text(lang === 'ru' ? '+ Добавить' : '+ Add', `${CB.HOLIDAYS}:add`)
    .text(lang === 'ru' ? 'Управление' : 'Manage', `${CB.HOLIDAYS}:manage`)
    .row()
    .text(lang === 'ru' ? 'Ближайшие' : 'Upcoming', `${CB.HOLIDAYS}:list`);
}

export function holidayRegionKeyboard(regions: string[], lang: 'en' | 'ru'): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const region of regions) {
    kb.text(region, `${CB.HOLIDAYS}:add:${region}`).row();
  }
  kb.text(lang === 'ru' ? '← Назад' : '← Back', `${CB.HOLIDAYS}:menu`);
  return kb;
}

const COUNTRIES_PER_PAGE = 8;

export function holidayCountryKeyboard(
  countries: { code: string; name: string }[],
  region: string,
  page: number,
  lang: 'en' | 'ru',
): InlineKeyboard {
  const kb = new InlineKeyboard();
  const start = page * COUNTRIES_PER_PAGE;
  const slice = countries.slice(start, start + COUNTRIES_PER_PAGE);

  for (const c of slice) {
    kb.text(c.name, `${CB.HOLIDAYS}:sub:${c.code}`).row();
  }

  const totalPages = Math.ceil(countries.length / COUNTRIES_PER_PAGE);
  if (totalPages > 1) {
    if (page > 0) {
      kb.text('◀️', `${CB.HOLIDAYS}:add:${region}:${page - 1}`);
    }
    kb.text(`${page + 1}/${totalPages}`, `${CB.HOLIDAYS}:noop`);
    if (page < totalPages - 1) {
      kb.text('▶️', `${CB.HOLIDAYS}:add:${region}:${page + 1}`);
    }
    kb.row();
  }

  kb.text(lang === 'ru' ? '← Регионы' : '← Regions', `${CB.HOLIDAYS}:add`);
  return kb;
}

export function holidayManageListKeyboard(
  subs: { country_code: string; countryName: string; is_primary: number }[],
  lang: 'en' | 'ru',
): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const sub of subs) {
    const primary = sub.is_primary ? ' ⭐' : '';
    kb.text(`${sub.countryName}${primary}`, `${CB.HOLIDAYS}:manage:${sub.country_code}`).row();
  }
  kb.text(lang === 'ru' ? '← Назад' : '← Back', `${CB.HOLIDAYS}:menu`);
  return kb;
}

export function holidayManageCountryKeyboard(
  countryCode: string,
  isPrimary: boolean,
  isNotifyOn: boolean,
  lang: 'en' | 'ru',
): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (!isPrimary) {
    kb.text(lang === 'ru' ? '⭐ Основная' : '⭐ Set Primary', `${CB.HOLIDAYS}:primary:${countryCode}`).row();
  }
  const notifyLabel = isNotifyOn
    ? lang === 'ru'
      ? '🔔 Уведомления: ВКЛ'
      : '🔔 Notifications: ON'
    : lang === 'ru'
      ? '🔕 Уведомления: ВЫКЛ'
      : '🔕 Notifications: OFF';
  kb.text(notifyLabel, `${CB.HOLIDAYS}:notify:${countryCode}`).row();
  kb.text(lang === 'ru' ? '🗑 Удалить' : '🗑 Remove', `${CB.HOLIDAYS}:remove:${countryCode}`).row();
  kb.text(lang === 'ru' ? '← Назад' : '← Back', `${CB.HOLIDAYS}:manage`);
  return kb;
}

export function monthNavKeyboard(yearMonth: string): InlineKeyboard {
  const [y, m] = yearMonth.split('-').map(Number) as [number, number];
  const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  return new InlineKeyboard().text('◀️', `${CB.MONTH_NAV}:${prev}`).text('▶️', `${CB.MONTH_NAV}:${next}`);
}

// ── Notification keyboards ──

export function notifyMenuKeyboard(lang: 'en' | 'ru'): InlineKeyboard {
  const msgs = t(lang);
  return new InlineKeyboard()
    .text(msgs.notify_morning as string, `${CB.NOTIFY}:morning`)
    .text(msgs.notify_reminders as string, `${CB.NOTIFY}:reminders`)
    .row()
    .text(msgs.notify_evening as string, `${CB.NOTIFY}:evening`)
    .text(msgs.notify_quiet as string, `${CB.NOTIFY}:quiet`)
    .row()
    .text(lang === 'ru' ? '🔙 Назад' : '🔙 Back', 'stg:back');
}

export function notifyMorningKeyboard(enabled: boolean, lang: 'en' | 'ru' = 'en'): InlineKeyboard {
  const kb = new InlineKeyboard();
  kb.text(
    enabled ? (lang === 'ru' ? '❌ Выключить' : '❌ Disable') : lang === 'ru' ? '✅ Включить' : '✅ Enable',
    `${CB.NOTIFY}:morning:toggle`,
  );
  kb.text(lang === 'ru' ? '🕐 Изменить время' : '🕐 Change Time', `${CB.NOTIFY}:morning:time`);
  kb.row();
  kb.text(lang === 'ru' ? '← Назад' : '← Back', `${CB.NOTIFY}:menu`);
  return kb;
}

export function notifyHourPickerKeyboard(section: string, lang: 'en' | 'ru' = 'en'): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (let h = 5; h <= 12; h++) {
    kb.text(String(h).padStart(2, '0'), `${CB.NOTIFY}:${section}:hour:${String(h).padStart(2, '0')}`);
    if ((h - 4) % 4 === 0) kb.row();
  }
  for (let h = 13; h <= 23; h++) {
    kb.text(String(h).padStart(2, '0'), `${CB.NOTIFY}:${section}:hour:${String(h).padStart(2, '0')}`);
    if ((h - 12) % 4 === 0) kb.row();
  }
  kb.text(lang === 'ru' ? '← Назад' : '← Back', `${CB.NOTIFY}:${section}`);
  return kb;
}

export function notifyMinutePickerKeyboard(section: string, hour: string, lang: 'en' | 'ru' = 'en'): InlineKeyboard {
  return new InlineKeyboard()
    .text(':00', `${CB.NOTIFY}:${section}:minute:${hour}:00`)
    .text(':15', `${CB.NOTIFY}:${section}:minute:${hour}:15`)
    .text(':30', `${CB.NOTIFY}:${section}:minute:${hour}:30`)
    .text(':45', `${CB.NOTIFY}:${section}:minute:${hour}:45`)
    .row()
    .text(lang === 'ru' ? '← Назад' : '← Back', `${CB.NOTIFY}:${section}:time`);
}

export function notifyReminderIntervalsKeyboard(activeIntervals: number[], lang: 'en' | 'ru' = 'en'): InlineKeyboard {
  const ALL = [0, 5, 15, 30, 60, 1440];
  const labels: Record<number, string> =
    lang === 'ru'
      ? { 0: 'в начале', 5: '5мин', 15: '15мин', 30: '30мин', 60: '1ч', 1440: '1день' }
      : { 0: 'at start', 5: '5min', 15: '15min', 30: '30min', 60: '1hr', 1440: '1day' };
  const kb = new InlineKeyboard();
  for (let i = 0; i < ALL.length; i++) {
    const m = ALL[i]!;
    const active = activeIntervals.includes(m);
    kb.text(`${labels[m]} ${active ? '✅' : '❌'}`, `${CB.NOTIFY}:reminders:toggle:${m}`);
    if ((i + 1) % 3 === 0) kb.row();
  }
  kb.row();
  kb.text(lang === 'ru' ? '← Назад' : '← Back', `${CB.NOTIFY}:menu`);
  return kb;
}

export function notifyEveningKeyboard(enabled: boolean, lang: 'en' | 'ru' = 'en'): InlineKeyboard {
  const kb = new InlineKeyboard();
  kb.text(
    enabled ? (lang === 'ru' ? '❌ Выключить' : '❌ Disable') : lang === 'ru' ? '✅ Включить' : '✅ Enable',
    `${CB.NOTIFY}:evening:toggle`,
  );
  kb.text(lang === 'ru' ? '🕐 Изменить время' : '🕐 Change Time', `${CB.NOTIFY}:evening:time`);
  kb.row();
  kb.text(lang === 'ru' ? '← Назад' : '← Back', `${CB.NOTIFY}:menu`);
  return kb;
}

export function notifyQuietKeyboard(enabled: boolean, lang: 'en' | 'ru' = 'en'): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (enabled) {
    kb.text(lang === 'ru' ? '❌ Выключить' : '❌ Disable', `${CB.NOTIFY}:quiet:toggle`);
    kb.row();
    kb.text(lang === 'ru' ? '🕐 Изменить начало' : '🕐 Change Start', `${CB.NOTIFY}:quiet:start`);
    kb.text(lang === 'ru' ? '🕐 Изменить конец' : '🕐 Change End', `${CB.NOTIFY}:quiet:end`);
  } else {
    kb.text(lang === 'ru' ? '✅ Включить' : '✅ Enable', `${CB.NOTIFY}:quiet:toggle`);
  }
  kb.row();
  kb.text(lang === 'ru' ? '← Назад' : '← Back', `${CB.NOTIFY}:menu`);
  return kb;
}

// ── Invite keyboards ──

export function inviteContactPickerKeyboard(contacts: Contact[], eventId: number, lang: 'en' | 'ru'): InlineKeyboard {
  const kb = new InlineKeyboard();
  const withId = contacts.filter((c) => c.telegram_id !== null);
  for (const c of withId) {
    const name = c.preferred_name ?? c.name;
    const label = c.username ? `${name} @${c.username}` : name;
    kb.text(label.slice(0, 40), `${CB.INVITE_CONTACT}:${eventId}:${c.telegram_id}`).row();
  }
  kb.text(lang === 'ru' ? '👤 Другой пользователь' : '👤 Other user', `${CB.INVITE_CONTACT}:${eventId}:picker`).row();
  kb.text(lang === 'ru' ? '👥 Групповой чат' : '👥 Group chat', `${CB.INVITE_CONTACT}:${eventId}:chat`).row();
  kb.text(lang === 'ru' ? '❌ Отмена' : '❌ Cancel', `${CB.INVITE_CONTACT}:cancel`);
  return kb;
}

// ── Remove keyboard helper ──
export interface RemoveKeyboardParams {
  reply_markup: { remove_keyboard: true };
}

export function removeKeyboard(): RemoveKeyboardParams {
  return { reply_markup: { remove_keyboard: true } };
}

/**
 * Remove the chat's reply keyboard without leaving a message behind. Telegram drops a reply keyboard
 * only through a message carrying ReplyKeyboardRemove, and such a message can never be edited — so
 * send a throwaway one and delete it right away. A failed delete is logged (sanitized: a GramIO
 * error carries the request payload), not thrown.
 */
export async function clearReplyKeyboard(
  send: (text: string, params: RemoveKeyboardParams) => Promise<{ delete(): Promise<unknown> }>,
): Promise<void> {
  const tempMsg = await send('.', removeKeyboard());
  tempMsg.delete().catch((err: unknown) => {
    botLogger.warn({ err: describeDeliveryError(err) }, 'Failed to delete temp remove-keyboard message');
  });
}

export function sceneHelpKeyboard(lang: string): InlineKeyboard {
  return new InlineKeyboard().text(t(lang as 'en' | 'ru').scene_help_btn, CB.SCENE_HELP);
}
