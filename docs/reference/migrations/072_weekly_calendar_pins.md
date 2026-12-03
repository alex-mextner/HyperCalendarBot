---
migration: 072_weekly_calendar_pins
rollback-compatible: yes
data-deletion: no
---

# Migration 072: owned weekly calendar pins

Adds `image_deliveries.creation_generation`, `weekly_pin_generation`, `topic_thread_id` and `topic_aware_delivery` with default zero and the `weekly_calendar_pins` and `weekly_calendar_pin_cleanup` tables. The creation generation is the largest newly created event id for that calendar view; it orders deliveries only within the same chat, topic, calendar, week and language slot. The pin generation is positive only for the batch's selected pin target. Other authorized calendar views retain their own delivery order and remain unpinned. Each chat/topic records the newest requested pin generation and the exact message id and generation Telegram confirmed as pinned.

## Additive schema compatibility

The migration only adds columns and independent bookkeeping tables. The exact candidate message ID is journaled before the Telegram pin call, so a crash after Telegram applies it cannot lose cleanup ownership. Replacing a pin atomically promotes that candidate and records its previous exact message ID for cleanup; failed removals remain tracked through later replacements and restarts. It does not change or delete calendar data. The previous image omits the columns from its inserts and receives their zero defaults, and ignores the new tables.

The topic-aware delivery writer sets `topic_aware_delivery` to one atomically with `delivered` and a known message ID. Recovery pins only delivered rows with that marker. The marker records which delivery path completed the send; it does not claim a separate Telegram thread lookup. Older writers leave the default zero.

## Rollback

Roll back the application image while retaining the additive schema, migration record and calendar data. The previous image can continue reading and writing `image_deliveries`. It ignores the weekly pin ownership tables and delivery marker and retains its prior automatic pinning behavior. Existing weekly pins and ownership records remain, but the old image does not reconcile them. This schema compatibility does not preserve all topic-routing and weekly-pin behavior while the previous image runs.

A manual or automatic rollback can leave an unexpired `queued` or `rendered` forum-topic delivery for the previous image to resume. Graceful shutdown also retains these rows for recovery. The previous sender omits the topic, so that picture can arrive in General while its row still names the original topic. For a planned rollback, allow active deliveries to finish or expire before switching images; automatic rollback may occur before that condition holds. The marker does not prevent the previous image from sending a picture to General.

After returning to this release, a row finished by the previous writer still has marker zero and is excluded from weekly-pin promotion. It therefore cannot replace the original topic's tracked pin or schedule that pin for removal through this replacement. A marked, already delivered current-generation message can finish pin recovery without another image upload. Unknown uploads are never replayed.

## Verification

Confirm `072_weekly_calendar_pins` exists in the migrations table and `creation_generation`, `weekly_pin_generation`, `topic_thread_id` and `topic_aware_delivery` are `INTEGER NOT NULL DEFAULT 0` columns in the image delivery schema. The pin table's primary key is `(chat_id, topic_thread_id)`; the cleanup table's is `(chat_id, topic_thread_id, message_id)`. Synthetic delivery tests cover cross-calendar ordering, delayed non-pinnable targets, replacement, pin refusal, promotion failure, restart reconciliation and out-of-order completions. The rollback regression applies the previous writer's exact finish SQL to a pending topic delivery, then verifies recovery preserves the prior pin. Confirmed topic-aware completions remain recoverable after a database restart; failed, unknown and missing-message-ID outcomes cannot promote. Production verification reads schema metadata and release health without creating events or sending synthetic user messages.

## Read-only pin-ledger diagnostics

Use a read-only SQLite connection and bind `:chat_id` and `:topic_thread_id` to the scope being inspected; topic zero is the unthreaded scope. This query shows the recorded promotion and delivery rows for the newest requested generation:

```sql
SELECT
  p.chat_id,
  p.topic_thread_id,
  p.generation AS requested_generation,
  p.pinned_generation AS last_promoted_generation,
  p.message_id AS last_promoted_message_id,
  d.id AS delivery_id,
  d.state AS delivery_state,
  d.message_id AS delivery_message_id,
  d.topic_aware_delivery,
  CASE
    WHEN p.pinned_generation < p.generation
      AND d.state = 'delivered'
      AND d.message_id IS NOT NULL
      AND d.topic_aware_delivery = 1
    THEN 1 ELSE 0
  END AS pending_recovery_candidate
FROM weekly_calendar_pins AS p
LEFT JOIN image_deliveries AS d
  ON d.chat_id = p.chat_id
  AND d.topic_thread_id = p.topic_thread_id
  AND d.weekly_pin_generation = p.generation
WHERE p.chat_id = :chat_id
  AND p.topic_thread_id = :topic_thread_id
ORDER BY d.id;
```

A positive `last_promoted_generation` with a non-null `last_promoted_message_id` records completed pin-promotion bookkeeping after a successful pin acknowledgement; a zero/null pair records no confirmed promotion. This ledger record does not independently verify Telegram's current pin state or notification delivery. A newer `requested_generation` does not mean that generation was successfully pinned.

`pending_recovery_candidate = 1` matches the persisted-row predicate used by `pendingWeekPins()`; it does not establish that recovery has run or will succeed. A zero or missing `topic_aware_delivery` marker is ineligible for this recovery path, rather than proof that the image was never sent. The join can show multiple delivery rows for one requested generation, or null delivery fields when no matching row remains; neither is a count of live Telegram pins.
