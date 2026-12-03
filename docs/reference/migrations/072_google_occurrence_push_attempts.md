---
migration: 072_google_occurrence_push_attempts
rollback-compatible: yes
data-deletion: no
---

# Migration 072: native occurrence update provenance

Refs #1035. Adds one bounded row per local recurrence exception. The row binds owner, calendar, local parent/original instant, native series/instance IDs, last attempt ID/content/precondition, the first desired payload of that conditional generation, a local signing key, possible cancellation evidence and one known owned version (content, ETag and precondition). The known version survives replacement of the latest attempt. Its three fields are either all absent or all present, enforced by a database constraint. The row also retains the greatest actual remote modification timestamp observed for this exact identity. It records attempted work before the native update, never a fabricated success receipt. Existing successful-write logs retain their meaning.

## Lost responses and later edits

SQLite timestamps have second precision while Google can return milliseconds. Timestamp ordering alone must not let an older bot update overwrite a newer pending local move or cancellation. A successful response is still acknowledged only against the current local semantic snapshot and attempt ID.

Every native occurrence update carries a private HMAC fingerprint of its exact owned identity, canonical content and unique attempt ID. The key stays in this database row. The Google property contains only a format version, UUID attempt ID and signature; full identity fields remain HMAC inputs derived from the validated owned row. Its bounded size stays below Google's 1024-character property-value limit even for maximum-length native IDs. Normalization covers equivalent timestamp offsets, absent nullable text and reminder ordering. Changes to title, description, location, start/end, status or reminders invalidate an inherited fingerprint. A signature for another owner, calendar, local child/parent, native series/instance or original instant does not verify here. Existing unrelated private/shared properties remain preserved by the fetched-instance overlay.

The key survives retries and process restarts while writes share the same If-Match version. Any earlier rich winner among those unknown writes can therefore be recognized without a payload history. A fresh GET with a different ETag starts a new conditional generation and signing key; signatures from the prior generation cannot own another explicit remote version. The known owned content/ETag/precondition baseline remains separate, so an earlier owned echo can still protect a pending later move after a rejected or unknown replacement. An acknowledgement without a returned version does not invent a new known ETag or discard that baseline.

An acknowledged or observed own result closes its conditional generation at one known version. A different explicit version, excluding the unchanged old precondition, follows the external-conflict policy even when it returns to identical signed content. Starting a new attempted move does not erase a previously known cancellation version. After exact identity and stored-content validation, a read of that known version's exact pre-write ETag is classified separately as stale. It cannot overwrite local state through second-precision timestamp ordering or retire a newer unresolved generation. Ignoring it does not create a write-success receipt. A genuinely different observed external version retires the key and evidence. Retired rows remain bounded to the same child and receive a fresh key; physical deletion of the child, parent or user cascades.

The remote modification watermark survives replacement of the known baseline and retirement of a signing key. It advances only from Google's actual `updated` value on an owned-identity GET, native response or pull; local event and receipt clocks never substitute for it. Strictly older reads are rejected before pending-only echo protection, so they cannot regress either synced or pending rows even after multiple acknowledgements. Equal, absent or invalid incoming timestamps do not prove staleness. Google does not advance `updated` for reminder-only changes, so equal timestamps still go through the version/content policy. Invalid stored watermark data fails closed.

An unchanged pre-write version does not prove that an unresolved request committed or failed. Its evidence is retained for a possible late commit. If the pending local payload differs from the first desired payload of the same conditional generation, the exact unchanged precondition cannot discard that later intent through timestamp rounding. The first desired payload survives both rejected and unknown retries against the same ETag; a newly fetched conditional version resets it. When the current local payload still matches that first desired payload, the existing conflict policy remains applicable, including a fetched external cancellation after a rejected write. Neither case creates a push-success receipt.

Cancelled exceptions may omit every content field other than identity/status. A remote fingerprint alone is insufficient. The row retains a possible cancellation against the current precondition and independently retains the last known owned baseline. An owned cancellation observation with an ETag promotes that cancellation into the known baseline. Starting a different conditional generation clears the old possible cancellation because that old precondition is fenced, while preserving the known baseline. Thus a failed newer move cannot erase an owned cancellation echo, and that move cannot make a different explicit cancellation version look owned. Available cancellation fields are compared; an attempted move never explains a sparse external cancellation.

## Conditional writes and limits

All new native occurrence writes require the ETag from the fresh owned instance read and use `events.update` (PUT) with If-Match. The per-attempt private marker changes even when visible content is unchanged. A failed precondition is retried through a fresh instance read. No unconditional PUT or PATCH merge guarantee is assumed.

Without an ETag, a fresh read that already satisfies the desired cancellation can be adopted as a pull receipt, after rereading the local generation/content. It never fabricates a push-success log. A differing state, or the unchanged pre-write cancellation of an unresolved conflicting move, remains pending with an explicit missing-version error. This is an honest boundary when Google omits the version; it is not a general unresolved-write gate for ordinary conditional retries.

Malformed attempted, generation or known-baseline content is decoded through the concrete Zod codec. The pull fails closed before local overwrite, evidence deletion or sync-token advance. Unknown external marker JSON cannot authorize suppression. Unresolved writes or absent versions can still leave an unobserved external edit and return to identical content observationally indistinguishable from an echo; a known completed version supplies enough evidence to distinguish a different explicit version. An observed external superseding version retires that signing lineage. Unrelated external changes continue through the existing conflict policy. Recurring-master policy is unchanged.

Primary API contracts:

- https://developers.google.com/workspace/calendar/api/v3/reference/events — sparse cancelled exceptions, stable originalStartTime and the remote `updated` field's main-data/reminder distinction.
- https://developers.google.com/workspace/calendar/api/guides/version-resources — If-Match, new ETags and precondition failure.
- https://developers.google.com/workspace/calendar/api/v3/reference/events/update — native PUT; get/update with ETags for conditional modification.
- https://developers.google.com/workspace/calendar/api/guides/extended-properties#limits — property keys/values are bounded; oversized values are silently truncated.

## Compatibility and verification

The previous application ignores this additive table. Image rollback needs no database change; keep the table and migration row. The normal migration fixture verifies an existing database, idempotence and FK cleanup. The bounded single-occurrence regression covers real repositories/materializers, known and unknown responses, late commits, failed replacement attempts, multiple unknown candidates, sparse winners, owner/calendar/original binding, inherited/foreign signatures, restart, primary aliases, malformed evidence and missing-version adoption/refusal.

Full pinned-runtime gates and independent reviews remain required before release. Production verification follows the deployment runbook and scoped post-deployment reconciliation plan; creating this table does not authorize calendar writes or automatic ad-hoc data repairs.
