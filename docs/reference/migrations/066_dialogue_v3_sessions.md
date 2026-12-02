---
migration: 066_dialogue_v3_sessions
rollback-compatible: yes
data-deletion: no
---

# Migration 066: dialogue v3 sessions

`src/database/migrations.ts`, migration `066_dialogue_v3_sessions`. Part of GH-652.

## What it does

Pure additive DDL, one new table:

```sql
CREATE TABLE dialogue_v3_sessions (
  chat_id    INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  topic_id   INTEGER NOT NULL DEFAULT 0,
  data       TEXT    NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id, topic_id)
)
```

No existing table, column, index or row is touched. `topic_id` is `0` outside forum topics.

One row holds one in-progress `/add` or natural-text event draft for an actor in a chat/topic,
and, after the event is created, the per-effect ledger (invitations, Google push and place
check, receipt) until no effect is pending. `revision` makes every write a compare-and-swap
(`DialogueSessionRepository.set`): a late or duplicate Telegram update cannot overwrite a newer
answer or create the event twice.

## Why this table, not an existing one

- **`workflow_sessions`** (`033_workflow_sessions`): its `data` column is validated against
  `WorkflowSessionSchema`, which requires `intentId`, `workflow` and `stepResults` — fields a v3
  draft does not have. It is keyed by `(chat_id, user_id)` with no topic axis, and a chat can
  hold both a suspended regex-intent workflow and an unrelated `/add` draft for the same user;
  one key would let one clobber the other.
- **`gramio_scenes`** (`src/bot/scenes/storage.ts`, framework-owned): keyed by user only, and
  natural-text turns run outside any scene.

## Rollback

Rolling the image back to a pre-066 build leaves `dialogue_v3_sessions` in place; older code
never references it (the v3 dialogue runtime is new code, off unless `DIALOGUE_V3_ENABLED=true`).
Rollback is a no-op for it.

To drop the table entirely (only if required; it is harmless to keep):

```sql
BEGIN IMMEDIATE;
DROP TABLE dialogue_v3_sessions;
DELETE FROM migrations WHERE name = '066_dialogue_v3_sessions';
COMMIT;
```

## Verifying after deploy

```sql
SELECT count(*) FROM dialogue_v3_sessions;
```

Expect `0`: no session can be created while `DIALOGUE_V3_ENABLED` is unset or false.
