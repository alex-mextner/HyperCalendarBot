import type { EventDisplayMetadata, InvitationStatus } from '../../database/types.ts';

interface EventDetailsInput {
  location?: string;
  description?: string;
  displayMetadata?: EventDisplayMetadata;
}

type DetailKind = 'invitation' | 'location' | 'description';
type InvitationCount = { status: InvitationStatus; count: number };

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const STATUS_ICONS: Record<InvitationStatus, string> = {
  accepted: '✅',
  pending: '⏳',
  declined: '❌',
  maybe: '❔',
  cancelled: '🚫',
  expired: '⌛',
};

const LABELS = {
  ru: {
    invitation: 'Приглашённые',
    personalStatus: 'Ваш статус',
    personalStatuses: {
      accepted: 'Принято',
      pending: 'Ожидает ответа',
      declined: 'Отклонено',
      maybe: 'Возможно',
      cancelled: 'Отменено',
      expired: 'Истекло',
    },
    location: 'Место',
    description: 'Описание',
    statuses: {
      accepted: 'Приняли',
      pending: 'Ожидают ответа',
      declined: 'Отказались',
      maybe: 'Возможно',
      cancelled: 'Отменены',
      expired: 'Истекли',
    },
  },
  en: {
    invitation: 'Invitees',
    personalStatus: 'Your status',
    personalStatuses: {
      accepted: 'Accepted',
      pending: 'Pending',
      declined: 'Declined',
      maybe: 'Maybe',
      cancelled: 'Cancelled',
      expired: 'Expired',
    },
    location: 'Location',
    description: 'Description',
    statuses: {
      accepted: 'Accepted',
      pending: 'Pending',
      declined: 'Declined',
      maybe: 'Maybe',
      cancelled: 'Cancelled',
      expired: 'Expired',
    },
  },
};

function escapeText(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ESCAPES[character] ?? character);
}

function cleanText(value: string | undefined): string {
  return value?.trim() ?? '';
}

function invitationCounts(metadata: EventDisplayMetadata | undefined): InvitationCount[] | undefined {
  const summary = metadata?.invitationSummary;
  if (!Array.isArray(summary)) return undefined;
  return summary.filter((entry) => STATUS_ICONS[entry.status] && Number.isSafeInteger(entry.count) && entry.count > 0);
}

function details(event: EventDetailsInput, locale: string) {
  const labels = locale.toLowerCase().startsWith('ru') ? LABELS.ru : LABELS.en;
  const summary = invitationCounts(event.displayMetadata);
  const selfOnly = event.displayMetadata?.invitationSummaryScope === 'self';
  const legacyText = cleanText(event.displayMetadata?.invitationStatus);
  let invitation = legacyText;
  if (summary !== undefined) {
    invitation = summary.length
      ? legacyText ||
        summary
          .map((entry) =>
            selfOnly
              ? `${labels.personalStatus}: ${labels.personalStatuses[entry.status]}`
              : `${labels.statuses[entry.status]}: ${entry.count}`,
          )
          .join(' · ')
      : '';
  }
  return {
    labels,
    summary,
    selfOnly,
    invitation,
    location: cleanText(event.location),
    description: cleanText(event.description),
  };
}

function chip(icon: string, label: string, count?: number): string {
  const amount = count === undefined ? '' : String(count);
  const number = amount ? `<span class="event-card-chip__count" data-digits="${amount.length}">${amount}</span>` : '';
  return `<span class="event-card-chip" title="${escapeText(label)}" aria-label="${escapeText(label)}"><span class="event-card-chip__icon" aria-hidden="true">${icon}</span>${number}</span>`;
}

function invitationIndicators(info: ReturnType<typeof details>): string[] {
  if (info.summary === undefined) return info.invitation ? [chip('✉️', info.invitation)] : [];
  if (!info.summary.length) return [];
  if (info.selfOnly) return info.summary.map((entry) => chip(STATUS_ICONS[entry.status], info.invitation));
  const total = info.summary.reduce((sum, entry) => sum + entry.count, 0);
  const safeTotal = Number.isSafeInteger(total) ? total : undefined;
  const totalLabel = safeTotal === undefined ? info.labels.invitation : `${info.labels.invitation}: ${safeTotal}`;
  return [
    chip('👥', totalLabel, safeTotal),
    ...info.summary.map((entry) =>
      chip(STATUS_ICONS[entry.status], `${info.labels.statuses[entry.status]}: ${entry.count}`, entry.count),
    ),
  ];
}

function indicators(info: ReturnType<typeof details>): string {
  const chips = invitationIndicators(info);
  if (info.location) chips.push(chip('📍', `${info.labels.location}: ${info.location}`));
  if (info.description) chips.push(chip('📝', `${info.labels.description}: ${info.description}`));
  return chips.length ? `<span class="event-card-indicators">${chips.join('')}</span>` : '';
}

function lineBudget(
  kind: DetailKind,
  fields: number,
  hasDescription: boolean,
): readonly [number, number, number, number] {
  if (fields === 1) return [3, 6, 10, 14];
  if (fields === 3) {
    if (kind === 'description') return [1, 3, 6, 9];
    return kind === 'invitation' ? [1, 2, 2, 3] : [1, 1, 2, 2];
  }
  if (kind === 'description') return [2, 4, 7, 10];
  if (kind === 'invitation') return hasDescription ? [1, 2, 3, 4] : [2, 4, 7, 10];
  return [1, 2, 3, 4];
}

export function renderEventIndicators(event: EventDetailsInput, locale: string): string {
  return indicators(details(event, locale));
}

export function renderEventDetails(event: EventDetailsInput, locale: string): string {
  const info = details(event, locale);
  const rows: { kind: DetailKind; text: string }[] = [];
  if (info.invitation) rows.push({ kind: 'invitation', text: info.invitation });
  if (info.location) rows.push({ kind: 'location', text: info.location });
  if (info.description) rows.push({ kind: 'description', text: info.description });
  if (!rows.length) return '';
  const text = rows
    .map((row) => {
      const [medium, rich, large, roomy] = lineBudget(row.kind, rows.length, Boolean(info.description));
      return `<div class="event-card-details__row event-card-details__row--${row.kind}" style="--event-detail-lines:${medium};--event-detail-rich-lines:${rich};--event-detail-large-lines:${large};--event-detail-roomy-lines:${roomy}" title="${escapeText(row.text)}">${escapeText(row.text)}</div>`;
    })
    .join('');
  return `<div class="event-card-details"><div class="event-card-details__compact">${indicators(info)}</div><div class="event-card-details__text">${text}</div></div>`;
}

const countWidthCSS = Array.from({ length: 16 }, (_, index) => {
  const digits = index + 1;
  return `@container event-card-details (max-width:${22 + digits * 9}px){.event-card-chip__count[data-digits="${digits}"]{display:none}}`;
}).join('\n');

const indicatorRowsCSS = Array.from({ length: 8 }, (_, index) => {
  const height = (index + 2) * 20;
  return `@container event-card-details (min-height:${height}px){.event-card-details__compact .event-card-indicators{height:${height}px;max-height:${height}px}}`;
}).join('\n');

export const eventDetailsCSS = `
.event-card-details {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  color: var(--event-details-color, inherit);
  container-name: event-card-details;
  container-type: size;
}
.event-card-details__compact,
.event-card-details__text {
  display: none;
  min-width: 0;
  overflow: hidden;
}
.event-card-indicators {
  display: flex;
  flex-wrap: wrap;
  align-content: flex-start;
  align-items: center;
  column-gap: 4px;
  row-gap: 0;
  min-width: 0;
  max-width: 100%;
  height: 20px;
  max-height: 20px;
  line-height: 20px;
  overflow: hidden;
  color: var(--event-details-color, inherit);
}
.event-card-chip {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 2px;
  height: 20px;
  line-height: 20px;
  white-space: nowrap;
  color: inherit;
}
.event-card-chip__icon {
  display: inline-flex;
  flex: 0 0 16px;
  justify-content: center;
  width: 16px;
  font-size: 16px;
  line-height: 20px;
}
.event-card-chip__count {
  font-size: 14px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
}
.event-card-details__text {
  flex-direction: column;
  gap: 2px;
  color: inherit;
  font-size: 14px;
  line-height: 18px;
}
.event-card-details__row {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: var(--event-detail-lines, 1);
  flex: 0 0 auto;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  overflow-wrap: anywhere;
  word-break: break-word;
  white-space: normal;
  color: inherit;
}
@container event-card-details (max-width: 19px) {
  .event-card-indicators { display: none; }
}
@container event-card-details (min-height: 20px) and (min-width: 20px) {
  .event-card-details__compact { display: block; }
}
@container event-card-details (min-height: 60px) and (min-width: 100px) {
  .event-card-details__compact { display: none; }
  .event-card-details__text { display: flex; }
}
@container event-card-details (min-height: 114px) and (min-width: 100px) {
  .event-card-details__row { -webkit-line-clamp: var(--event-detail-rich-lines, 3); }
}
@container event-card-details (min-height: 186px) and (min-width: 100px) {
  .event-card-details__row { -webkit-line-clamp: var(--event-detail-large-lines, 6); }
}
@container event-card-details (min-height: 258px) and (min-width: 100px) {
  .event-card-details__row { -webkit-line-clamp: var(--event-detail-roomy-lines, 9); }
}
${countWidthCSS}
${indicatorRowsCSS}
`;
