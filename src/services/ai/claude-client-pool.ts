// Select healthy Claude credentials while keeping per-attempt accounting and transport identity.
import OpenAI, { type ClientOptions } from 'openai';
import {
  type ClaudeCredentialRequestOptions,
  createClaudeCredentialPool,
  isClaudeModelPermissionRejection,
} from './claude-credential-pool.ts';
import {
  createProviderAccount,
  diagnosticClientModel,
  type ProviderAccountAttempt,
  type ProviderAccountFailure,
  providerAccountAttemptAtMs,
  providerAccountOf,
  registerProviderAccount,
} from './provider-account.ts';
import { MODERATION_REJECTION } from './usage-classification.ts';

function isRequestRejection(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  return (
    error instanceof OpenAI.APIError &&
    ((error.status === 403 && MODERATION_REJECTION.test(error.message)) ||
      (error.status === 429 &&
        /request (?:is )?too (?:large|big)|context (?:length|window)|maximum (?:context|input)/i.test(error.message)))
  );
}

const registered = new WeakMap<
  OpenAI,
  {
    pool: ReturnType<typeof createClaudeCredentialPool>;
    clientFor: (token: string) => OpenAI;
  }
>();

/** Clients whose only usable credential cannot be sent as an Authorization header. */
const headerInvalid = new WeakSet<OpenAI>();
const nativeClients = new WeakSet<OpenAI>();

export function usesNativeClaude(client: OpenAI): boolean {
  return nativeClients.has(client);
}

/** Both credentials scope durable circuits; adding/rotating a backup must invalidate an old exhausted circuit. */
export function claudeCredentialScope(primary?: string, secondary?: string): string | undefined {
  const tokens = [
    ...new Set([primary, secondary].map((token) => token?.trim()).filter((token): token is string => !!token)),
  ];
  return tokens.length ? tokens.join('\0') : undefined;
}

/**
 * The SDK builds `Authorization: Bearer <key>` through Headers, which rejects CR/LF/NUL and non-Latin-1 text.
 * The explicit check additionally rejects C0 controls (incl. SOH/US/TAB inside the token) and DEL, which Headers
 * accepts but the HTTP transport rejects with a 400 invalid header value.
 */
function isHeaderSafe(token: string): boolean {
  if ([...token].some((char) => char < ' ' || char === '\u007f')) return false;
  try {
    new Headers().append('authorization', `Bearer ${token}`);
    return true;
  } catch {
    return false;
  }
}

/** Create ordinary SDK clients per credential; retain the exact endpoint, headers and zero SDK retries. */
export function createClaudeClient(
  tokens: readonly (string | undefined)[],
  options: Omit<ClientOptions, 'apiKey'>,
  transport: 'native' | 'openai' = 'openai',
  accountEmails: readonly (string | undefined)[] = [],
  redactionCredentials: readonly (string | undefined)[] = [],
): OpenAI {
  const distinct = [...new Set(tokens.map((token) => token?.trim()).filter((token): token is string => !!token))];
  const firstDistinct = distinct[0];
  if (!firstDistinct) throw new Error('Claude API token is not configured');
  const clients = new Map<string, OpenAI>();
  const clientFor = (token: string): OpenAI => {
    let client = clients.get(token);
    if (!client) {
      client = new OpenAI({
        ...options,
        apiKey: token,
        maxRetries: 0,
        ...(transport === 'native' ? { logLevel: 'off' } : {}),
      });
      const originalSlot = tokens.findIndex((configured) => configured?.trim() === token);
      registerProviderAccount(
        client,
        createProviderAccount(
          'claude',
          token,
          client.baseURL,
          originalSlot + 1,
          accountEmails[originalSlot],
          transport,
          [...tokens, ...redactionCredentials],
        ),
        [...tokens, ...redactionCredentials],
      );
      if (transport === 'native') nativeClients.add(client);
      clients.set(token, client);
    }
    return client;
  };
  // A header-invalid token fails inside the SDK with a raw TypeError that is indistinguishable from a
  // request-body serialization error, so it must never reach the pool; the value is deliberately not logged.
  const usable = distinct.length > 1 ? distinct.filter(isHeaderSafe) : [];
  // One usable credential (one configured, or one left after filtering) keeps the single-key SDK/caller
  // timeout and error behavior: no pool, no local cooldown. With none usable the client is marked and every
  // request fails before the SDK builds its header: Bun 1.4.2's header TypeError echoes the rejected value.
  const chosen = usable.length === 1 ? (usable[0] ?? firstDistinct) : firstDistinct;
  const first = clientFor(chosen);
  if (usable.length < 2 && !isHeaderSafe(chosen)) headerInvalid.add(first);
  if (usable.length > 1)
    registered.set(first, {
      pool: createClaudeCredentialPool(
        usable,
        Date.now,
        isRequestRejection,
        (error) => error instanceof OpenAI.APIConnectionError,
        (error) => !(error instanceof OpenAI.APIError && isClaudeModelPermissionRejection(error)),
      ),
      clientFor,
    });
  return first;
}

export interface ClaudeClientRequestOptions extends ClaudeCredentialRequestOptions {
  model?: string;
  onAccountAttempt?: (attempt: ProviderAccountAttempt) => void;
  onAccountFailure?: (failure: ProviderAccountFailure) => void;
}

/** Only registered Claude clients rotate; other providers and existing test doubles stay ordinary requests. */
export async function withClaudeCredentials<T>(
  client: OpenAI,
  operation: (client: OpenAI, signal: AbortSignal | undefined) => Promise<T>,
  options: ClaudeClientRequestOptions,
): Promise<T> {
  const entry = registered.get(client);
  let pendingFailure: ProviderAccountFailure | undefined;
  const observedOperation = async (candidate: OpenAI, signal: AbortSignal | undefined): Promise<T> => {
    pendingFailure = undefined;
    signal?.throwIfAborted();
    const account = providerAccountOf(candidate);
    const attempt = account
      ? {
          account,
          model: diagnosticClientModel(candidate, options.model ?? 'unknown'),
          startedAtMs: providerAccountAttemptAtMs(),
        }
      : undefined;
    if (attempt) options.onAccountAttempt?.(attempt);
    try {
      return await operation(candidate, signal);
    } catch (error) {
      if (attempt && !signal?.aborted && !options.signal?.aborted) {
        const failure = { ...attempt, error };
        if (entry) pendingFailure = failure;
        else options.onAccountFailure?.(failure);
      }
      throw error;
    }
  };
  if (!entry) {
    options.signal?.throwIfAborted();
    if (headerInvalid.has(client)) throw new TypeError('Claude API token is not a valid HTTP header value');
    options.onHttpAttempt?.();
    return observedOperation(client, options.signal);
  }
  return entry.pool.run((token, signal) => observedOperation(entry.clientFor(token), signal), {
    ...options,
    onCredentialFailure: (cooldown) => {
      const failure = pendingFailure;
      pendingFailure = undefined;
      if (failure && failure.error === cooldown.error && !options.signal?.aborted)
        options.onAccountFailure?.({
          ...failure,
          ...(cooldown.retryAtMs === null ? {} : { retryAtMs: cooldown.retryAtMs }),
        });
      options.onCredentialFailure?.(cooldown);
    },
  });
}
