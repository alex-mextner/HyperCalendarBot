import { randomUUID } from 'node:crypto';
import OpenAI from 'openai';
import { classifyProviderFailure } from '../../utils/ai-provider-alert.ts';
import { isClaudeModelPermissionRejection, SPEND_LIMIT_REJECTION } from './claude-credential-pool.ts';
import type { ProviderAccountAttempt, ProviderAccountFailure } from './provider-account.ts';
import {
  type CircuitContext,
  circuitBackoffMs,
  classifyCircuitFailure,
  legacyAccountNoticeClaimed,
  providerCircuitClock,
  withProviderIncidentStore,
} from './provider-circuit.ts';
import type { ProviderChainCoverage } from './provider-incident-chain.ts';
import {
  recoverAndDeliverProviderAccountNotices,
  retryProviderNoticeStorage,
  scheduleProviderAccountNotices,
} from './provider-incident-delivery.ts';
import type { ProviderIncidentStore } from './provider-incident-store.ts';
import type {
  ProviderIncidentFailureDisposition,
  ProviderIncidentOutcome,
  ProviderIncidentRound,
} from './provider-incident-types.ts';
import { ROUND_DEADLINE_MS } from './streaming/round-budget.ts';

// SQLite supplies durable cross-process order. During a storage failure this local
// fence preserves already observed readiness outcomes for this process's in-flight rounds.
let nextRoundOrdinal = 0;
const observedChainOrdinals = new Map<string, number>();
function isStaleObservedRound(round: ProviderIncidentRound): boolean {
  return round.localOrdinal < (observedChainOrdinals.get(round.chain) ?? 0);
}

// Request-owned, non-serializable evidence survives measured-stream by object identity; no account metadata enters a user result.
interface ObservedProviderOutcome {
  roundId?: string;
  chain: string;
  requestId?: string;
  outcome: ProviderIncidentOutcome;
}
// An AbortSignal reason can be shared across requests; keep their evidence separately without mutating the error.
const observedOutcomes = new WeakMap<WeakKey, Map<string, ObservedProviderOutcome>>();
function observedOwnerKey(owner: { id?: string; chain: string; requestId?: string }): string {
  return JSON.stringify([owner.chain, owner.requestId || null, owner.requestId ? null : owner.id]);
}
function rememberObservedOutcome(
  value: WeakKey,
  owner: { id?: string; chain: string; requestId?: string },
  observation: ObservedProviderOutcome,
): void {
  const byOwner = observedOutcomes.get(value) ?? new Map<string, ObservedProviderOutcome>();
  byOwner.set(observedOwnerKey(owner), observation);
  observedOutcomes.set(value, byOwner);
}
export function rememberProviderIncidentOutcome(value: WeakKey, round: ProviderIncidentRound): void {
  if (round.outcome)
    rememberObservedOutcome(value, round, {
      roundId: round.id,
      chain: round.chain,
      requestId: round.requestId,
      outcome:
        round.outcome.kind === 'answered'
          ? round.outcome
          : { ...round.outcome, lastAttempt: round.outcome.lastAttempt ?? round.lastAttempt },
    });
}
/** The measured caller can observe its own abort before a round starts or its producer rejects. */
export function rememberProviderRequestCancellation(value: unknown, chain: string, requestId: string): void {
  if (value === null || typeof value !== 'object') return;
  const owner = { chain, requestId };
  if (observedOutcomes.get(value)?.has(observedOwnerKey(owner))) return;
  rememberObservedOutcome(value, owner, {
    chain,
    requestId,
    outcome: { kind: 'unconfirmed', chain, observedAtMs: providerCircuitClock.now(), reason: 'cancelled' },
  });
}
export function observedProviderIncidentOutcome(
  value: unknown,
  owner: ProviderIncidentRound,
): ProviderIncidentOutcome | undefined {
  const observed =
    value !== null && typeof value === 'object' ? observedOutcomes.get(value)?.get(observedOwnerKey(owner)) : undefined;
  if (!observed || observed.chain !== owner.chain) return undefined;
  return observed.roundId === owner.id || (owner.requestId && observed.requestId === owner.requestId)
    ? observed.outcome
    : undefined;
}

export function beginProviderIncidentRound(chain: string, requestId?: string): ProviderIncidentRound {
  const localOrdinal = ++nextRoundOrdinal;
  recoverProviderAccountNotices();
  const now = providerCircuitClock.now();
  const round: ProviderIncidentRound = {
    id: randomUUID(),
    chain,
    requestId,
    startedAtMs: now,
    settleAfterMs: now + ROUND_DEADLINE_MS,
    managedAccountFailure: false,
    localOrdinal,
    generation: withProviderIncidentStore(null, (store) => store.chains.begin(chain)),
    accounts: [],
  };
  withProviderIncidentStore(undefined, (store) => store.trackRound(round.id));
  return round;
}

export function recordProviderAccountAttempt(
  round: ProviderIncidentRound,
  attempt: ProviderAccountAttempt,
  chain: string,
): void {
  round.lastAttempt = { account: attempt.account, model: attempt.model, chain, state: 'unconfirmed', status: null };
  if (!round.accounts.some((entry) => entry.key === attempt.account.key && entry.model === attempt.model))
    round.accounts.push({ key: attempt.account.key, model: attempt.model });
}

/** Persist the exact failed credential before rotation; no provider error text or key is persisted. */
export function recordProviderAccountFailure(
  round: ProviderIncidentRound,
  attempt: ProviderAccountFailure,
  chain: string,
  circuit: CircuitContext,
): void {
  const error = attempt.error;
  round.lastAttempt = {
    account: attempt.account,
    model: attempt.model,
    chain,
    state: 'failed',
    status: error instanceof OpenAI.APIError ? (error.status ?? null) : null,
  };
  if (!(error instanceof OpenAI.APIError)) return;
  if (attempt.account.provider === 'claude' && isClaudeModelPermissionRejection(error)) return;
  const now = providerCircuitClock.now();
  const input = { status: error.status, message: error.message, headers: error.headers, providerDown: false };
  // Anthropic reports a spent workspace as 400; other malformed requests remain request failures.
  const spendLimit =
    attempt.account.provider === 'claude' &&
    (error.status === 400 || error.status === 429) &&
    SPEND_LIMIT_REJECTION.test(error.message);
  // Keep the existing notification policy: a pool absorbing ordinary rate backoff is not a spent-budget incident.
  if (
    error.status === 429 &&
    !spendLimit &&
    classifyProviderFailure({ provider: attempt.account.provider, status: error.status, message: error.message }) ===
      'transient'
  )
    return;
  const verdict = classifyCircuitFailure(spendLimit ? { ...input, status: 402 } : input, now);
  if (!verdict || verdict.failureClass === 'unavailable') return;
  const failureClass = verdict.failureClass;
  const legacyNotified = legacyAccountNoticeClaimed(circuit, failureClass, error.status ?? null);
  const recorded = withProviderIncidentStore<ProviderIncidentFailureDisposition | 'storage_failed'>(
    'storage_failed',
    (store) => {
      return store.recordFailure(
        round,
        {
          account: attempt.account,
          model: attempt.model,
          chain,
          failureClass,
          failureScope: error.status === 429 && !spendLimit ? 'model' : 'account',
          status: error.status ?? null,
          resetHint: verdict.resetHint,
          retryAtMs:
            attempt.retryAtMs ??
            (error.status === 400 ? null : (verdict.retryAtMs ?? now + circuitBackoffMs(verdict.failureClass, 0))),
          observedAtMs: now,
        },
        attempt.startedAtMs,
        legacyNotified,
      );
    },
  );
  if (recorded === 'covered') {
    circuit.managedAccountNotices = true;
    round.managedAccountFailure = true;
    withProviderIncidentStore(undefined, (store) => scheduleProviderAccountNotices(store, providerCircuitClock.now));
  } else if (recorded !== 'stale') {
    // An uncovered new fact or storage failure cannot claim durable ownership.
    // A stale no-op must preserve ownership already acquired by another credential in this round.
    circuit.managedAccountNotices = false;
  }
}

export function recordProviderChainAnswer(round: ProviderIncidentRound): boolean {
  if (isStaleObservedRound(round)) return false;
  const answered = withProviderIncidentStore(false, (store) => store.chains.answer(round, providerCircuitClock.now()));
  // A response only establishes recovery after its durable generation is confirmed.
  if (answered) observedChainOrdinals.set(round.chain, round.localOrdinal);
  return answered;
}

export function recordProviderAccountAnswer(
  round: ProviderIncidentRound,
  attempt: ProviderAccountAttempt,
  chain: string,
): boolean {
  withProviderIncidentStore(undefined, (store) => store.recordAnswer(attempt));
  round.outcome = {
    kind: 'answered',
    account: attempt.account,
    model: attempt.model,
    chain,
    observedAtMs: providerCircuitClock.now(),
  };
  return recordProviderChainAnswer(round);
}

export function recordProviderChainFailure(round: ProviderIncidentRound, noticeCovered = false): ProviderChainCoverage {
  const outcome = round.outcome;
  if (!outcome || outcome.kind === 'answered') return { managed: false, stale: false };
  if (isStaleObservedRound(round)) return { managed: false, stale: true };
  // Failure is already observed even if this write or the earlier generation allocation fails.
  observedChainOrdinals.set(round.chain, round.localOrdinal);
  return withProviderIncidentStore({ managed: false, stale: false }, (store) =>
    store.chains.fail(round, outcome, noticeCovered),
  );
}

/** Access/setup failures also re-arm; the delivery coordinator owns timers after storage is available. */
function recoverStoredProviderAccountNotices(beforeRecovery?: (store: ProviderIncidentStore) => void): void {
  const accessed = withProviderIncidentStore(false, (store) => {
    beforeRecovery?.(store);
    recoverAndDeliverProviderAccountNotices(store, providerCircuitClock.now);
    return true;
  });
  if (!accessed) retryProviderNoticeStorage(recoverProviderAccountNotices);
}

export function finishProviderIncidentRound(round: ProviderIncidentRound, cancelled: boolean): boolean {
  if (round.deferredSettlement) {
    // The caller may reveal schemas and retry. Its original deadline still recovers this pending notice if it disappears.
    recoverStoredProviderAccountNotices((store) => store.releaseRound(round.id));
    return false;
  }
  const outcome: ProviderIncidentOutcome = round.outcome ?? {
    kind: 'unconfirmed' as const,
    chain: round.chain,
    observedAtMs: providerCircuitClock.now(),
    reason: cancelled ? ('cancelled' as const) : ('interrupted' as const),
  };
  let noticeCovered = false;
  recoverStoredProviderAccountNotices((store) => {
    noticeCovered = store.settle(
      round.id,
      outcome.kind === 'answered' ? outcome : { ...outcome, lastAttempt: outcome.lastAttempt ?? round.lastAttempt },
    );
  });
  return noticeCovered;
}

/** Startup and normal activity recover persisted pending facts without repeating a possibly accepted send. */
export function recoverProviderAccountNotices(): void {
  recoverStoredProviderAccountNotices();
}
