import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type {
  OccurrencePushAttempt,
  OccurrencePushIdentity,
} from '../../database/repositories/google-sync.repository.ts';
import { jsonCodec } from '../../utils/json-codec.ts';
import type { GoogleEvent } from './event-mapper.ts';

const timeSchema = z.union([
  z.object({ date: z.string() }),
  z.object({ instant: z.string(), timeZone: z.string().nullable() }),
  z.null(),
]);
const remindersSchema = z.union([
  z.object({ useDefault: z.literal(true) }),
  z.object({ useDefault: z.literal(false), overrides: z.array(z.string()) }),
]);
const contentSchema = z.object({
  status: z.string(),
  summary: z.string(),
  description: z.string(),
  location: z.string(),
  start: timeSchema,
  end: timeSchema,
  reminders: remindersSchema,
});
type OccurrenceContent = z.infer<typeof contentSchema>;
const contentCodec = jsonCodec(contentSchema);

/** Normalize offsets and absent nullable text; only fields this occurrence sync writes or imports. */
function normalizedTime(value: GoogleEvent['start']): OccurrenceContent['start'] {
  if (value?.date) return { date: value.date };
  if (!value?.dateTime) return null;
  const instant = Date.parse(value.dateTime);
  return {
    instant: Number.isFinite(instant) ? new Date(instant).toISOString() : value.dateTime,
    timeZone: value.timeZone ?? null,
  };
}

function normalizedReminders(value: GoogleEvent['reminders']): OccurrenceContent['reminders'] {
  if (!value || value.useDefault !== false) return { useDefault: true };
  const overrides = (value.overrides ?? []).map((item) => `${item.method ?? ''}:${item.minutes ?? ''}`).sort();
  return { useDefault: false, overrides };
}

function content(event: GoogleEvent): OccurrenceContent {
  return {
    status: event.status ?? 'confirmed',
    summary: event.summary ?? '',
    description: event.description ?? '',
    location: event.location ?? '',
    start: normalizedTime(event.start),
    end: normalizedTime(event.end),
    reminders: normalizedReminders(event.reminders),
  };
}

export function occurrenceContentSnapshot(event: GoogleEvent): string {
  return JSON.stringify(content(event));
}

/** Preserve absent fields: cancellation responses are allowed to contain only the native identity. */
function cancelledContent(
  expected: OccurrenceContent,
  actual: OccurrenceContent,
  event: GoogleEvent,
): OccurrenceContent {
  return {
    status: actual.status,
    summary: event.summary ? actual.summary : expected.summary,
    description: event.description ? actual.description : expected.description,
    location: event.location ? actual.location : expected.location,
    start: event.start?.date || event.start?.dateTime ? actual.start : expected.start,
    end: event.end?.date || event.end?.dateTime ? actual.end : expected.end,
    reminders:
      typeof event.reminders?.useDefault === 'boolean' || event.reminders?.overrides
        ? actual.reminders
        : expected.reminders,
  };
}

/** Invalid durable evidence stops the pull transaction instead of authorizing an overwrite or token advance. */
export function matchesOccurrenceContent(snapshot: string, event: GoogleEvent): boolean {
  const parsed = contentCodec.safeParse(snapshot);
  if (!parsed.success) throw new Error('Stored occurrence push content is invalid');
  const expected = parsed.data;
  const actual = content(event);
  const comparable = event.status === 'cancelled' ? cancelledContent(expected, actual, event) : actual;
  return JSON.stringify(expected) === JSON.stringify(comparable);
}

/** Private metadata is signed locally; inherited or forged markers cannot prove ownership. */
const FINGERPRINT = 'hypercalendarbot_occurrence_fingerprint';
// Google truncates property values above 1024 characters; full native IDs stay in the signed input only.
const fingerprintSchema = z
  .object({
    version: z.literal(1),
    attempt_id: z.string().uuid(),
    signature: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
type Fingerprint = z.infer<typeof fingerprintSchema>;
const fingerprintCodec = jsonCodec(fingerprintSchema);

function signature(
  identity: OccurrencePushIdentity,
  attemptId: string,
  event: GoogleEvent,
  signingKey: string,
): string {
  if (!/^[0-9a-f]{64}$/.test(signingKey)) throw new Error('Stored occurrence signing key is invalid');
  const signed = {
    version: 1,
    user_id: identity.user_id,
    event_id: identity.event_id,
    parent_event_id: identity.parent_event_id,
    google_calendar_id: identity.google_calendar_id,
    google_event_id: identity.google_event_id,
    google_series_id: identity.google_series_id,
    original_start_at: identity.original_start_at,
    attempt_id: attemptId,
  };
  return createHmac('sha256', Buffer.from(signingKey, 'hex'))
    .update(JSON.stringify({ identity: signed, content: content(event) }))
    .digest('hex');
}

export function withOccurrenceFingerprint(event: GoogleEvent, attempt: OccurrencePushAttempt): GoogleEvent {
  const marker: Fingerprint = {
    version: 1,
    attempt_id: attempt.attempt_id,
    signature: signature(attempt, attempt.attempt_id, event, attempt.signing_key),
  };
  return {
    ...event,
    extendedProperties: {
      ...event.extendedProperties,
      private: { ...event.extendedProperties?.private, [FINGERPRINT]: JSON.stringify(marker) },
    },
  };
}

export function readOccurrenceFingerprint(event: GoogleEvent): Fingerprint | null {
  const parsed = fingerprintCodec.safeParse(event.extendedProperties?.private?.[FINGERPRINT]);
  return parsed.success ? parsed.data : null;
}

export function matchesOccurrenceFingerprint(
  event: GoogleEvent,
  marker: Fingerprint,
  attempt: OccurrencePushAttempt,
): boolean {
  return timingSafeEqual(
    Buffer.from(marker.signature, 'hex'),
    Buffer.from(signature(attempt, marker.attempt_id, event, attempt.signing_key), 'hex'),
  );
}
