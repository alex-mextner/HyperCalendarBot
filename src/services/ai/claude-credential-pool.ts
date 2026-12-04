import { reportTimeout } from '../incident/timeout-reporter.ts';

/**
 * Same 1s floor as the streaming round budget (`roundDeadlineReached`), but never above a quarter of a short
 * budget, so a first attempt that merely used some of a 1s budget still leaves room for the backup.
 */
const MIN_USEFUL_ATTEMPT_MS = 1000;

/** Request-level credential rotation. Never wraps stream consumption or business tools. */
export interface ClaudeCredentialRequestOptions {
  signal?: AbortSignal;
  /** Existing provider/header budget, shared by every credential attempt together. */
  timeoutMs: number;
  onHttpAttempt?: () => void;
  /** Observed after this credential's existing cooldown decision, before rotation. No key is exposed. */
  onCredentialFailure?: (failure: { error: unknown; retryAtMs: number | null }) => void;
  onRetry?: (attempt: { error: unknown; startedAt: number; durationMs: number }) => void;
}

interface CredentialAvailability {
  retryAfterMs: number;
  local: boolean;
  /** Ready/probing is inconclusive, so a terminal key failure cannot disable the whole provider. */
  state: 'ready' | 'probing' | 'cooling';
}
const credentialAvailability = new WeakMap<object, CredentialAvailability>();
/** Safe aggregate health only; the original SDK error and its HTTP status remain unchanged. */
export function getClaudeCredentialAvailability(error: unknown): CredentialAvailability | undefined {
  return error && typeof error === 'object' ? credentialAvailability.get(error) : undefined;
}

interface FailureMetadata {
  status?: number;
  message?: string;
  name?: string;
  headers?: Headers;
}

class CredentialAttemptTimeoutError extends Error {
  constructor() {
    super('Claude credential request timed out');
    this.name = 'CredentialAttemptTimeoutError';
  }
}

export class CredentialsCoolingDownError extends Error {
  readonly headers: Headers;
  constructor(remainingMs: number, state: CredentialAvailability['state'] = 'cooling') {
    super('Claude credentials are cooling down');
    this.name = 'CredentialsCoolingDownError';
    credentialAvailability.set(this, { retryAfterMs: Math.max(1000, remainingMs), local: true, state });
    this.headers = new Headers({
      'retry-after': String(Math.max(1, Math.ceil(remainingMs / 1000))),
    });
  }
}

function metadata(error: unknown): FailureMetadata {
  return error && typeof error === 'object' ? error : {};
}

/**
 * A 400 that says THIS key's balance or spend cap is spent (rather than that the request is malformed).
 * Anthropic words a workspace/org cap as "You have reached your specified [workspace ]API usage limits".
 */
export const SPEND_LIMIT_REJECTION =
  /credit balance|insufficient (?:credits|balance)|spend(?:ing)?[ _-]limit|reached your (?:specified )?(?:workspace )?api usage limits?/i;

const MODEL_PERMISSION_REJECTION =
  /\bdo(?:es)? not have permission to (?:use|access) (?:this |the )?model\b|\b(?:do(?:es)? not have|no) access to (?:the )?model\b|\bnot (?:authorized|permitted|allowed) to (?:use|access) (?:the )?model\b|\b(?:access|permission) denied (?:to|for) (?:the )?model\b|\bmodel\b[^.\n]{0,160}\b(?:access denied|not (?:available|accessible|enabled|permitted|allowed))\b/i;

/** Model access is not an account-wide credential rejection. */
export function isClaudeModelPermissionRejection(error: unknown): boolean {
  const { status, message } = metadata(error);
  return status === 403 && MODEL_PERMISSION_REJECTION.test(message ?? '');
}

function retryable(error: unknown): boolean {
  const { status, message, name } = metadata(error);
  if (status !== undefined) {
    if ([401, 402, 403, 408, 409, 429].includes(status) || (status >= 500 && status <= 599)) return true;
    return status === 400 && SPEND_LIMIT_REJECTION.test(message ?? '');
  }
  return (
    error instanceof TypeError ||
    ['APIConnectionError', 'APIConnectionTimeoutError', 'CredentialAttemptTimeoutError'].includes(name ?? '')
  );
}

function cooldownMs(error: unknown, now: number): number {
  const { status, headers } = metadata(error);
  const base = status === 400 || status === 401 || status === 402 || status === 403 ? 300_000 : 60_000;
  const raw = headers?.get?.('retry-after');
  if (!raw) return base;
  const seconds = Number(raw);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - now;
  return Number.isFinite(delay) && delay >= 0 ? Math.max(1000, Math.min(86_400_000, delay)) : base;
}

function discardLateResult(result: unknown): void {
  if (!result || typeof result !== 'object' || !('controller' in result)) return;
  const controller = result.controller;
  if (controller && typeof controller === 'object' && 'abort' in controller && typeof controller.abort === 'function')
    controller.abort();
}

async function requestWithinBudget<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => reject(parentSignal?.reason ?? new DOMException('Request aborted', 'AbortError'));
    parentSignal?.addEventListener('abort', rejectAbort, { once: true });
    timer = setTimeout(() => {
      expired = true;
      reject(new CredentialAttemptTimeoutError());
      controller.abort();
    }, timeoutMs);
  });
  const pending = Promise.resolve().then(() => operation(signal));
  void pending.then(
    (value) => {
      if (expired || parentSignal?.aborted) discardLateResult(value);
    },
    () => undefined,
  );
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
    if (rejectAbort) parentSignal?.removeEventListener('abort', rejectAbort);
  }
}

/**
 * Attempts that timed out on one key while the request went on to another. The caller never sees them, so they are
 * counted here, on every way out of the request. When the request ends in an error, a timeout that is itself that
 * error is left to the streaming round (it classifies the thrown error). Every one counted here is recovered: the
 * pool cannot tell whether the user was served (the slot retries, the next provider answers), and a request that
 * ends with nobody answered is reported by the streaming round as an exhausted round.
 */
function reportKeyTimeouts(
  failures: readonly { error: unknown; timedOut: boolean; durationMs: number; limitMs: number }[],
  outcome: { ok: true } | { ok: false; error: unknown },
): void {
  for (const failure of failures) {
    if (!failure.timedOut) continue;
    if (!outcome.ok && failure.error === outcome.error) continue;
    reportTimeout({
      kind: 'claude_credential',
      elapsedMs: failure.durationMs,
      limitMs: failure.limitMs,
      recovered: true,
    });
  }
}

export function createClaudeCredentialPool(
  tokens: readonly (string | undefined)[],
  now: () => number = Date.now,
  isRequestRejection: (error: unknown) => boolean = () => false,
  isConnectionFailure: (error: unknown) => boolean = () => false,
  shouldCooldown: (error: unknown) => boolean = () => true,
) {
  const credentials = [...new Set(tokens.map((token) => token?.trim()).filter((token): token is string => !!token))];
  const unavailableUntil = new Map<string, number>();
  const failureVersion = new Map<string, number>();
  const recoveryProbes = new Set<string>();
  const available = (token: string) => (unavailableUntil.get(token) ?? 0) <= now() && !recoveryProbes.has(token);
  function availability(local: boolean): CredentialAvailability {
    if (credentials.some(available)) return { local, retryAfterMs: 0, state: 'ready' };
    if (credentials.some((token) => recoveryProbes.has(token))) return { local, retryAfterMs: 1000, state: 'probing' };
    const retryAfterMs = Math.max(
      1000,
      Math.min(...credentials.map((token) => (unavailableUntil.get(token) ?? 0) - now())),
    );
    return { local, retryAfterMs, state: 'cooling' };
  }
  const coolingError = () => {
    const current = availability(true);
    return new CredentialsCoolingDownError(current.retryAfterMs, current.state);
  };
  interface FailedAttempt {
    error: unknown;
    startedAt: number;
    durationMs: number;
    /** The attempt's own budget cut it; the request moved on to the next key. */
    timedOut: boolean;
    limitMs: number;
  }

  function recordCredentialFailure(token: string, error: unknown, version: number): void {
    if (shouldCooldown(error)) {
      unavailableUntil.set(token, Math.max(unavailableUntil.get(token) ?? 0, now() + cooldownMs(error, now())));
      failureVersion.set(token, (failureVersion.get(token) ?? 0) + 1);
    } else if ((failureVersion.get(token) ?? 0) === version) {
      unavailableUntil.delete(token);
    }
  }

  function clearExpiredFailureAfterResponse(token: string, error: unknown, version: number): void {
    const until = unavailableUntil.get(token);
    if (metadata(error).status === undefined || until === undefined || until > now()) return;
    if ((failureVersion.get(token) ?? 0) === version) unavailableUntil.delete(token);
  }

  async function attempt<T>(
    operation: (token: string, signal: AbortSignal) => Promise<T>,
    token: string,
    timeoutMs: number,
    options: ClaudeCredentialRequestOptions,
    previousFailure: FailedAttempt | undefined,
  ): Promise<{ ok: true; value: T } | { ok: false; failure: FailedAttempt }> {
    const version = failureVersion.get(token) ?? 0;
    const recovering = unavailableUntil.has(token);
    if (recovering) recoveryProbes.add(token);
    const attemptStartedAt = now();
    const attemptStarted = performance.now();
    try {
      const value = await requestWithinBudget(
        (signal) => {
          signal.throwIfAborted();
          if (previousFailure) options.onRetry?.(previousFailure);
          options.onHttpAttempt?.();
          return operation(token, signal);
        },
        options.signal,
        timeoutMs,
      );
      if ((failureVersion.get(token) ?? 0) === version) unavailableUntil.delete(token);
      return { ok: true, value };
    } catch (error) {
      options.signal?.throwIfAborted();
      if (isRequestRejection(error) || !(isConnectionFailure(error) || retryable(error))) {
        clearExpiredFailureAfterResponse(token, error, version);
        options.onCredentialFailure?.({ error, retryAtMs: unavailableUntil.get(token) ?? null });
        throw error;
      }
      // A timeout of a slice below the useful floor says nothing about the key (a healthy slow key misses it
      // too), so it rotates to the next key but must not cool the key for later full-budget requests.
      if (!(error instanceof CredentialAttemptTimeoutError && timeoutMs < MIN_USEFUL_ATTEMPT_MS))
        recordCredentialFailure(token, error, version);
      options.onCredentialFailure?.({ error, retryAtMs: unavailableUntil.get(token) ?? null });
      return {
        ok: false,
        failure: {
          error,
          startedAt: attemptStartedAt,
          durationMs: Math.max(0, performance.now() - attemptStarted),
          timedOut: error instanceof CredentialAttemptTimeoutError,
          limitMs: timeoutMs,
        },
      };
    } finally {
      if (recovering) recoveryProbes.delete(token);
    }
  }

  function throwFinalFailure(lastFailure: FailedAttempt | undefined): never {
    if (!lastFailure) throw coolingError();
    const error = lastFailure.error;
    if (credentials.length > 1 && error && typeof error === 'object') {
      credentialAvailability.set(error, availability(false));
    }
    throw error;
  }

  return {
    async run<T>(
      operation: (token: string, signal: AbortSignal) => Promise<T>,
      options: ClaudeCredentialRequestOptions,
    ): Promise<T> {
      options.signal?.throwIfAborted();
      if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
        throw new Error('Claude request budget must be positive');
      if (credentials.length === 0) throw new Error('Claude API token is not configured');
      const startedAt = performance.now();
      const attempted = new Set<string>();
      const failures: FailedAttempt[] = [];
      try {
        while (attempted.size < credentials.length) {
          options.signal?.throwIfAborted();
          const eligible = credentials.filter((token) => !attempted.has(token) && available(token));
          const token = eligible[0];
          if (!token) break;
          const lastFailure = failures.at(-1);
          const remaining = options.timeoutMs - (performance.now() - startedAt);
          if (remaining <= 0 && !lastFailure) throw new CredentialAttemptTimeoutError();
          // A sliver cannot complete a request and would cool a healthy key; keep the real failure instead.
          if (lastFailure && remaining < Math.min(options.timeoutMs / 4, MIN_USEFUL_ATTEMPT_MS)) break;
          attempted.add(token);
          const result = await attempt(operation, token, remaining / eligible.length, options, lastFailure);
          if (result.ok) {
            reportKeyTimeouts(failures, { ok: true });
            return result.value;
          }
          failures.push(result.failure);
        }
        return throwFinalFailure(failures.at(-1));
      } catch (error) {
        reportKeyTimeouts(failures, { ok: false, error });
        throw error;
      }
    },
  };
}
