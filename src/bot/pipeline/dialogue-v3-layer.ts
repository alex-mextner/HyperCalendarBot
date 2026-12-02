// src/bot/pipeline/dialogue-v3-layer.ts
//
// GH-652's natural-text entry adapter: the SAME operation registry, full-field parser and
// session-runtime engine `/add` uses (add-v3.ts), driven from plain chat text instead of a
// slash command. Placed after IntentMatcherLayer (an approved custom intent still wins) and
// before AiAgentLayer (message.handler.ts), so returning `{ handled: false }` — a starter
// phrase this closed grammar doesn't recognize, or a continuation turn that resolved nothing —
// falls through to the existing AI agent exactly once, per the design brief's "unmatched
// complex input hands off to the existing AI path ONCE; local invalid/ambiguity does not
// invoke LLM." The layer object is always constructed when `deps.dialogueV3` is wired (see
// bot/index.ts); the actual gate is `deps.enabled` (DIALOGUE_V3_ENABLED) — checked first thing
// below, so a disabled flag is a true no-op regardless of construction.
//
// One-active-interaction-owner invariant (parent review, "v3 and legacy workflow/scene must
// not both consume the same reply"): message.handler.ts's own `layers` array places
// `intentLayer` BEFORE this layer, and `intentLayer` unconditionally resumes and consumes the
// turn whenever `workflowSessions` (the v1/v2 regex-intent session store) has an active session
// for this chat+user — this layer function is therefore structurally unreachable while one is
// active. The GramIO scene wizard wins even earlier: `.extend(scenesSetup.plugin)` in
// bot/index.ts intercepts the update before message.handler.ts's pipeline runs at all while a
// scene is active. `deps.workflowSessions` below is a defensive second check (real protection
// for any caller that wires this layer standalone, e.g. a future reordering or a test), not the
// primary guarantee.

import { t } from '../../config/constants.ts';
import type {
  DialogueSessionKey,
  DialogueSessionRepository,
} from '../../database/repositories/dialogue-session.repository.ts';
import type { GroupChatRepository } from '../../database/repositories/group-chat.repository.ts';
import type { User } from '../../database/types.ts';
import { parseFullField } from '../../services/dialogue/full-field-parser.ts';
import type { PeopleResolver, PlaceResolver } from '../../services/dialogue/resolvers.ts';
import {
  type AdvanceTurn,
  advance,
  ambiguousTimeOf,
  applyParseResultToDraft,
  chooseRepeatedTime,
  reconcileBeforeNewTurn,
  type SessionRuntimeDeps,
  type SessionShell,
  sendFuzzyQuestion,
  toPendingConfirmations,
} from '../../services/dialogue/session-runtime.ts';
import { type DialogueV3Session, type EventCreateDraft, emptyDraft } from '../../services/dialogue/v3-types.ts';
import type { BotCommandContext } from '../types.ts';
import type { GroupContext, PipelineResult, WorkflowSessionStore } from './types.ts';

export interface DialogueV3LayerDeps extends SessionRuntimeDeps {
  readonly enabled: boolean;
  readonly dialogueSessions: DialogueSessionRepository;
  readonly peopleResolver: PeopleResolver;
  readonly placeResolver: PlaceResolver;
  /** A group draft runs in the group's timezone, exactly like `/add` in a group. */
  readonly groupChats: Pick<GroupChatRepository, 'getTimezone'>;
  readonly now?: () => Date;
  /** See this file's header comment — a defensive second check, not the primary guarantee. */
  readonly workflowSessions?: WorkflowSessionStore;
}

// Closed starter-verb lexicon, RU+EN — a leading trigger word is what decides "this message
// starts an event.create draft", never a network classifier (design: "Laya ... remains
// optional/unqualified; do not add mandatory network classification").
const STARTER_VERBS: Readonly<Record<string, true>> = {
  сделай: true,
  создай: true,
  запланируй: true,
  добавь: true,
  schedule: true,
  add: true,
  create: true,
};

const CANCEL_WORDS: Readonly<Record<string, true>> = { cancel: true, отмена: true, отменить: true };
const YES_WORDS: Readonly<Record<string, true>> = { yes: true, y: true, да: true, ага: true };
const NO_WORDS: Readonly<Record<string, true>> = { no: true, n: true, нет: true };
const SKIP_WORDS: Readonly<Record<string, true>> = { skip: true, пропустить: true };

const NO_TURN: AdvanceTurn = { pendingConfirmations: [], negated: false, ambiguousTime: null };

function shellFor(
  user: User,
  key: DialogueSessionKey,
  timezone: string,
  sourceText: string,
  now: number,
): SessionShell {
  return {
    version: 3,
    sessionId: crypto.randomUUID(),
    actorId: user.telegram_id,
    chatId: key.chatId,
    topicId: key.topicId,
    operation: 'event.create',
    timezone,
    createdAt: now,
    sourceText,
  };
}

function shellFromExisting(existing: DialogueV3Session): SessionShell {
  return {
    version: 3,
    sessionId: existing.sessionId,
    actorId: existing.actorId,
    chatId: existing.chatId,
    topicId: existing.topicId,
    operation: existing.operation,
    timezone: existing.timezone,
    createdAt: existing.createdAt,
    sourceText: existing.sourceText,
  };
}

/**
 * Resolves one pending name confirmation (a real fuzzy match OR a zero-candidate unresolved
 * name — see v3-types.ts's DialogueV3Session.pendingFuzzyPeople doc). A real candidate is only
 * ever added on an explicit "yes"; a zero-candidate entry has nothing to confirm, so yes/no/skip
 * all just move past it (drop that name) — an unrecognized reply re-asks locally, never a
 * reason to hand off to the AI path.
 */
async function continueFuzzyConfirmation(
  ctx: BotCommandContext,
  user: User,
  existing: DialogueV3Session,
  messageText: string,
  key: DialogueSessionKey,
  deps: DialogueV3LayerDeps,
): Promise<PipelineResult> {
  const [pending, ...rest] = existing.pendingFuzzyPeople;
  const shell = shellFromExisting(existing);
  if (!pending) {
    await advance(ctx, user, key, shell, existing.draft, existing.selectedDate, NO_TURN, existing.revision, deps);
    return { handled: true };
  }

  const answer = messageText.trim().toLowerCase();
  const hasCandidate = pending.candidates.length > 0;
  let draft: EventCreateDraft = existing.draft;
  if (hasCandidate && YES_WORDS[answer]) {
    const candidate = pending.candidates[0]!;
    draft = {
      ...existing.draft,
      people: [
        ...existing.draft.people,
        {
          contactId: candidate.contactId,
          telegramId: candidate.telegramId,
          displayName: candidate.displayName,
          confirmed: true,
        },
      ],
    };
  } else if (!(NO_WORDS[answer] || SKIP_WORDS[answer] || (!hasCandidate && YES_WORDS[answer]))) {
    // Local ambiguity on a KNOWN field stays local — never a reason to hand off to the AI path.
    await sendFuzzyQuestion(ctx, pending);
    return { handled: true };
  }
  await advance(
    ctx,
    user,
    key,
    shell,
    draft,
    existing.selectedDate,
    { ...NO_TURN, pendingConfirmations: rest },
    existing.revision,
    deps,
  );
  return { handled: true };
}

/** A reply to an active `collecting` draft. */
async function continueDraft(
  ctx: BotCommandContext,
  user: User,
  existing: DialogueV3Session,
  messageText: string,
  key: DialogueSessionKey,
  now: Date,
  deps: DialogueV3LayerDeps,
): Promise<PipelineResult> {
  const reply = messageText.trim();
  if (CANCEL_WORDS[reply.toLowerCase()]) {
    deps.dialogueSessions.deleteIfRevision(key, existing.revision);
    await ctx.send(t(ctx.lang).cancelled);
    return { handled: true };
  }

  if (existing.pendingField === 'people' && existing.pendingFuzzyPeople.length > 0) {
    return continueFuzzyConfirmation(ctx, user, existing, messageText, key, deps);
  }

  const shell = shellFromExisting(existing);
  const durationMinutes = user.default_event_duration_minutes ?? 60;
  const chosenStart = existing.pendingTimeChoice ? chooseRepeatedTime(existing.pendingTimeChoice, reply) : null;
  if (chosenStart !== null) {
    const draft = applyParseResultToDraft(
      existing.draft,
      { schedule: { kind: 'timed', startAt: chosenStart } },
      durationMinutes,
    );
    await advance(ctx, user, key, shell, draft, existing.selectedDate, NO_TURN, existing.revision, deps);
    return { handled: true };
  }

  // The draft keeps the timezone it was started in, whatever the user setting says now.
  const parseResult = parseFullField(messageText, {
    timezone: existing.timezone,
    now,
    actorId: user.telegram_id,
    peopleResolver: deps.peopleResolver,
    placeResolver: deps.placeResolver,
    anchorDate: existing.selectedDate,
  });
  if (parseResult.negated) {
    await advance(
      ctx,
      user,
      key,
      shell,
      existing.draft,
      existing.selectedDate,
      { ...NO_TURN, negated: true },
      existing.revision,
      deps,
    );
    return { handled: true };
  }
  // A turn only counts as progress when it actually addresses the field we're waiting on
  // (or resolves people/place, which are never pending but still welcome) — a bare leftover
  // title-shaped string (parseFullField always fills `patch.title` from whatever it didn't
  // recognize) must NOT count as "answered the time question" just because text exists.
  const addressedPendingField =
    existing.pendingField === 'schedule'
      ? parseResult.timeResolution !== null
      : existing.pendingField === 'title'
        ? Boolean(parseResult.patch.title)
        : true;
  const resolvedSomething =
    addressedPendingField ||
    Boolean(parseResult.patch.people?.length) ||
    Boolean(parseResult.patch.place) ||
    parseResult.fuzzyPeople.length > 0 ||
    parseResult.unresolvedPeopleNames.length > 0;
  if (!resolvedSomething) {
    // This turn's answer doesn't fit the closed grammar for what we're waiting on — hand off
    // to the existing AI path exactly once (return handled:false, AiAgentLayer is the next
    // layer). The AI turn gets the message itself; carrying the draft into its context is
    // GH-656's scope.
    deps.dialogueSessions.set(key, { ...existing, status: 'handed_off', updatedAt: Date.now() }, existing.revision);
    return { handled: false };
  }
  // Leftover words in a reply ("14:00 please") never rename a draft that already has a title.
  const patch = existing.draft.title ? { ...parseResult.patch, title: existing.draft.title } : parseResult.patch;
  const draft = applyParseResultToDraft(existing.draft, patch, durationMinutes);
  await advance(
    ctx,
    user,
    key,
    shell,
    draft,
    parseResult.selectedDate,
    {
      pendingConfirmations: toPendingConfirmations(parseResult.fuzzyPeople, parseResult.unresolvedPeopleNames),
      negated: false,
      ambiguousTime: ambiguousTimeOf(parseResult.timeResolution),
    },
    existing.revision,
    deps,
  );
  return { handled: true };
}

export function createDialogueV3Layer(deps: DialogueV3LayerDeps) {
  return async (
    ctx: BotCommandContext,
    messageText: string,
    extra?: { groupContext?: GroupContext },
  ): Promise<PipelineResult> => {
    if (!deps.enabled) return { handled: false };
    const user = ctx.dbUser;
    if (!user) return { handled: false };
    const key: DialogueSessionKey = {
      chatId: Number(ctx.chatId ?? user.telegram_id),
      userId: user.telegram_id,
      topicId: extra?.groupContext?.topicThreadId ?? 0,
    };
    // See this file's header comment — defensive second check; intentLayer already prevents
    // reaching here in the real composed pipeline whenever this is non-null.
    if (deps.workflowSessions?.get(key.chatId, user.telegram_id)) return { handled: false };

    const now = deps.now ? deps.now() : new Date();

    // Opportunistic crash recovery: an `executed` session with `pending` durable effects
    // (session-runtime.ts's `EffectLedger`) is the only record of what happened after the event
    // already exists — its remaining effects run here before this turn is allowed to touch the
    // key at all, so a fresh draft below can never CAS-overwrite it.
    const reconciliation = await reconcileBeforeNewTurn(ctx, user, key, deps);
    const existing = reconciliation.existing;
    if (existing && existing.status === 'collecting') {
      return continueDraft(ctx, user, existing, messageText, key, now, deps);
    }

    const [starter = '', ...requestWords] = messageText.trim().split(/\s+/);
    if (!STARTER_VERBS[starter.toLowerCase()]) return { handled: false };

    const groupChatId = extra?.groupContext?.isGroup ? extra.groupContext.groupChatId : undefined;
    // A group without a configured timezone has no local time to resolve against — leave the
    // message to the existing path rather than guessing with the author's personal zone.
    const timezone = groupChatId !== undefined ? deps.groupChats.getTimezone(groupChatId) : user.timezone;
    if (!timezone) return { handled: false };

    if (reconciliation.blocked) {
      // Another turn is still running the previous event's follow-up effects right now — never
      // CAS-overwrite that record with a brand-new draft.
      await ctx.send(
        ctx.lang === 'ru'
          ? 'Предыдущее событие ещё сохраняется (приглашения, синхронизация, подтверждение). Повтори запрос через несколько секунд.'
          : 'The previous event is still being finished (invitations, calendar sync, confirmation). Send this again in a few seconds.',
      );
      return { handled: true };
    }

    // The starter verb itself is never part of the event: "создай встречу завтра в 14" → "встречу …".
    const parseResult = parseFullField(requestWords.join(' '), {
      timezone,
      now,
      actorId: user.telegram_id,
      peopleResolver: deps.peopleResolver,
      placeResolver: deps.placeResolver,
    });
    const draft = applyParseResultToDraft(
      groupChatId !== undefined ? emptyDraft('group', groupChatId) : emptyDraft('personal'),
      parseResult.patch,
      user.default_event_duration_minutes ?? 60,
    );
    // A brand-new starter turn replaces whatever row (if any) is currently there — an
    // abandoned/handed-off/dead-end `executing` draft must not permanently block a new request,
    // but the replacement is still race-checked against the row's CURRENT revision, never a
    // blind unconditional upsert.
    await advance(
      ctx,
      user,
      key,
      shellFor(user, key, timezone, messageText, now.getTime()),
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
    return { handled: true };
  };
}
