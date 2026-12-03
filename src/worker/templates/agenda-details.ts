// Full-size image details remain readable when agenda cells overlap or truncate.
import type { EventDisplayMetadata } from '../../database/types.ts';
import { escapeHtml } from './helpers.ts';

export const agendaDetailsCSS = `
  .agenda-details { margin-top: 28px; font-size: 18px; line-height: 1.5; }
  .agenda-details__heading { font-size: 22px; margin-bottom: 12px; }
  .agenda-details__item { padding: 12px 0; border-top: 1px solid currentColor; overflow-wrap: anywhere; white-space: pre-wrap; }
  .agenda-details__title { font-weight: 600; }
  .agenda-details__item--past { border-top-color: color-mix(in srgb, currentColor 25%, transparent); background: var(--agenda-past-background, transparent); }
  .agenda-details__item--past .agenda-details__content { color: var(--agenda-muted-color, currentColor); }
  .agenda-details__item--highlighted { margin: 10px 0; outline: 2px solid var(--agenda-highlight-color, currentColor); outline-offset: 2px; border-radius: 8px; padding: 12px; }
`;

export function renderAgendaDetails(
  events: {
    title: string;
    location?: string;
    displayMetadata?: EventDisplayMetadata;
    context?: string;
    isPast?: boolean;
    isHighlighted?: boolean;
  }[],
  locale: string,
): string {
  const items = events.filter((event) => event.location?.trim() || event.displayMetadata?.invitationStatus?.trim());
  if (!items.length) return '';
  return `<section class="agenda-details"><h2 class="agenda-details__heading">${locale === 'ru' ? 'Детали событий' : 'Event details'}</h2>${items
    .map((event) => {
      const status = event.displayMetadata?.invitationStatus;
      const classes = [
        'agenda-details__item',
        event.isPast ? 'agenda-details__item--past' : '',
        event.isHighlighted ? 'agenda-details__item--highlighted' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `<div class="${classes}"><div class="agenda-details__content"><div class="agenda-details__title">${escapeHtml(event.context ? `${event.context} · ${event.title}` : event.title)}</div>${event.location?.trim() ? `<div>📍 ${escapeHtml(event.location)}</div>` : ''}${status?.trim() ? `<div>✉️ ${escapeHtml(status)}</div>` : ''}</div></div>`;
    })
    .join('')}</section>`;
}
