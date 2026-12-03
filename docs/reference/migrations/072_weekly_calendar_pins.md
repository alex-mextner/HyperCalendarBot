---
migration: 072_weekly_calendar_pins
rollback-compatible: yes
data-deletion: no
---

# Migration 072: owned weekly calendar pins

Adds `image_deliveries.creation_generation`, `weekly_pin_generation` and `topic_thread_id` with default zero and the `weekly_calendar_pins` and `weekly_calendar_pin_cleanup` tables. The creation generation is the largest newly created event id for that calendar view; it orders deliveries only within the same chat, topic, calendar, week and language slot. The pin generation is positive only for the batch's selected pin target. Other authorized calendar views retain their own delivery order and remain unpinned. Each chat/topic records the newest requested pin generation and the exact message id and generation Telegram confirmed as pinned.

## Why automatic deployment is safe

The migration only adds columns and independent bookkeeping tables. The exact candidate message ID is journaled before the Telegram pin call, so a crash after Telegram applies it cannot lose cleanup ownership. Replacing a pin atomically promotes that candidate and records its previous exact message ID for cleanup; failed removals remain tracked through later replacements and restarts. It does not change or delete calendar data. The previous image omits the columns from its inserts and receives their zero defaults, and ignores the new tables.

## Rollback

Roll back the application image while retaining the additive schema and migration record. The previous image can continue reading and writing `image_deliveries`. It ignores the weekly pin ownership tables and retains its prior automatic pinning behavior. Existing weekly pins and ownership records remain, but the old image does not reconcile them. Returning to this release can finish pinning an already delivered current-generation message without sending the picture again. Unknown uploads are never replayed.

## Verification

Confirm `072_weekly_calendar_pins` exists in the migrations table and `creation_generation`, `weekly_pin_generation` and `topic_thread_id` are `INTEGER NOT NULL DEFAULT 0` columns in the image delivery schema. The pin table's primary key is `(chat_id, topic_thread_id)`; the cleanup table's is `(chat_id, topic_thread_id, message_id)`. Synthetic delivery tests cover cross-calendar ordering, delayed non-pinnable targets, replacement, pin refusal, promotion failure, restart reconciliation and out-of-order completions. Production verification reads schema metadata and release health without creating events or sending synthetic user messages.
