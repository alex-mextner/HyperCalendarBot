import { eventDetailsCSS, renderEventDetails } from './event-details.ts';
import { escapeHtml, formatTime } from './helpers.ts';
import { getLabels } from './labels.ts';
import { sharedCSS } from './shared-css.ts';
import type { MiniEvent, TemplateRenderer, WeeklyOverviewData } from './types.ts';

function renderEvent(ev: MiniEvent, continuationLabel: string, locale: string): string {
  const bg = `${ev.color}18`;
  const classes = ['event-pill', ev.isPast ? 'event-pill--past' : '', ev.isHighlighted ? 'event-pill--highlighted' : '']
    .filter(Boolean)
    .join(' ');
  const timeStr = ev.isAllDay ? '' : ev.continuesFromPreviousDay ? continuationLabel : formatTime(ev.startMinutes);
  const timeHtml = timeStr ? `<div class="event-pill__time">${escapeHtml(timeStr)}</div>` : '';
  return `<div class="${classes}" style="--event-background:${bg};--event-color:${ev.color};">
    <div class="event-pill__inner">${timeHtml}<div class="event-pill__title">${escapeHtml(ev.title)}</div></div>
    ${renderEventDetails(ev, locale)}
  </div>`;
}

function renderDayColumn(
  day: WeeklyOverviewData['days'][number],
  isToday: boolean,
  continuationLabel: string,
  locale: string,
): string {
  const columnClass = ['day-column', day.isWeekend ? 'day-column--weekend' : '', day.isPast ? 'day-column--past' : '']
    .filter(Boolean)
    .join(' ');

  const numberHtml = isToday
    ? `<div class="day-column__number"><span class="today-highlight">${day.dayNumber}</span></div>`
    : `<div class="day-column__number">${day.dayNumber}</div>`;

  const weatherHtml =
    day.weatherEmoji && day.weatherTemp
      ? `<div class="day-column__weather">${day.weatherEmoji} ${escapeHtml(day.weatherTemp)}</div>`
      : '';

  const eventsHtml =
    day.events.length > 0
      ? day.events.map((event) => renderEvent(event, continuationLabel, locale)).join('')
      : `<div class="day-column__empty"></div>`;

  return `
    <div class="${columnClass}">
      <div class="day-column__name">${escapeHtml(day.dayName)}</div>
      ${numberHtml}
      ${weatherHtml}
      <div class="day-column__events">${eventsHtml}</div>
    </div>`;
}

function css(data: WeeklyOverviewData): string {
  const t = data.theme;
  const maxEvents = Math.max(0, ...data.days.map((day) => day.events.length));
  const columnHeight = Math.max(650, 136 + maxEvents * 104 + Math.max(0, maxEvents - 1) * 4);
  const mutedText = `color-mix(in srgb, ${t.textPrimary} 20%, ${t.textSecondary})`;
  return `
    ${sharedCSS({ bg: t.bg, textPrimary: t.textPrimary })}

    .week-header {
      margin-bottom: 24px;
    }
    .week-header__label {
      font-size: 36px;
      font-weight: 700;
    }
    .week-grid {
      display: grid;
      grid-template-columns: repeat(7, 1fr);
      gap: 8px;
    }
    .day-column {
      background: ${t.cardBg};
      border-radius: 14px;
      padding: 12px 8px;
      display: flex;
      flex-direction: column;
      height: ${columnHeight}px;
      min-height: 650px;
      min-width: 0;
    }
    .day-column--weekend {
      background: ${t.border}15;
    }
    .day-column--past {
      background: ${t.border}40;
    }
    .day-column--past .day-column__name,
    .day-column--past .day-column__number,
    .day-column--past .day-column__weather {
      color: ${mutedText};
    }
    .day-column__name {
      font-size: 13px;
      color: ${t.textSecondary};
      text-align: center;
      margin-bottom: 4px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .day-column__number {
      font-size: 22px;
      font-weight: 700;
      text-align: center;
      margin-bottom: 4px;
      display: flex;
      justify-content: center;
    }
    .day-column__weather {
      font-size: 12px;
      text-align: center;
      color: ${t.textSecondary};
      margin-bottom: 10px;
    }
    .today-highlight {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 36px;
      height: 36px;
      border-radius: 50%;
      background: #EF4444;
      color: #FFFFFF;
    }
    .day-column__events {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .day-column__empty {
      flex: 1;
    }
    .event-pill {
      --event-details-color: ${t.textPrimary};
      container-name: weekly-event;
      container-type: size;
      background: var(--event-background);
      border-left: 3px solid var(--event-color);
      color: var(--event-color);
      border-radius: 6px;
      padding: 5px 6px;
      font-size: 14px;
      line-height: 1.3;
      display: flex;
      flex-direction: column;
      flex: 1 1 0;
      gap: 4px;
      min-height: 96px;
      max-height: 340px;
      overflow: hidden;
    }
    .event-pill__inner { flex-shrink: 0; min-width: 0; }
    .event-pill--past {
      --event-details-color: ${mutedText};
      background: ${t.border}33;
      border-left-color: ${t.border};
      color: ${mutedText};
    }
    .event-pill--past .event-pill__time {
      opacity: 1;
    }
    .event-pill--highlighted {
      margin: 2px 0;
      outline: 2px solid ${t.accent};
      outline-offset: 1px;
    }
    .event-pill__time {
      font-weight: 600;
      font-size: 12px;
      opacity: 0.8;
      margin-bottom: 2px;
    }
    .event-pill__title {
      font-weight: 600;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      overflow-wrap: break-word;
    }
    @container weekly-event (min-height: 180px) {
      .event-pill__title { -webkit-line-clamp: 4; }
    }
    @container weekly-event (min-height: 280px) {
      .event-pill__title { -webkit-line-clamp: 6; }
    }
    .footer {
      margin-top: 24px;
      text-align: right;
      font-size: 14px;
      color: ${t.textSecondary};
      opacity: 0.6;
    }
  `;
}

function render(data: WeeklyOverviewData): string {
  const continuationLabel = getLabels(data.locale).continued;
  const columnsHtml = data.days
    .map((day, i) => renderDayColumn(day, i === data.todayIndex, continuationLabel, data.locale))
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>${css(data)}${eventDetailsCSS}</style>
</head>
<body>
<div id="__root">
  <div class="week-header">
    <div class="week-header__label">${escapeHtml(data.weekLabel)}</div>
  </div>
  <div class="week-grid">
    ${columnsHtml}
  </div>
  <div class="footer">HyperCalendar</div>
</div>
</body>
</html>`;
}

export const weeklyOverviewTemplate: TemplateRenderer<WeeklyOverviewData> = { render };
