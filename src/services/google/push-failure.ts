import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { type Lang, t } from '../../config/constants.ts';
import type { EventRepository } from '../../database/repositories/event.repository.ts';
import type { GoogleSyncRepository } from '../../database/repositories/google-sync.repository.ts';
import type { ParticipantGoogleSyncRepository } from '../../database/repositories/participant-google-sync.repository.ts';
import type { CalendarEvent, SyncStatus } from '../../database/types.ts';
import { jsonCodec } from '../../utils/json-codec.ts';
import { syncLogger } from '../../utils/logger.ts';
import { localToGoogle } from './event-mapper.ts';
import { isUnsettledPush } from './google-copy-policy.ts';
import type { GoogleSyncJobData } from './sync-queue.ts';

const PushPayloadSchema = z.object({
  type: z.enum(['push-event', 'push-participant-event']),
  userId: z.number().int().positive(),
  eventId: z.number().int().positive(),
  action: z.enum(['create', 'update', 'delete']),
  calendarId: z.string().optional(),
  googleEventId: z.string().optional(),
});

export const PushFailureReceiptCodec = jsonCodec(
  z.object({
    kind: z.literal('push_failed'),
    version: z.literal(1),
    jobId: z.string(),
    attempts: z.number().int().positive(),
    code: z.number().optional(),
    payload: PushPayloadSchema,
    fingerprint: z.string(),
    superseded: z.boolean(),
    resolvedAt: z.string().optional(),
  }),
);
export type PushFailureReceipt = z.infer<typeof PushFailureReceiptCodec>;

export interface PushAttempt {
  payload: z.infer<typeof PushPayloadSchema>;
  fingerprint: string;
  status: SyncStatus | null;
  eventExists: boolean;
  failureLogId?: number;
}

interface PushFailureDeps {
  db: Database;
  eventRepo: EventRepository;
  syncRepo: GoogleSyncRepository;
  participantSyncRepo?: ParticipantGoogleSyncRepository;
  sendMessage: (userId: number, text: string) => Promise<void>;
  getUserLang?: (userId: number) => Lang;
}

type PushLink = Pick<CalendarEvent, 'google_event_id' | 'google_calendar_id' | 'google_etag' | 'sync_status'>;
type PushPayload = z.infer<typeof PushPayloadSchema>;

function pushTarget(payload: PushPayload, link: PushLink | null | undefined): PushPayload {
  const directDelete = payload.type === 'push-event' && payload.action === 'delete' && payload.googleEventId;
  const googleId = directDelete ? payload.googleEventId : (link?.google_event_id ?? payload.googleEventId);
  const calendarId = directDelete
    ? (payload.calendarId ?? 'primary')
    : (link?.google_calendar_id ?? payload.calendarId ?? 'primary');
  return { ...payload, calendarId, ...(googleId ? { googleEventId: googleId } : {}) };
}

function targetFingerprint(
  payload: PushPayload,
  event: Parameters<typeof localToGoogle>[0] | null,
  link: PushLink | null | undefined,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        payload,
        event: event ? localToGoogle(event) : null,
        // Link identity and acknowledgement are part of the snapshot, not the second-precision updated_at.
        link: {
          id: link?.google_event_id ?? null,
          calendarId: link?.google_calendar_id ?? null,
          etag: link?.google_etag ?? null,
        },
      }),
    )
    .digest('hex');
}

/** A repair of an old receipt must never replace a newer target. */
export class StalePushRetryError extends UnrecoverableError {}

/** The failed job stays bounded; its unresolved target also survives Redis job retention in SQLite. */
export class GooglePushFailures {
  constructor(private deps: PushFailureDeps) {}

  capture(data: GoogleSyncJobData): PushAttempt | null {
    const parsed = PushPayloadSchema.safeParse(data);
    if (!parsed.success) return null;
    const payload = parsed.data;
    const owner = payload.type === 'push-event';
    const ownerEvent = owner ? this.deps.eventRepo.findById(payload.eventId, payload.userId) : null;
    const event = owner ? ownerEvent : this.deps.eventRepo.findByIdUnfiltered(payload.eventId);
    const copy = owner ? null : this.deps.participantSyncRepo?.getByUserAndEvent(payload.userId, payload.eventId);
    const link = owner ? ownerEvent : copy;
    const target = pushTarget(payload, link);
    return {
      payload: target,
      fingerprint: targetFingerprint(target, event, link),
      status: link?.sync_status ?? null,
      eventExists: !!event,
      failureLogId: data.failureLogId,
    };
  }

  /** Called after auth and immediately before the integration reads the same row. */
  begin(data: GoogleSyncJobData): PushAttempt | null {
    const attempt = this.capture(data);
    if (data.failureLogId === undefined && attempt?.status !== 'push_failed') return attempt;
    return this.deps.db
      .transaction(() => {
        const current = this.capture(data);
        if (data.failureLogId !== undefined) this.assertRetryCurrent(data.failureLogId, current);
        if (current?.status === 'push_failed' && current.payload.action !== 'delete') {
          this.setStatus(current, 'pending_push');
          current.status = 'pending_push';
        }
        return current;
      })
      .immediate();
  }

  assertRetryCurrent(receiptId: number, attempt: PushAttempt | null): PushFailureReceipt {
    const row = this.deps.syncRepo.getLogById(receiptId);
    const parsed = PushFailureReceiptCodec.safeParse(row?.details);
    if (
      !parsed.success ||
      parsed.data.superseded ||
      parsed.data.resolvedAt ||
      !attempt ||
      parsed.data.fingerprint !== attempt.fingerprint
    ) {
      throw new StalePushRetryError(
        'Google push failure is resolved, superseded, or does not match the current target',
      );
    }
    return parsed.data;
  }

  private setStatus(attempt: PushAttempt, status: SyncStatus): void {
    const { payload } = attempt;
    if (payload.type === 'push-event') this.deps.eventRepo.updateSyncFields(payload.eventId, { sync_status: status });
    else this.deps.participantSyncRepo?.updateSyncFields(payload.userId, payload.eventId, { sync_status: status });
  }

  async record(
    attempt: PushAttempt | null,
    jobId: string | undefined,
    attempts: number,
    error: unknown,
  ): Promise<void> {
    if (!attempt || !jobId) return;
    const { payload } = attempt;
    const notice = this.deps.db
      .transaction(() => {
        const current = this.capture(payload);
        const applicable =
          current?.fingerprint === attempt.fingerprint &&
          (payload.action === 'delete' ||
            (current.eventExists && (current.status === null || isUnsettledPush(current.status))));
        if (applicable && payload.action !== 'delete') this.setStatus(attempt, 'push_failed');
        // Manual attempts keep one unresolved receipt and one notice, but must re-enter the terminal state.
        if (attempt.failureLogId !== undefined || this.deps.syncRepo.findUnresolvedPushFailure(payload.userId, jobId))
          return false;
        const code =
          typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number'
            ? error.code
            : undefined;
        const receipt: PushFailureReceipt = {
          kind: 'push_failed',
          version: 1,
          jobId,
          attempts,
          code,
          payload,
          fingerprint: attempt.fingerprint,
          superseded: !applicable,
        };
        this.deps.syncRepo.logSync({
          user_id: payload.userId,
          event_id: payload.eventId,
          google_event_id: payload.googleEventId,
          direction: 'push',
          action: payload.action,
          details: JSON.stringify(receipt),
        });
        return applicable;
      })
      .immediate();
    if (!notice) return;
    const lang = this.deps.getUserLang?.(payload.userId) ?? 'en';
    await this.deps.sendMessage(payload.userId, t(lang).gcal_push_failed).catch((err) => {
      syncLogger.error({ err, jobId }, 'Failed to deliver terminal Google push notice');
    });
  }

  complete(data: GoogleSyncJobData): void {
    if (data.failureLogId !== undefined) this.deps.syncRepo.resolvePushFailure(data.failureLogId);
  }
}
