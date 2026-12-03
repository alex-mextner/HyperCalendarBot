import { TZDate } from '@date-fns/tz';
import { rrulestr } from 'rrule';
import type { CalendarEvent } from '../../database/types.ts';

const DST_PAD_MS = 3 * 60 * 60_000;
const LEGACY_SEARCH_MS = 2 * 24 * 60 * 60_000;

/** The current expander cannot prove distinct intraday slots; never collapse them during an upgrade. */
export function hasIntradaySelectors(rule: string): boolean {
  const normalized = rule.toUpperCase();
  const line = normalized.split('\n').find((part) => part.startsWith('RRULE:')) ?? normalized;
  return line
    .replace(/^RRULE:/, '')
    .split(';')
    .some(
      (part) =>
        part.startsWith('BYHOUR=') ||
        part.startsWith('BYMINUTE=') ||
        part.startsWith('BYSECOND=') ||
        ['FREQ=HOURLY', 'FREQ=MINUTELY', 'FREQ=SECONDLY'].includes(part),
    );
}

function rawDates(template: CalendarEvent, from: Date, through: Date): Date[] {
  if (!template.recurrence_rule) return [];
  const line =
    template.recurrence_rule.split('\n').find((part) => part.startsWith('RRULE:')) ?? template.recurrence_rule;
  const start = new Date(template.start_at)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  return rrulestr(`DTSTART:${start}\n${line}`).between(from, through, true);
}

function localTime(template: CalendarEvent): { h: number; m: number; s: number } {
  const local = new TZDate(new Date(template.start_at), template.timezone);
  return { h: local.getHours(), m: local.getMinutes(), s: local.getSeconds() };
}

/** The existing expander's calendar-component DST conversion, shared with identity proof. */
function currentInstant(template: CalendarEvent, raw: Date): Date {
  if (template.all_day || !template.timezone) return raw;
  const date = new TZDate(raw, template.timezone);
  const { h, m, s } = localTime(template);
  return new Date(
    new TZDate(date.getFullYear(), date.getMonth(), date.getDate(), h, m, s, 0, template.timezone).getTime(),
  );
}

/** The exact former UTC-midnight/setHours encoding; used only to recognize historical stored identities. */
function formerInstant(template: CalendarEvent, raw: Date): Date {
  if (template.all_day || !template.timezone) return raw;
  const date = new TZDate(raw, template.timezone);
  const { h, m, s } = localTime(template);
  const local = new TZDate(new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())), template.timezone);
  local.setHours(h, m, s, 0);
  return new Date(local.getTime());
}

/** Keeps the existing UTC rule, ±3h DST padding, adjustment and inclusive range semantics. */
export function expandOccurrenceTimes(template: CalendarEvent, from: string, through: string): Date[] {
  const start = Date.parse(from);
  const end = Date.parse(through);
  const pad = !template.all_day && template.timezone ? DST_PAD_MS : 0;
  return rawDates(template, new Date(start - pad), new Date(end + pad))
    .map((raw) => currentInstant(template, raw))
    .filter((instant) => instant.getTime() >= start && instant.getTime() <= end);
}

/** The search window bounds enumeration, but only exact old encodings can establish an alias. */
export function historicalOccurrenceSlots(template: CalendarEvent, around: string) {
  const instant = Date.parse(around);
  return rawDates(template, new Date(instant - LEGACY_SEARCH_MS), new Date(instant + LEGACY_SEARCH_MS)).map((raw) => ({
    canonical: currentInstant(template, raw).toISOString(),
    aliases: [...new Set([raw.toISOString(), formerInstant(template, raw).toISOString()])],
  }));
}

/** Preserve evidence for unsent old reminder keys after migration canonicalizes a child. */
export function legacyOccurrenceAliases(template: CalendarEvent, canonical: string): string[] {
  const instant = new Date(canonical).toISOString();
  const slots = historicalOccurrenceSlots(template, instant).filter((slot) => slot.canonical === instant);
  const slot = slots[0];
  if (slots.length !== 1 || !slot) return [];
  return slot.aliases.filter(
    (alias) => alias !== instant && expandOccurrenceTimes(template, alias, alias).length === 0,
  );
}
