---
migration: 072_google_occurrence_push_attempts
rollback-compatible: yes
data-deletion: no
---

# Migration 072: native occurrence update provenance

Refs #1035. Adds one bounded row per local recurrence exception. The row binds owner, calendar, local parent/original instant, native series/instance IDs, last attempt ID/content/precondition, a local signing key and possible or observed cancellation evidence. It records attempted work before the native update, never a fabricated success receipt. Existing successful-write logs retain their meaning.

## Lost responses and later edits

SQLite timestamps have second precision while Google can return milliseconds. Timestamp ordering alone must not let an older bot update overwrite a newer pending local move or cancellation. A successful response is still acknowledged only against the current local semantic snapshot and attempt ID.

Every native occurrence update carries a private HMAC fingerprint of its exact owned identity, canonical content and unique attempt ID. The key stays in this database row. The Google property contains only a format version, UUID attempt ID and signature; full identity fields remain HMAC inputs derived from the validated owned row. Its bounded size stays below Google's 1024-character property-value limit even for maximum-length native IDs. Normalization covers equivalent timestamp offsets, absent nullable text and reminder ordering. Changes to title, description, location, start/end, status or reminders invalidate an inherited fingerprint. A signature for another owner, calendar, local child/parent, native series/instance or original instant does not verify here. Existing unrelated private/shared properties remain preserved by the fetched-instance overlay.

The key survives retries and process restarts, including several lost responses sharing one conditional version. Thus any earlier rich winning update is recognized without keeping a history of every payload. A genuinely different observed remote version retires the old key and cancellation evidence. A read of the same pre-write version cannot retire an unknown request that may still commit. Retired rows remain bounded to the same child and receive a fresh signing key; physical deletion of the child, parent or user cascades.

Cancelled exceptions may omit every content field other than identity/status. A remote fingerprint alone is insufficient. The same row therefore retains a possible cancellation with the ETag against which it was attempted. A matching cancellation observation promotes it to the observed version; a different known version fences the old conditional cancellation. When a cancellation is acknowledged and its completion version is known, a later explicit version different from both that completion and its pre-write version is an external conflict, even if it has identical content or retains the old marker. This check precedes content-based suppression. A failed newer move cannot erase cancellation evidence, and an unchanged pre-write read cannot erase it even after acknowledgement. Available cancellation fields are compared; an attempted move never explains a sparse external cancellation.

## Conditional writes and limits

All new native occurrence writes require the ETag from the fresh owned instance read and use `events.update` (PUT) with If-Match. The per-attempt private marker changes even when visible content is unchanged. A failed precondition is retried through a fresh instance read. No unconditional PUT or PATCH merge guarantee is assumed.

Without an ETag, a fresh read that already satisfies the desired cancellation can be adopted as a pull receipt, after rereading the local generation/content. It never fabricates a push-success log. A differing state, or the unchanged pre-write cancellation of an unresolved conflicting move, remains pending with an explicit missing-version error. This is an honest boundary when Google omits the version; it is not a general unresolved-write gate for ordinary conditional retries.

Malformed stored content is decoded through the concrete Zod codec. The pull fails closed before local overwrite, evidence deletion or sync-token advance. Unknown external marker JSON cannot authorize suppression. Unresolved writes or absent versions can still leave an unobserved external edit and return to identical signed content observationally indistinguishable from an echo; the known cancellation-ACK case above has enough version evidence and is handled separately. An observed external superseding version retires that signing lineage. Unrelated external changes continue through the existing conflict policy. Recurring-master policy is unchanged.

Primary API contracts:

- https://developers.google.com/workspace/calendar/api/v3/reference/events — sparse cancelled exceptions and stable originalStartTime.
- https://developers.google.com/workspace/calendar/api/guides/version-resources — If-Match, new ETags and precondition failure.
- https://developers.google.com/workspace/calendar/api/v3/reference/events/update — native PUT; get/update with ETags for conditional modification.
- https://developers.google.com/workspace/calendar/api/guides/extended-properties#limits — property keys/values are bounded; oversized values are silently truncated.

## Compatibility and verification

The previous application ignores this additive table. Image rollback needs no database change; keep the table and migration row. The normal migration fixture verifies an existing database, idempotence and FK cleanup. The bounded single-occurrence regression covers real repositories/materializers, known and unknown responses, late commits, failed replacement attempts, multiple unknown candidates, sparse winners, owner/calendar/original binding, inherited/foreign signatures, restart, primary aliases, malformed evidence and missing-version adoption/refusal.

Full pinned-runtime gates and independent reviews remain required before release. Production verification follows the deployment runbook and scoped post-deployment reconciliation plan; creating this table does not authorize calendar writes or automatic ad-hoc data repairs.
