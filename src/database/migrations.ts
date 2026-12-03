// src/database/migrations.ts
import { backfillActiveRevision } from '../services/intent/revision-ledger.ts';
import { repairLegacyOccurrenceIdentities } from './legacy-occurrence-repair.ts';
import { repairLegacyOccurrenceReminders } from './recurrence-reminder-repair.ts';
import type { Migration } from './schema.ts';

export const migrations: Migration[] = [
  {
    name: '001_create_users',
    up: (db) => {
      db.exec(`
        CREATE TABLE users (
          telegram_id INTEGER PRIMARY KEY,
          username TEXT,
          first_name TEXT,
          language TEXT NOT NULL DEFAULT 'en',
          timezone TEXT NOT NULL DEFAULT 'UTC',
          country_code TEXT,
          google_refresh_token_enc TEXT,
          google_calendar_id TEXT,
          onboarding_completed INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);
    },
  },
  {
    name: '002_create_events',
    up: (db) => {
      db.exec(`
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          description TEXT,
          category TEXT,
          start_at TEXT NOT NULL,
          end_at TEXT,
          all_day INTEGER NOT NULL DEFAULT 0,
          timezone TEXT NOT NULL,
          location TEXT,
          recurrence_rule TEXT,
          recurrence_end_at TEXT,
          parent_event_id INTEGER,
          original_start_at TEXT,
          is_cancelled INTEGER NOT NULL DEFAULT 0,
          reminder_overrides TEXT,
          google_event_id TEXT,
          google_calendar_id TEXT,
          last_synced_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE,
          FOREIGN KEY (parent_event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_events_user_id ON events(user_id);
        CREATE INDEX idx_events_start_at ON events(start_at);
        CREATE INDEX idx_events_user_start ON events(user_id, start_at);
        CREATE INDEX idx_events_parent_id ON events(parent_event_id);
        CREATE INDEX idx_events_google_id ON events(google_event_id);
        CREATE INDEX idx_events_recurrence ON events(user_id, recurrence_rule)
          WHERE recurrence_rule IS NOT NULL;
      `);
    },
  },
  {
    name: '003_create_reminders',
    up: (db) => {
      db.exec(`
        CREATE TABLE reminders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id INTEGER NOT NULL,
          minutes_before INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_reminders_event_id ON reminders(event_id);
      `);
    },
  },
  {
    name: '004_create_holiday_tables',
    up: (db) => {
      db.exec(`
        CREATE TABLE holiday_countries (
          code TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          region TEXT NOT NULL
        );

        CREATE TABLE holidays (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          country_code TEXT NOT NULL,
          date TEXT NOT NULL,
          name TEXT NOT NULL,
          type TEXT NOT NULL DEFAULT 'public',
          year INTEGER NOT NULL,
          FOREIGN KEY (country_code) REFERENCES holiday_countries(code) ON DELETE CASCADE
        );
        CREATE INDEX idx_holidays_country_date ON holidays(country_code, date);
        CREATE INDEX idx_holidays_date ON holidays(date);
        CREATE UNIQUE INDEX idx_holidays_unique ON holidays(country_code, date, name);

        CREATE TABLE holiday_subscriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          country_code TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          notify INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE,
          FOREIGN KEY (country_code) REFERENCES holiday_countries(code) ON DELETE CASCADE,
          UNIQUE(user_id, country_code)
        );
        CREATE INDEX idx_holiday_subs_user ON holiday_subscriptions(user_id);

        CREATE TABLE holiday_overrides (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          date TEXT NOT NULL,
          is_day_off INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE,
          UNIQUE(user_id, date)
        );
        CREATE INDEX idx_holiday_overrides_user_date ON holiday_overrides(user_id, date);
      `);
    },
  },
  {
    name: '005_create_chat_history',
    up: (db) => {
      db.exec(`
        CREATE TABLE chat_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_chat_history_user ON chat_history(user_id, created_at);
      `);
    },
  },
  {
    name: '006_create_notification_tables',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS notification_preferences (
          user_id                    INTEGER PRIMARY KEY,
          morning_agenda_enabled     INTEGER NOT NULL DEFAULT 1,
          morning_agenda_time        TEXT NOT NULL DEFAULT '08:00',
          morning_agenda_utc         TEXT,
          morning_agenda_format      TEXT NOT NULL DEFAULT 'text',
          default_reminder_intervals TEXT NOT NULL DEFAULT '[30, 0]',
          evening_review_enabled     INTEGER NOT NULL DEFAULT 0,
          evening_review_time        TEXT NOT NULL DEFAULT '21:00',
          evening_review_utc         TEXT,
          evening_review_format      TEXT NOT NULL DEFAULT 'text',
          quiet_hours_enabled        INTEGER NOT NULL DEFAULT 0,
          quiet_hours_start          TEXT,
          quiet_hours_end            TEXT,
          updated_at                 TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS event_reminders (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id          INTEGER NOT NULL,
          user_id           INTEGER NOT NULL,
          remind_at_utc     TEXT NOT NULL,
          interval_minutes  INTEGER NOT NULL,
          interval_label    TEXT NOT NULL,
          sent              INTEGER NOT NULL DEFAULT 0,
          created_at        TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_event_reminders_due
          ON event_reminders(remind_at_utc, sent) WHERE sent = 0;
        CREATE INDEX IF NOT EXISTS idx_event_reminders_event
          ON event_reminders(event_id);

        CREATE TABLE IF NOT EXISTS notification_log (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id         INTEGER NOT NULL,
          type            TEXT NOT NULL,
          reference_key   TEXT NOT NULL,
          status          TEXT NOT NULL DEFAULT 'queued',
          channel         TEXT NOT NULL DEFAULT 'telegram_text',
          payload         TEXT,
          error           TEXT,
          attempts        INTEGER NOT NULL DEFAULT 0,
          created_at      TEXT NOT NULL DEFAULT (datetime('now')),
          sent_at         TEXT,
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_log_dedup
          ON notification_log(reference_key);
        CREATE INDEX IF NOT EXISTS idx_notification_log_status
          ON notification_log(status, created_at);
      `);
    },
  },
  {
    name: '007_google_sync',
    up: (db) => {
      db.exec(`
        CREATE TABLE google_sync_state (
          user_id INTEGER PRIMARY KEY,
          access_token TEXT,
          expires_at TEXT,
          scopes TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'revoked', 'expired')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );

        CREATE TABLE google_calendars (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          google_calendar_id TEXT NOT NULL,
          calendar_name TEXT NOT NULL,
          color TEXT,
          is_primary INTEGER NOT NULL DEFAULT 0,
          sync_enabled INTEGER NOT NULL DEFAULT 1,
          access_role TEXT NOT NULL DEFAULT 'owner'
            CHECK (access_role IN ('owner', 'writer', 'reader', 'freeBusyReader')),
          sync_token TEXT,
          last_synced_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE,
          UNIQUE (user_id, google_calendar_id)
        );
        CREATE INDEX idx_google_calendars_user_id ON google_calendars(user_id);

        CREATE TABLE google_watch_channels (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          google_calendar_row_id INTEGER NOT NULL,
          channel_id TEXT NOT NULL UNIQUE,
          resource_id TEXT NOT NULL,
          expiration TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (google_calendar_row_id) REFERENCES google_calendars(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_watch_channels_expiration ON google_watch_channels(expiration);

        CREATE TABLE sync_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          event_id INTEGER,
          google_event_id TEXT,
          direction TEXT NOT NULL CHECK (direction IN ('push', 'pull')),
          action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete', 'conflict_resolve')),
          details TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_sync_log_user_created ON sync_log(user_id, created_at);
      `);

      db.exec('ALTER TABLE events ADD COLUMN google_etag TEXT');
      db.exec(`ALTER TABLE events ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'local_only'
        CHECK (sync_status IN ('local_only', 'synced', 'pending_push', 'pending_pull', 'conflict', 'push_failed'))`);
      db.exec('ALTER TABLE events ADD COLUMN sync_version INTEGER NOT NULL DEFAULT 0');

      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_events_google_cal_event
        ON events(google_calendar_id, google_event_id)
        WHERE google_event_id IS NOT NULL`);
    },
  },
  {
    name: '008_create_sharing_tables',
    up(db) {
      db.exec(`
        CREATE TABLE invitations (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id        INTEGER NOT NULL,
          inviter_id      INTEGER NOT NULL,
          invitee_id      INTEGER NOT NULL,
          status          TEXT NOT NULL DEFAULT 'pending',
          message_id      INTEGER,
          chat_id         INTEGER,
          deep_link_code  TEXT,
          created_at      TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
          responded_at    TEXT,
          UNIQUE(event_id, invitee_id, created_at),
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_invitations_invitee ON invitations(invitee_id, status);
        CREATE INDEX idx_invitations_event ON invitations(event_id);
        CREATE INDEX idx_invitations_status ON invitations(status)
          WHERE status IN ('pending', 'maybe');

        CREATE TABLE shared_events (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id        INTEGER NOT NULL,
          shared_by       INTEGER NOT NULL,
          shared_to_type  TEXT NOT NULL,
          shared_to_id    INTEGER NOT NULL,
          share_type      TEXT NOT NULL,
          message_id      INTEGER,
          deep_link_code  TEXT,
          created_at      TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_shared_events_event ON shared_events(event_id);
        CREATE INDEX idx_shared_events_target ON shared_events(shared_to_type, shared_to_id);

        CREATE TABLE sharing_settings (
          user_id              INTEGER PRIMARY KEY,
          default_visibility   TEXT NOT NULL DEFAULT 'full',
          inline_mode_enabled  INTEGER NOT NULL DEFAULT 1,
          allow_invitations    INTEGER NOT NULL DEFAULT 1,
          share_location       INTEGER NOT NULL DEFAULT 0,
          share_description    INTEGER NOT NULL DEFAULT 0,
          updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );

        CREATE TABLE event_visibility (
          event_id    INTEGER PRIMARY KEY,
          visibility  TEXT NOT NULL,
          updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
        );

        CREATE TABLE group_chats (
          chat_id     INTEGER PRIMARY KEY,
          title       TEXT,
          added_by    INTEGER NOT NULL,
          added_at    TEXT NOT NULL DEFAULT (datetime('now')),
          is_active   INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE group_shared_events (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id     INTEGER NOT NULL,
          event_id    INTEGER NOT NULL,
          shared_by   INTEGER NOT NULL,
          message_id  INTEGER,
          created_at  TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(chat_id, event_id),
          FOREIGN KEY (chat_id) REFERENCES group_chats(chat_id),
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_group_shared_chat ON group_shared_events(chat_id);

        CREATE TABLE deep_links (
          code       TEXT PRIMARY KEY,
          type       TEXT NOT NULL,
          payload    TEXT NOT NULL,
          created_by INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at TEXT,
          used_count INTEGER NOT NULL DEFAULT 0
        );
      `);
    },
  },
  {
    name: '009_create_voice_call_tables',
    up(db) {
      db.exec(`
        CREATE TABLE user_call_settings (
          user_id              INTEGER PRIMARY KEY,
          enabled              INTEGER NOT NULL DEFAULT 0,
          quiet_hours_start    TEXT,
          quiet_hours_end      TEXT,
          max_daily_calls      INTEGER NOT NULL DEFAULT 5,
          language             TEXT NOT NULL DEFAULT 'en',
          important_only       INTEGER NOT NULL DEFAULT 0,
          updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );

        CREATE TABLE call_log (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id       INTEGER NOT NULL,
          event_id      INTEGER,
          status        TEXT NOT NULL DEFAULT 'queued',
          duration_sec  INTEGER,
          tts_text      TEXT,
          error         TEXT,
          created_at    TEXT NOT NULL DEFAULT (datetime('now')),
          completed_at  TEXT,
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_call_log_user ON call_log(user_id, created_at);
        CREATE INDEX idx_call_log_status ON call_log(status) WHERE status IN ('queued', 'ringing');
      `);
    },
  },
  {
    name: '010_create_contacts',
    up: (db) => {
      db.exec(`
        CREATE TABLE contacts (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id    INTEGER NOT NULL,
          name       TEXT NOT NULL,
          username   TEXT,
          telegram_id INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );
        CREATE UNIQUE INDEX idx_contacts_user_name ON contacts(user_id, LOWER(name));
        CREATE INDEX idx_contacts_user ON contacts(user_id);
      `);
    },
  },
  {
    name: '011_contacts_preferred_name',
    up: (db) => {
      db.exec(`ALTER TABLE contacts ADD COLUMN preferred_name TEXT`);
    },
  },
  {
    name: '012_invitation_invitee_username',
    up: (db) => {
      db.exec(`ALTER TABLE invitations ADD COLUMN invitee_username TEXT`);
    },
  },
  {
    name: '013_timezone_updated_at',
    up: (db) => {
      db.exec(`ALTER TABLE users ADD COLUMN timezone_updated_at TEXT`);
    },
  },
  {
    name: '014_event_participants',
    up: (db) => {
      db.exec(`
        CREATE TABLE event_participants (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id   INTEGER NOT NULL,
          user_id    INTEGER NOT NULL,
          status     TEXT NOT NULL DEFAULT 'pending',
          role       TEXT NOT NULL DEFAULT 'attendee',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(event_id, user_id),
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_participants_user_status ON event_participants(user_id, status);
        CREATE INDEX idx_participants_event ON event_participants(event_id);
      `);
    },
  },
  {
    name: '015_edit_proposals',
    up: (db) => {
      db.exec(`
        CREATE TABLE edit_proposals (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id    INTEGER NOT NULL,
          proposer_id INTEGER NOT NULL,
          changes     TEXT NOT NULL,
          reason      TEXT,
          status      TEXT NOT NULL DEFAULT 'pending',
          created_at  TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_edit_proposals_event ON edit_proposals(event_id);
        CREATE INDEX idx_edit_proposals_status ON edit_proposals(status) WHERE status = 'pending';
      `);
    },
  },
  {
    name: '016_voice_response_enabled',
    up: (db) => {
      db.exec(`
        ALTER TABLE users ADD COLUMN voice_response_enabled INTEGER DEFAULT NULL
      `);
    },
  },
  {
    name: '017_intents',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS intents (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          canonical_name TEXT UNIQUE NOT NULL,
          phrases TEXT NOT NULL DEFAULT '[]',
          trigger_words TEXT DEFAULT '[]',
          pattern TEXT,
          workflow TEXT NOT NULL,
          format TEXT NOT NULL DEFAULT 'text',
          status TEXT NOT NULL DEFAULT 'pending',
          source_message TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX idx_intents_status ON intents(status);
      `);
    },
  },
  {
    name: '018_feedback',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS feedback_threads (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          type TEXT NOT NULL,
          subject TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          closed_at TEXT
        );
        CREATE INDEX idx_feedback_threads_user_status ON feedback_threads(user_id, status);

        CREATE TABLE IF NOT EXISTS feedback_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_id INTEGER NOT NULL,
          sender TEXT NOT NULL,
          text TEXT NOT NULL,
          telegram_message_id INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (thread_id) REFERENCES feedback_threads(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_feedback_messages_thread ON feedback_messages(thread_id);
      `);
    },
  },
  {
    name: '019_pin_hint_shown',
    up: (db) => {
      db.exec(`
        ALTER TABLE group_chats ADD COLUMN pin_hint_shown INTEGER NOT NULL DEFAULT 0
      `);
    },
  },
  {
    name: '020_feedback_threads_fk',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS feedback_threads_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          type TEXT NOT NULL,
          subject TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          closed_at TEXT,
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );
        INSERT INTO feedback_threads_new SELECT * FROM feedback_threads;
        DROP TABLE feedback_threads;
        ALTER TABLE feedback_threads_new RENAME TO feedback_threads;
        CREATE INDEX idx_feedback_threads_user_status ON feedback_threads(user_id, status);
      `);
    },
  },
  {
    name: '021_group_calendar',
    up: (db) => {
      db.exec(`ALTER TABLE events ADD COLUMN owner_type TEXT NOT NULL DEFAULT 'user'`);
      db.exec(`ALTER TABLE events ADD COLUMN group_id INTEGER`);
      db.exec(`ALTER TABLE events ADD COLUMN created_by INTEGER`);
      db.exec(`
        CREATE INDEX idx_events_group ON events (group_id, start_at)
          WHERE owner_type = 'group'
      `);
      db.exec(`ALTER TABLE chat_history ADD COLUMN chat_id INTEGER`);
      db.exec(`CREATE INDEX idx_chat_history_chat ON chat_history(chat_id, created_at)`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS group_members (
          chat_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (chat_id, user_id)
        )
      `);
    },
  },
  {
    name: '022_calendar_secretaries',
    up(db) {
      db.exec(`
        CREATE TABLE calendar_secretaries (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_id       INTEGER NOT NULL,
          secretary_id   INTEGER NOT NULL,
          permission     TEXT NOT NULL DEFAULT 'read',
          status         TEXT NOT NULL DEFAULT 'pending',
          dm_message_id  INTEGER,
          created_at     TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(owner_id, secretary_id),
          FOREIGN KEY (owner_id)     REFERENCES users(telegram_id) ON DELETE CASCADE,
          FOREIGN KEY (secretary_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_secretaries_owner     ON calendar_secretaries(owner_id);
        CREATE INDEX idx_secretaries_secretary ON calendar_secretaries(secretary_id, status);
      `);
    },
  },
  {
    name: '023_calendar_proposals',
    up(db) {
      db.exec(`
        CREATE TABLE calendar_proposals (
          id                 INTEGER PRIMARY KEY AUTOINCREMENT,
          group_chat_id      INTEGER NOT NULL,
          group_chat_title   TEXT,
          proposer_id        INTEGER NOT NULL,
          target_id          INTEGER NOT NULL,
          action             TEXT NOT NULL,
          payload            TEXT NOT NULL,
          summary            TEXT NOT NULL,
          status             TEXT NOT NULL DEFAULT 'pending',
          group_message_id   INTEGER,
          dm_message_id      INTEGER,
          expires_at         TEXT NOT NULL,
          created_at         TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (proposer_id) REFERENCES users(telegram_id) ON DELETE CASCADE,
          FOREIGN KEY (target_id)   REFERENCES users(telegram_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_proposals_target  ON calendar_proposals(target_id, status);
        CREATE INDEX idx_proposals_expires ON calendar_proposals(expires_at, status);
      `);
    },
  },
  {
    name: '024_default_reminder_intervals',
    up: (db) => {
      db.exec(
        `UPDATE notification_preferences SET default_reminder_intervals = '[30, 0]' WHERE default_reminder_intervals = '[15]'`,
      );
    },
  },
  {
    name: '025_invite_proposed_time',
    up: (db) => {
      db.exec('ALTER TABLE invitations ADD COLUMN proposed_time TEXT');
    },
  },
  {
    name: '026_group_chats_timezone_country',
    up: (db) => {
      db.exec('ALTER TABLE group_chats ADD COLUMN timezone TEXT');
      db.exec('ALTER TABLE group_chats ADD COLUMN country TEXT');
    },
  },
  {
    name: '027_default_event_duration',
    up: (db) => {
      db.exec(`ALTER TABLE users ADD COLUMN default_event_duration_minutes INTEGER NOT NULL DEFAULT 60`);
    },
  },
  {
    name: '028_group_chats_invite_link',
    up: (db) => {
      db.exec('ALTER TABLE group_chats ADD COLUMN invite_link TEXT');
    },
  },
  {
    name: '029_drop_notification_utc_columns',
    up: (db) => {
      db.exec('ALTER TABLE notification_preferences DROP COLUMN morning_agenda_utc');
      db.exec('ALTER TABLE notification_preferences DROP COLUMN evening_review_utc');
    },
  },
  {
    name: '030_scheduled_ai_calls',
    up: (db) => {
      db.exec(`
        CREATE TABLE scheduled_ai_calls (
          id          TEXT PRIMARY KEY,
          user_id     INTEGER NOT NULL,
          message     TEXT NOT NULL,
          label       TEXT,
          run_at      TEXT,
          cron        TEXT,
          enabled     INTEGER NOT NULL DEFAULT 1,
          run_count   INTEGER NOT NULL DEFAULT 0,
          last_run_at TEXT,
          created_at  TEXT NOT NULL
        )
      `);
    },
  },
  {
    name: '031_ai_triggers',
    up: (db) => {
      db.exec(`
        CREATE TABLE ai_triggers (
          id            TEXT PRIMARY KEY,
          user_id       INTEGER NOT NULL,
          topic         TEXT NOT NULL,
          condition     TEXT,
          action        TEXT NOT NULL,
          label         TEXT,
          once          INTEGER NOT NULL DEFAULT 0,
          enabled       INTEGER NOT NULL DEFAULT 1,
          fire_count    INTEGER NOT NULL DEFAULT 0,
          last_fired_at TEXT,
          created_at    TEXT NOT NULL
        )
      `);
    },
  },
  {
    name: '032_event_starting_log',
    up: (db) => {
      db.exec(`
        CREATE TABLE event_starting_log (
          event_id    INTEGER PRIMARY KEY,
          notified_at TEXT NOT NULL
        )
      `);
    },
  },
  {
    name: '033_workflow_sessions',
    up: (db) => {
      db.exec(`
        CREATE TABLE workflow_sessions (
          chat_id    INTEGER NOT NULL,
          user_id    INTEGER NOT NULL,
          data       TEXT    NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (chat_id, user_id)
        )
      `);
    },
  },
  {
    name: '034_group_sessions',
    up: (db) => {
      db.exec(`
        CREATE TABLE group_sessions (
          chat_id              INTEGER PRIMARY KEY,
          activated_by         INTEGER NOT NULL,
          remaining_messages   INTEGER NOT NULL,
          last_bot_message_id  INTEGER NOT NULL,
          expires_at           INTEGER NOT NULL
        )
      `);
    },
  },
  {
    name: '035_event_mention_store',
    up: (db) => {
      db.exec(`
        CREATE TABLE event_mention_store (
          user_id    INTEGER PRIMARY KEY,
          event_id   INTEGER NOT NULL,
          updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        )
      `);
    },
  },
  {
    name: '036_event_type',
    up: (db) => {
      db.exec(`ALTER TABLE events ADD COLUMN event_type TEXT`);
    },
  },
  {
    name: '037_birth_event_metadata',
    up: (db) => {
      db.exec(`
        CREATE TABLE birth_event_metadata (
          event_id     INTEGER PRIMARY KEY,
          celebrant_id INTEGER,
          birth_year   INTEGER,
          auto_created INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_birth_meta_celebrant ON birth_event_metadata(celebrant_id)
          WHERE celebrant_id IS NOT NULL;
      `);
    },
  },
  {
    name: '038_birthday_sync_state',
    up: (db) => {
      db.exec(`
        CREATE TABLE birthday_sync_state (
          user_id   INTEGER PRIMARY KEY,
          synced_at TEXT NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );
      `);
    },
  },
  {
    name: '039_user_memory',
    up: (db) => {
      db.exec(`
        CREATE TABLE user_memory (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id    INTEGER NOT NULL,
          content    TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_user_memory_user_id ON user_memory(user_id);
      `);
    },
  },
  {
    name: '040_default_visibility_private',
    up: (db) => {
      db.exec(`
        UPDATE sharing_settings SET default_visibility = 'private' WHERE default_visibility = 'full'
      `);
    },
  },
  {
    name: '041_assistant_enabled',
    up: (db) => {
      db.exec(`ALTER TABLE users ADD COLUMN assistant_enabled INTEGER NOT NULL DEFAULT 0`);
    },
  },
  {
    name: '042_watch_channel_token',
    up: (db) => {
      db.exec(`ALTER TABLE google_watch_channels ADD COLUMN channel_token TEXT;`);
    },
  },
  {
    name: '043_group_members_membership_dates',
    up: (db) => {
      // SQLite ALTER TABLE ADD COLUMN requires constant defaults — datetime('now') is not allowed.
      db.exec(`ALTER TABLE group_members ADD COLUMN joined_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00Z'`);
      db.exec(`UPDATE group_members SET joined_at = datetime('now')`);
      db.exec(`ALTER TABLE group_members ADD COLUMN left_at TEXT`);
    },
  },
  {
    name: '044_user_action_log',
    up: (db) => {
      db.exec(`
        CREATE TABLE user_action_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          chat_id INTEGER NOT NULL,
          action_type TEXT NOT NULL,
          action_name TEXT NOT NULL,
          message_id INTEGER,
          chat_history_id INTEGER,
          input_summary TEXT,
          result_summary TEXT,
          metadata TEXT,
          target_event_id INTEGER,
          target_user_id INTEGER,
          success INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE,
          FOREIGN KEY (chat_history_id) REFERENCES chat_history(id) ON DELETE SET NULL
        );
        CREATE INDEX idx_action_log_user ON user_action_log(user_id, created_at);
        CREATE INDEX idx_action_log_chat ON user_action_log(chat_id, created_at);
        CREATE INDEX idx_action_log_type ON user_action_log(action_type, created_at);
        CREATE INDEX idx_action_log_event ON user_action_log(target_event_id)
          WHERE target_event_id IS NOT NULL;
      `);
    },
  },
  {
    name: '045_alerts',
    up: (db) => {
      db.exec(`
        CREATE TABLE alerts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          text TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'bot',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          consumed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX idx_alerts_unconsumed ON alerts(consumed, id) WHERE consumed = 0;
      `);
    },
  },
  {
    name: '046_occurrence_start_end_and_rematerialize',
    up: (db) => {
      db.exec(`
        ALTER TABLE event_reminders ADD COLUMN occurrence_start TEXT;
        ALTER TABLE event_reminders ADD COLUMN occurrence_end TEXT;
      `);
      // Delete unsent reminders for recurring events so the materializer
      // recreates them with correct DST-aware UTC times and occurrence columns.
      db.exec(`
        DELETE FROM event_reminders
        WHERE sent = 0
          AND event_id IN (SELECT id FROM events WHERE recurrence_rule IS NOT NULL);
      `);
    },
  },
  {
    name: '047_drop_legacy_reminders_table',
    up: (db) => {
      db.exec('DROP TABLE IF EXISTS reminders');
    },
  },
  {
    name: '048_idx_users_timezone',
    up: (db) => {
      db.exec('CREATE INDEX IF NOT EXISTS idx_users_timezone ON users(timezone)');
    },
  },
  {
    name: '049_drop_unused_idx_users_timezone',
    up: (db) => {
      db.exec('DROP INDEX IF EXISTS idx_users_timezone');
    },
  },
  {
    name: '050_feature_usage',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS feature_usage (
          user_id INTEGER NOT NULL,
          feature_key TEXT NOT NULL,
          use_count INTEGER NOT NULL DEFAULT 1,
          last_used_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (user_id, feature_key)
        );
      `);
    },
  },
  {
    name: '051_participant_google_sync',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS participant_google_sync (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          event_id INTEGER NOT NULL,
          google_event_id TEXT,
          google_calendar_id TEXT NOT NULL DEFAULT 'primary',
          google_etag TEXT,
          sync_status TEXT NOT NULL DEFAULT 'pending_push',
          last_synced_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(user_id, event_id),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE,
          FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_part_gsync_user_status
          ON participant_google_sync(user_id, sync_status);
        CREATE INDEX IF NOT EXISTS idx_part_gsync_event
          ON participant_google_sync(event_id);
      `);
    },
  },
  {
    name: '052_location_verification',
    up: (db) => {
      // Add city to users for location biasing
      db.exec('ALTER TABLE users ADD COLUMN city TEXT DEFAULT NULL');

      // Add resolved location fields to events
      db.exec('ALTER TABLE events ADD COLUMN resolved_address TEXT DEFAULT NULL');
      db.exec('ALTER TABLE events ADD COLUMN latitude REAL DEFAULT NULL');
      db.exec('ALTER TABLE events ADD COLUMN longitude REAL DEFAULT NULL');
      db.exec('ALTER TABLE events ADD COLUMN google_maps_url TEXT DEFAULT NULL');
      db.exec('ALTER TABLE events ADD COLUMN location_verified INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    name: '053_event_venue_name',
    up: (db) => {
      // venue_name stores the place/organization name from Google Places API
      // (e.g. "Кофемания" when user wrote "кофемания на тверской"). Used by TTS
      // to read out a short, natural name instead of the full formatted address.
      db.exec('ALTER TABLE events ADD COLUMN venue_name TEXT DEFAULT NULL');
    },
  },
  {
    name: '054_event_soft_delete',
    up: (db) => {
      db.exec('ALTER TABLE events ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0');
      db.exec('CREATE INDEX idx_events_is_deleted ON events(is_deleted) WHERE is_deleted = 1');
    },
  },
  {
    name: '055_drop_is_deleted_partial_index',
    up: (db) => {
      db.exec('DROP INDEX IF EXISTS idx_events_is_deleted');
    },
  },
  {
    name: '056_feedback_threads_chat_id',
    up: (db) => {
      db.exec('ALTER TABLE feedback_threads ADD COLUMN chat_id INTEGER DEFAULT NULL');
      db.exec('ALTER TABLE feedback_threads ADD COLUMN topic_thread_id INTEGER DEFAULT NULL');
    },
  },
  {
    name: '057_create_user_telegram_sessions',
    up: (db) => {
      db.exec(`
        CREATE TABLE user_telegram_sessions (
          user_id          INTEGER PRIMARY KEY,
          encrypted_session BLOB NOT NULL,
          phone_masked     TEXT NOT NULL,
          phone_hash       TEXT NOT NULL,
          status           TEXT NOT NULL DEFAULT 'active',
          created_at       TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_tg_sessions_phone_hash ON user_telegram_sessions(phone_hash);
      `);
    },
  },
  {
    name: '058_users_connect_telegram_dismissed_at',
    up: (db) => {
      db.exec('ALTER TABLE users ADD COLUMN connect_telegram_dismissed_at TEXT DEFAULT NULL');
    },
  },
  {
    name: '059_user_telegram_sessions_tz_consent',
    up: (db) => {
      db.exec('ALTER TABLE user_telegram_sessions ADD COLUMN tz_detection_consent_at TEXT DEFAULT NULL');
    },
  },
  {
    name: '060_edit_proposals_sync_fields',
    up: (db) => {
      db.exec('ALTER TABLE edit_proposals ADD COLUMN expires_at TEXT');
      db.exec('ALTER TABLE edit_proposals ADD COLUMN original_values TEXT');
      db.exec("ALTER TABLE edit_proposals ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
      db.exec('ALTER TABLE edit_proposals ADD COLUMN organizer_message_id INTEGER');
      db.exec('ALTER TABLE edit_proposals ADD COLUMN organizer_chat_id INTEGER');
      db.exec('ALTER TABLE edit_proposals ADD COLUMN participant_message_id INTEGER');
      db.exec('ALTER TABLE edit_proposals ADD COLUMN participant_chat_id INTEGER');
    },
  },
  {
    name: '061_participant_google_sync_tz_and_index',
    up: (db) => {
      db.exec('ALTER TABLE participant_google_sync ADD COLUMN timezone_override TEXT');
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_participant_google_sync_google_event
         ON participant_google_sync (user_id, google_event_id)`,
      );
    },
  },
  {
    name: '062_retire_desktop_agent',
    up(db) {
      db.exec('ALTER TABLE users DROP COLUMN assistant_enabled');
    },
  },
  {
    name: '063_unconfirm_legacy_verified_locations',
    up(db) {
      // location_verified = 1 now means the user confirmed the place (a candidate tap or a pin), and
      // Google Calendar, first-person invitations, ICS and the assistant show it. Until 2026-09-27
      // (#382) verification also set it on its own for a lone geocode or a remembered mapping, and
      // such rows cannot be told from confirmed ones, so none counts as confirmed: those surfaces
      // keep the typed text until the user confirms again. Only the flag changes; the resolved place
      // stays, and updated_at / sync_version are untouched so no row looks edited to sync.
      db.exec('UPDATE events SET location_verified = 0 WHERE location_verified = 1');
    },
  },
  {
    name: '065_intent_revisions',
    up(db) {
      // The managed intent registry gets an append-only revision ledger. The manifest table used to
      // be created ad hoc by the operator replacement; it now belongs to the schema (same shape, so
      // an existing production table is kept as is). The backfill ledgers the live manifest, never
      // the build's source seed, and only when the approved rows still match it; otherwise nothing
      // is inserted and the registry keeps failing closed until an operator repairs it.
      db.exec(
        'CREATE TABLE IF NOT EXISTS intent_basis_manifest (singleton INTEGER PRIMARY KEY CHECK(singleton=1), fingerprint TEXT NOT NULL, installed_at TEXT NOT NULL, rule_count INTEGER NOT NULL)',
      );
      db.exec(`
        CREATE TABLE intent_revisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL CHECK (kind IN ('source_baseline', 'manual', 'learned')),
          status TEXT NOT NULL CHECK (status IN ('draft', 'validated', 'active', 'superseded', 'rejected')),
          parent_id INTEGER REFERENCES intent_revisions(id),
          base_revision_id INTEGER REFERENCES intent_revisions(id),
          base_fingerprint TEXT,
          target_fingerprint TEXT,
          target_rules TEXT,
          body_hash TEXT NOT NULL,
          body TEXT NOT NULL,
          validation TEXT NOT NULL,
          author TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          decided_by TEXT,
          decided_at INTEGER,
          decision_reason TEXT
        )
      `);
      db.exec(
        "CREATE UNIQUE INDEX idx_intent_revisions_one_active ON intent_revisions(status) WHERE status = 'active'",
      );
      db.exec('CREATE INDEX idx_intent_revisions_status ON intent_revisions(status, id)');
      backfillActiveRevision(db);
    },
  },
  {
    name: '064_event_participant_source_group',
    up(db) {
      // Which group chat's card carried an answer, so a group's invitation card lists only its own
      // members' answers (#468). When the origin counts: sourceGroupSql in participant.repository.ts.
      // Every existing row has no known origin and is never listed as a group answer.
      db.exec('ALTER TABLE event_participants ADD COLUMN source_group_id INTEGER');
      db.exec('ALTER TABLE event_participants ADD COLUMN source_group_recorded_at TEXT');
    },
  },
  {
    name: '066_ai_usage_events',
    up(db) {
      // One row per provider attempt of an AI round (answered, failed or skipped before any request).
      // Token columns are NULL when the provider reported no usage: unknown is not zero. The table
      // holds no prompt, completion, user, chat or credential data and is pruned by age.
      db.exec(`
        CREATE TABLE ai_usage_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          chain TEXT NOT NULL,
          purpose TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error', 'skipped')),
          error_class TEXT,
          http_status INTEGER,
          skip_reason TEXT,
          duration_ms INTEGER,
          prompt_tokens INTEGER,
          completion_tokens INTEGER,
          reasoning_tokens INTEGER,
          cached_tokens INTEGER,
          request_id TEXT
        )
      `);
      db.exec('CREATE INDEX idx_ai_usage_events_at ON ai_usage_events(at)');
      db.exec('CREATE INDEX idx_ai_usage_events_provider_at ON ai_usage_events(provider, at)');
    },
  },
  {
    name: '067_ai_usage_role_preset_cost',
    up(db) {
      // Stage B4: which routing role and registry preset served an attempt, and what it cost. All three
      // are NULL on legacy-chain rows and on every row written before this migration; cost_micro_usd is
      // NULL whenever the cost is unknown (nothing reported, no price for the route) and never 0 for
      // "don't know". Same names and meaning as ExpenseSyncBot's ai_usage_events.
      db.exec('ALTER TABLE ai_usage_events ADD COLUMN role TEXT');
      db.exec('ALTER TABLE ai_usage_events ADD COLUMN preset TEXT');
      db.exec(
        'ALTER TABLE ai_usage_events ADD COLUMN cost_micro_usd INTEGER CHECK (cost_micro_usd IS NULL OR cost_micro_usd >= 0)',
      );
    },
  },
  {
    name: '069_chat_history_turn_order',
    up(db) {
      // A user turn that waited behind an earlier run of its chat is read after what that run wrote, without
      // changing its id (the action log and the per-user row map hold ids). NULL: the turn reads at its own id.
      db.exec('ALTER TABLE chat_history ADD COLUMN turn_order REAL');
    },
  },
  {
    name: '070_image_deliveries',
    up(db) {
      // Durable bookkeeping of asynchronous AI pictures: how far each got, so the next process can
      // finish, expire or mark it unknown after a crash. See docs/reference/migrations/070_image_deliveries.md.
      db.exec(`
        CREATE TABLE image_deliveries (
          id TEXT PRIMARY KEY,
          chat_id INTEGER NOT NULL,
          language TEXT NOT NULL,
          kind TEXT NOT NULL,
          label TEXT NOT NULL,
          job_type TEXT NOT NULL,
          slot TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          rebuilds INTEGER NOT NULL DEFAULT 0,
          job_json TEXT,
          state TEXT NOT NULL CHECK (state IN ('queued','rendered','sending','delivered','failed','expired','unknown','superseded')),
          message_id INTEGER,
          note_sent INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      db.exec('CREATE INDEX idx_image_deliveries_state ON image_deliveries(state)');
    },
  },
  {
    name: '071_ai_usage_native_cache',
    up(db) {
      // Additive, nullable fields: historical attempts are never backfilled with invented zero usage.
      db.exec(
        'ALTER TABLE ai_usage_events ADD COLUMN fresh_input_tokens INTEGER CHECK (fresh_input_tokens IS NULL OR fresh_input_tokens >= 0)',
      );
      db.exec(
        'ALTER TABLE ai_usage_events ADD COLUMN cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0)',
      );
      db.exec('ALTER TABLE ai_usage_events ADD COLUMN credential_id TEXT');
    },
  },
  {
    name: '072_google_occurrence_push_attempts',
    up(db) {
      // One durable last attempt per native occurrence, including unknown responses. It is not a success log.
      db.exec(`
        CREATE TABLE google_occurrence_push_attempts (
          event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
          parent_event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          google_calendar_id TEXT NOT NULL,
          google_event_id TEXT NOT NULL,
          google_series_id TEXT NOT NULL,
          original_start_at TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          content_json TEXT NOT NULL,
          generation_revision INTEGER NOT NULL CHECK (
            typeof(generation_revision) = 'integer' AND generation_revision BETWEEN 0 AND 9007199254740991
          ),
          signing_key TEXT NOT NULL,
          precondition_etag TEXT NOT NULL,
          precondition_content_json TEXT NOT NULL,
          acknowledged INTEGER NOT NULL CHECK (acknowledged IN (0, 1)),
          retired INTEGER NOT NULL CHECK (retired IN (0, 1)),
          cancelled_content_json TEXT,
          cancelled_precondition_etag TEXT,
          known_content_json TEXT,
          known_etag TEXT,
          known_precondition_etag TEXT,
          remote_updated_at TEXT,
          attempted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          CHECK (
            (known_content_json IS NULL AND known_etag IS NULL AND known_precondition_etag IS NULL) OR
            (known_content_json IS NOT NULL AND known_etag IS NOT NULL AND known_precondition_etag IS NOT NULL)
          )
        )
      `);
      // Occurrence content revisions are atomic with every repository write, before any native request can await.
      db.exec(`
        CREATE TRIGGER events_occurrence_revision
        AFTER UPDATE OF title, description, location, resolved_address, venue_name, location_verified,
          start_at, end_at, all_day, timezone, reminder_overrides, is_cancelled ON events
        WHEN NEW.parent_event_id IS NOT NULL AND (
          NEW.title IS NOT OLD.title OR NEW.description IS NOT OLD.description OR
          NEW.location IS NOT OLD.location OR NEW.resolved_address IS NOT OLD.resolved_address OR
          NEW.venue_name IS NOT OLD.venue_name OR NEW.location_verified IS NOT OLD.location_verified OR
          NEW.start_at IS NOT OLD.start_at OR NEW.end_at IS NOT OLD.end_at OR
          NEW.all_day IS NOT OLD.all_day OR NEW.timezone IS NOT OLD.timezone OR
          NEW.reminder_overrides IS NOT OLD.reminder_overrides OR NEW.is_cancelled IS NOT OLD.is_cancelled
        )
        BEGIN
          UPDATE events SET sync_version = OLD.sync_version + 1 WHERE id = NEW.id;
        END
      `);
    },
  },
  {
    name: '073_repair_legacy_occurrence_identities',
    up: repairLegacyOccurrenceIdentities,
  },
  {
    name: '074_repair_legacy_occurrence_reminders',
    up: repairLegacyOccurrenceReminders,
  },
];
