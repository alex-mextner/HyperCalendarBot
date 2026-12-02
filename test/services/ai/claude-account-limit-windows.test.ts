// Claude accounts differ in which usage windows they have: some report a 5-hour and a 7-day window, some only a
// 7-day one, and since 2026-11-03 some report no 5-hour window at all. The bot never reads those windows — a key
// is judged only by the HTTP status and Retry-After it actually answers with — so an absent window must change
// nothing: the key stays eligible, nothing throws, nothing cools down. A 403 `oauth_not_allowed_for_organization`
// rejects that one credential's authentication: the pool fails over to the next credential and never replays it.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import OpenAI from 'openai';
import type { AiUsageEvent } from '../../../src/database/repositories/ai-usage.repository.ts';
import { createClaudeClient, withClaudeCredentials } from '../../../src/services/ai/claude-client-pool.ts';
import { resetModelRegistry } from '../../../src/services/ai/model-registry.ts';
import {
  admitProvider,
  providerCircuitClock,
  resetProviderCircuit,
} from '../../../src/services/ai/provider-circuit.ts';
import { isBlocked, resetEligibility } from '../../../src/services/ai/provider-eligibility.ts';
import { handleAttemptFailure } from '../../../src/services/ai/streaming/attempt-failure.ts';
import { describeFailure, settleCircuitAfterFailure } from '../../../src/services/ai/streaming/failure.ts';
import { admitSlot, createRoundState, runAdmittedAttempt } from '../../../src/services/ai/streaming/round-attempts.ts';
import { _resetStreamingUsageCompatibilityForTest, streamingSlot } from '../../../src/services/ai/streaming/slot.ts';
import { classifyProviderError } from '../../../src/services/ai/usage-classification.ts';
import { configureAiUsageRecording, flushAiUsageEvents } from '../../../src/services/ai/usage-recorder.ts';
import { classifyProviderError as classifyFailureForAlert } from '../../../src/utils/ai-provider-alert.ts';

const actualCircuitNow = providerCircuitClock.now;
const events: AiUsageEvent[] = [];
const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: 'user', content: 'synthetic read-only request' }];
const clientOptions = { baseURL: 'https://api.anthropic.com/v1', maxRetries: 0 };

/** The unified-limit headers a subscription account sends; the 5-hour pair is what some accounts no longer have. */
const WINDOW_HEADERS = {
  'no 5-hour window': {
    'anthropic-ratelimit-unified-status': 'allowed',
  },
  'only a 7-day window': {
    'anthropic-ratelimit-unified-status': 'allowed',
    'anthropic-ratelimit-unified-7d-utilization': '0.31',
    'anthropic-ratelimit-unified-7d-reset': '1793750400',
    'anthropic-ratelimit-unified-representative-claim': 'seven_day',
  },
  'both windows': {
    'anthropic-ratelimit-unified-status': 'allowed',
    'anthropic-ratelimit-unified-5h-utilization': '0.92',
    'anthropic-ratelimit-unified-5h-reset': '1793000000',
    'anthropic-ratelimit-unified-7d-utilization': '0.31',
    'anthropic-ratelimit-unified-7d-reset': '1793750400',
    'anthropic-ratelimit-unified-representative-claim': 'five_hour',
  },
} as const;

function sentRequest(input: string | URL | Request, init?: RequestInit): Request {
  return input instanceof Request ? new Request(input, init) : new Request(String(input), init);
}
function answer(headers: Record<string, string> = {}): Response {
  const chunks = [
    {
      id: 'synthetic',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'claude-synthetic',
      choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
    },
    {
      id: 'synthetic',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'claude-synthetic',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    },
  ];
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream', ...headers },
  });
}
function rejected(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ type: 'error', error: { type: 'forbidden', message } }), { status, headers });
}
function state() {
  return createRoundState(
    { messages, maxTokens: 64, fast: false, providerTimeoutMs: 2000, requestId: 'synthetic-request' },
    {},
  );
}
function invoke(client: OpenAI) {
  return withClaudeCredentials(
    client,
    (candidate, signal) =>
      candidate.chat.completions.create({ model: 'claude-synthetic', messages, max_tokens: 32 }, { signal }),
    { timeoutMs: 2000 },
  );
}

beforeEach(() => {
  events.length = 0;
  resetProviderCircuit();
  resetEligibility();
  resetModelRegistry();
  _resetStreamingUsageCompatibilityForTest();
  configureAiUsageRecording({
    insertMany(batch) {
      events.push(...batch);
    },
  });
});
afterEach(() => {
  configureAiUsageRecording(null);
  resetProviderCircuit();
  resetEligibility();
  resetModelRegistry();
  _resetStreamingUsageCompatibilityForTest();
  providerCircuitClock.now = actualCircuitNow;
});

for (const [shape, headers] of Object.entries(WINDOW_HEADERS)) {
  test(`an account with ${shape} answers on the real round path and its key stays eligible`, async () => {
    const sent: string[] = [];
    const client = createClaudeClient(['primary', 'backup'], {
      ...clientOptions,
      fetch: async (input, init) => {
        sent.push(sentRequest(input, init).headers.get('authorization') ?? '');
        return answer(headers);
      },
    });
    const slot = streamingSlot('Claude', 'claude', () => client, 'claude-synthetic', `windows-${shape}`);
    for (let round = 0; round < 2; round++) {
      const current = state();
      const attempt = admitSlot(current, slot);
      if (!attempt) throw new Error('expected admission');
      expect((await runAdmittedAttempt(current, attempt, 2000)).text).toBe('ok');
    }
    flushAiUsageEvents();
    // Both rounds used the primary key: nothing cooled it, benched the provider or skipped an attempt.
    expect(sent).toEqual(['Bearer primary', 'Bearer primary']);
    expect(isBlocked('claude', 'smart', true)).toBe(false);
    expect(events.filter((event) => event.skipReason !== null && event.skipReason !== undefined)).toEqual([]);
    const probe = admitSlot(state(), slot);
    if (!probe) throw new Error('expected admission');
    expect(admitProvider(probe.circuit).kind).toBe('allow');
  });

  test(`a 429 from an account with ${shape} rotates to the backup key exactly like any other 429`, async () => {
    const sent: string[] = [];
    const client = createClaudeClient(['primary', 'backup'], {
      ...clientOptions,
      fetch: async (input, init) => {
        const token = sentRequest(input, init).headers.get('authorization') ?? '';
        sent.push(token);
        return token === 'Bearer primary' ? rejected(429, 'synthetic rate limited', { ...headers }) : answer();
      },
    });
    const slot = streamingSlot('Claude', 'claude', () => client, 'claude-synthetic', `windows-429-${shape}`);
    const current = state();
    const attempt = admitSlot(current, slot);
    if (!attempt) throw new Error('expected admission');
    expect((await runAdmittedAttempt(current, attempt, 2000)).text).toBe('ok');
    expect(sent).toEqual(['Bearer primary', 'Bearer backup']);
  });
}

const OAUTH_REJECTION =
  'OAuth authentication is not allowed for this organization (oauth_not_allowed_for_organization)';

test('a 403 oauth_not_allowed_for_organization is an auth failure of that credential, never a transient one', async () => {
  const error = await (async () => {
    const client = createClaudeClient(['only'], {
      ...clientOptions,
      fetch: async () => rejected(403, OAUTH_REJECTION),
    });
    return invoke(client).then(
      () => null,
      (failure: unknown) => failure,
    );
  })();
  expect(error).toBeInstanceOf(OpenAI.APIError);
  expect(classifyProviderError(error, false)).toEqual({ errorClass: 'auth', httpStatus: 403 });
  expect(classifyFailureForAlert(error)).toBe('auth_failed');
});

test('a 403 oauth_not_allowed_for_organization fails over to the next credential and cools only the rejected one', async () => {
  const sent: string[] = [];
  const client = createClaudeClient(['oauth-token', 'api-key'], {
    ...clientOptions,
    fetch: async (input, init) => {
      const token = sentRequest(input, init).headers.get('authorization') ?? '';
      sent.push(token);
      return token === 'Bearer oauth-token' ? rejected(403, OAUTH_REJECTION) : answer();
    },
  });
  const slot = streamingSlot('Claude', 'claude', () => client, 'claude-synthetic', 'oauth-not-allowed');
  for (let round = 0; round < 2; round++) {
    const current = state();
    const attempt = admitSlot(current, slot);
    if (!attempt) throw new Error('expected admission');
    expect((await runAdmittedAttempt(current, attempt, 2000)).text).toBe('ok');
  }
  // The rejected credential is tried once; the second round goes straight to the working one.
  expect(sent).toEqual(['Bearer oauth-token', 'Bearer api-key', 'Bearer api-key']);
});

test('every credential rejected with oauth_not_allowed_for_organization opens the circuit once and benches nothing', async () => {
  let calls = 0;
  const client = createClaudeClient(['oauth-one', 'oauth-two'], {
    ...clientOptions,
    fetch: async () => {
      calls++;
      return rejected(403, OAUTH_REJECTION);
    },
  });
  const slot = streamingSlot('Claude', 'claude', () => client, 'claude-synthetic', 'oauth-not-allowed-all');
  const current = state();
  const attempt = admitSlot(current, slot);
  if (!attempt) throw new Error('expected admission');
  const error = await runAdmittedAttempt(current, attempt, 2000).then(
    () => null,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(OpenAI.APIError);
  handleAttemptFailure(current, attempt, error);
  settleCircuitAfterFailure(attempt.circuit, attempt.admission, error, describeFailure(slot, error), false);
  expect(calls).toBe(2);
  // Credential rejections are the circuit's to keep; eligibility (request-shaped limits) must stay silent.
  expect(isBlocked('claude', 'smart', true)).toBe(false);
  expect(admitProvider(attempt.circuit).kind).toBe('skip');
});
