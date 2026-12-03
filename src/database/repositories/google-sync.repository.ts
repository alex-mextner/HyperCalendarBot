// src/database/repositories/google-sync.repository.ts
import type { Database } from 'bun:sqlite';
import type { GoogleSyncState, SyncLogEntry } from '../types.ts';

interface LogSyncData {
  user_id: number;
  event_id?: number;
  google_event_id?: string;
  direction: 'push' | 'pull';
  action: 'create' | 'update' | 'delete' | 'conflict_resolve';
  details?: string;
}

/** The last native occurrence write attempted, retained even when its response was lost. */
export interface OccurrencePushIdentity {
  event_id: number;
  user_id: number;
  parent_event_id: number;
  google_calendar_id: string;
  google_event_id: string;
  google_series_id: string;
  original_start_at: string;
}

export interface OccurrencePushAttempt extends OccurrencePushIdentity {
  attempt_id: string;
  content_json: string;
  generation_content_json: string;
  signing_key: string;
  precondition_etag: string;
  precondition_content_json: string;
  acknowledged: 0 | 1;
  retired: 0 | 1;
  cancelled_content_json: string | null;
  cancelled_precondition_etag: string | null;
  known_content_json: string | null;
  known_etag: string | null;
  known_precondition_etag: string | null;
  remote_updated_at: string | null;
}

export class GoogleSyncRepository {
  constructor(private db: Database) {}

  recordOccurrencePushAttempt(attempt: OccurrencePushAttempt): void {
    this.db
      .prepare(`
      INSERT INTO google_occurrence_push_attempts (
        event_id, user_id, parent_event_id, google_calendar_id, google_event_id,
        google_series_id, original_start_at, attempt_id, content_json, generation_content_json, signing_key,
        precondition_etag, precondition_content_json, acknowledged, retired,
        cancelled_content_json, cancelled_precondition_etag,
        known_content_json, known_etag, known_precondition_etag, remote_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO UPDATE SET
        user_id = excluded.user_id, parent_event_id = excluded.parent_event_id,
        google_calendar_id = excluded.google_calendar_id, google_event_id = excluded.google_event_id,
        google_series_id = excluded.google_series_id, original_start_at = excluded.original_start_at,
        attempt_id = excluded.attempt_id, content_json = excluded.content_json,
        generation_content_json = excluded.generation_content_json,
        signing_key = excluded.signing_key, precondition_etag = excluded.precondition_etag,
        precondition_content_json = excluded.precondition_content_json,
        acknowledged = excluded.acknowledged, retired = excluded.retired,
        cancelled_content_json = excluded.cancelled_content_json,
        cancelled_precondition_etag = excluded.cancelled_precondition_etag,
        known_content_json = excluded.known_content_json,
        known_etag = excluded.known_etag,
        known_precondition_etag = excluded.known_precondition_etag,
        remote_updated_at = excluded.remote_updated_at,
        attempted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `)
      .run(
        attempt.event_id,
        attempt.user_id,
        attempt.parent_event_id,
        attempt.google_calendar_id,
        attempt.google_event_id,
        attempt.google_series_id,
        attempt.original_start_at,
        attempt.attempt_id,
        attempt.content_json,
        attempt.generation_content_json,
        attempt.signing_key,
        attempt.precondition_etag,
        attempt.precondition_content_json,
        attempt.acknowledged,
        attempt.retired,
        attempt.cancelled_content_json,
        attempt.cancelled_precondition_etag,
        attempt.known_content_json,
        attempt.known_etag,
        attempt.known_precondition_etag,
        attempt.remote_updated_at,
      );
  }

  getOccurrencePushAttempt(eventId: number, userId: number): OccurrencePushAttempt | null {
    return this.db
      .query<OccurrencePushAttempt, [number, number]>(
        'SELECT * FROM google_occurrence_push_attempts WHERE event_id = ? AND user_id = ?',
      )
      .get(eventId, userId);
  }

  updateOccurrencePushEvidence(attempt: OccurrencePushAttempt): void {
    this.db
      .query(`UPDATE google_occurrence_push_attempts SET
      signing_key = ?, acknowledged = ?, retired = ?,
      cancelled_content_json = ?, cancelled_precondition_etag = ?,
      known_content_json = ?, known_etag = ?, known_precondition_etag = ?, remote_updated_at = ?
      WHERE event_id = ? AND user_id = ? AND attempt_id = ?`)
      .run(
        attempt.signing_key,
        attempt.acknowledged,
        attempt.retired,
        attempt.cancelled_content_json,
        attempt.cancelled_precondition_etag,
        attempt.known_content_json,
        attempt.known_etag,
        attempt.known_precondition_etag,
        attempt.remote_updated_at,
        attempt.event_id,
        attempt.user_id,
        attempt.attempt_id,
      );
  }

  getSyncState(userId: number): GoogleSyncState | null {
    return this.db.prepare('SELECT * FROM google_sync_state WHERE user_id = ?').get(userId) as GoogleSyncState | null;
  }

  upsertSyncState(userId: number, scopes: string): void {
    this.db
      .prepare(`
      INSERT INTO google_sync_state (user_id, scopes)
      VALUES (?, ?)
      ON CONFLICT (user_id) DO UPDATE SET
        status = 'active',
        scopes = excluded.scopes,
        updated_at = datetime('now')
    `)
      .run(userId, scopes);
  }

  updateAccessToken(userId: number, accessToken: string, expiresAt: string): void {
    this.db
      .prepare(`
      UPDATE google_sync_state
      SET access_token = ?, expires_at = ?, updated_at = datetime('now')
      WHERE user_id = ?
    `)
      .run(accessToken, expiresAt, userId);
  }

  markRevoked(userId: number): void {
    this.db
      .prepare(`
      UPDATE google_sync_state SET status = 'revoked', updated_at = datetime('now')
      WHERE user_id = ?
    `)
      .run(userId);
  }

  deleteSyncState(userId: number): void {
    this.db.prepare('DELETE FROM google_sync_state WHERE user_id = ?').run(userId);
  }

  getActiveUsers(): number[] {
    const rows = this.db.prepare("SELECT user_id FROM google_sync_state WHERE status = 'active'").all() as {
      user_id: number;
    }[];
    return rows.map((r) => r.user_id);
  }

  logSync(data: LogSyncData): void {
    this.db
      .prepare(`
      INSERT INTO sync_log (user_id, event_id, google_event_id, direction, action, details)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
      .run(
        data.user_id,
        data.event_id ?? null,
        data.google_event_id ?? null,
        data.direction,
        data.action,
        data.details ?? null,
      );
  }

  getRecentLogs(userId: number, limit: number): SyncLogEntry[] {
    return this.db
      .prepare('SELECT * FROM sync_log WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(userId, limit) as SyncLogEntry[];
  }

  pruneOldLogs(daysOld: number): void {
    this.db.prepare(`DELETE FROM sync_log WHERE created_at < datetime('now', '-' || ? || ' days')`).run(daysOld);
  }
}
