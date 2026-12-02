// src/bot/commands/add-v3.ts
//
// GH-652's full-field /add path: when `DIALOGUE_V3_ENABLED` is on, a fully specified command
// (title + time/all-day, optionally people + place) creates the event in one turn with zero
// LLM calls, reading the shared `event.create` registration (src/services/operations/
// registry.ts) instead of a third bespoke parser. An incomplete command with no explicit
// people/place obligation at stake still falls through to the existing, unmodified
// add-event.scene.ts wizard (see add.ts) — but once ANY people/place obligation was explicitly
// resolved this turn (an exact person, a place, a fuzzy/unresolved name awaiting confirmation),
// the legacy wizard's `AddEventParams` has no field to carry it, so falling through would
// silently drop it. Per the 2026-09-28 parent review ("do not fall back to legacy wizard after
// resolving people/place ... if fallback drops them"), that case instead persists a real v3
// dialogue session (the SAME store/continuation logic the natural-text layer uses,
// session-runtime.ts's `advance`) and asks whatever is still missing — the draft is never
// dropped, and it is never handed to a code path that cannot represent it.
//
// Reuses, never reimplements: `session-runtime.ts`'s `advance`/`executeDraft` (event creation,
// real invitation delivery, the Google-push/place-verification hooks, the receipt card — shared
// verbatim with the natural-text entry adapter, dialogue-v3-layer.ts).

import type { User } from '../../database/types.ts';
import { parseFullField } from '../../services/dialogue/full-field-parser.ts';
import type { PeopleResolver, PlaceResolver } from '../../services/dialogue/resolvers.ts';
import {
  advance,
  ambiguousTimeOf,
  applyParseResultToDraft,
  reconcileBeforeNewTurn,
  type SessionRuntimeDeps,
  type SessionShell,
  toPendingConfirmations,
} from '../../services/dialogue/session-runtime.ts';
import { emptyDraft } from '../../services/dialogue/v3-types.ts';
import { getOperation } from '../../services/operations/registry.ts';
import type { BotCommandContext } from '../types.ts';

export interface DialogueV3AddDeps extends SessionRuntimeDeps {
  readonly enabled: boolean;
  readonly peopleResolver: PeopleResolver;
  readonly placeResolver: PlaceResolver;
  /** Injected for determinism in tests; defaults to `new Date()`. */
  readonly now?: () => Date;
}

/**
 * `handled: true` means this module already produced the whole user-visible result (created
 * the event, or persisted a v3 draft and asked the next question) — the caller MUST return
 * without entering the legacy wizard. `handled: false` means nothing explicit was resolved
 * (no people/place obligation at stake), and the caller should proceed with its existing
 * flow; `seed` carries whatever this pass DID resolve — a strict improvement over the legacy
 * suffix scan, since it reads the GH-650-fixed shared parser — so the wizard doesn't re-ask
 * for a title/time answer the full-field parser already found.
 */
export type FullFieldAddOutcome =
  | { readonly handled: true }
  | { readonly handled: false; readonly seed: { readonly title?: string; readonly startAt?: string } };

export async function tryFullFieldAdd(
  ctx: BotCommandContext,
  user: User,
  timezone: string,
  groupId: number | null,
  input: string,
  deps: DialogueV3AddDeps,
): Promise<FullFieldAddOutcome> {
  if (!deps.enabled) return { handled: false, seed: {} };
  // Defensive: the registry is registered at module load; a missing registration means this
  // slice's own setup is broken, not a reason to guess at fields — abstain to the legacy path.
  if (!getOperation('event.create')) return { handled: false, seed: {} };

  const now = deps.now ? deps.now() : new Date();
  const parseResult = parseFullField(input, {
    timezone,
    now,
    actorId: user.telegram_id,
    peopleResolver: deps.peopleResolver,
    placeResolver: deps.placeResolver,
  });

  const scope: 'personal' | 'group' = groupId !== null ? 'group' : 'personal';
  const draft = applyParseResultToDraft(
    emptyDraft(scope, groupId !== null ? groupId : undefined),
    parseResult.patch,
    user.default_event_duration_minutes ?? 60,
  );

  const explicitObligationAtStake =
    draft.people.length > 0 ||
    Boolean(draft.place) ||
    parseResult.fuzzyPeople.length > 0 ||
    parseResult.unresolvedPeopleNames.length > 0;

  const seed = {
    ...(draft.title ? { title: draft.title } : {}),
    ...(draft.schedule?.kind === 'timed' ? { startAt: draft.schedule.startAt } : {}),
  };

  if (!parseResult.negated && !explicitObligationAtStake && (!draft.title || !draft.schedule)) {
    // Nothing the legacy wizard would drop is at stake, and this isn't a negated request that
    // must never reach the wizard at all — same seeded-fallback behavior as before this slice.
    return { handled: false, seed };
  }

  // Same key the natural-text layer derives, so a reply in the same group topic continues this draft.
  const key = {
    chatId: Number(ctx.chatId ?? user.telegram_id),
    userId: user.telegram_id,
    topicId: groupId !== null ? (ctx.threadId ?? 0) : 0,
  };
  // Opportunistic crash recovery: an `executed` session with `pending` durable effects
  // (session-runtime.ts's `EffectLedger`) is the only record of what happened after the event
  // already exists — its remaining effects run here first. `blocked` means another turn is
  // running them right now.
  const reconciliation = await reconcileBeforeNewTurn(ctx, user, key, deps);
  if (reconciliation.blocked) {
    await ctx.send(
      ctx.lang === 'ru'
        ? 'Предыдущее событие ещё сохраняется (приглашения, синхронизация, подтверждение). Повтори команду через несколько секунд.'
        : 'The previous event is still being finished (invitations, calendar sync, confirmation). Send the command again in a few seconds.',
    );
    return { handled: true };
  }
  const shell: SessionShell = {
    version: 3,
    sessionId: crypto.randomUUID(),
    actorId: user.telegram_id,
    chatId: key.chatId,
    topicId: key.topicId,
    operation: 'event.create',
    timezone,
    createdAt: now.getTime(),
    sourceText: input,
  };
  // An explicit /add is a new request: it replaces an abandoned, handed-off or dead-end draft
  // for this key, race-checked against that row's current revision.
  const existing = reconciliation.existing;
  const outcome = await advance(
    ctx,
    user,
    key,
    shell,
    draft,
    parseResult.selectedDate,
    {
      pendingConfirmations: toPendingConfirmations(parseResult.fuzzyPeople, parseResult.unresolvedPeopleNames),
      negated: parseResult.negated,
      ambiguousTime: ambiguousTimeOf(parseResult.timeResolution),
    },
    existing ? existing.revision : null,
    deps,
  );
  if (outcome.kind === 'race_lost') {
    // Another message for this chat changed the draft between our read and write — never
    // overwrite it, and never fall through to the legacy wizard (it would drop the people/place
    // obligations this branch exists to protect).
    await ctx.send(
      ctx.lang === 'ru'
        ? 'Черновик события только что изменился другим сообщением — повтори команду.'
        : 'Your event draft just changed from another message — send the command again.',
    );
  }
  return { handled: true };
}
