// Lifecycle/failure-injection regressions: execute in established CI, not manually on workstation/server.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import OpenAI from 'openai';
import { z } from 'zod';
import { createProviderAccount, providerAccountAttemptAtMs } from '../../src/services/ai/provider-account.ts';
import { configureProviderCircuit, flushProviderCircuitNotices } from '../../src/services/ai/provider-circuit.ts';
import { resetEligibility } from '../../src/services/ai/provider-eligibility.ts';
import {
  beginProviderIncidentRound,
  finishProviderIncidentRound,
  observedProviderIncidentOutcome,
  recordProviderAccountAnswer,
  recordProviderAccountFailure,
  recordProviderChainFailure,
  recoverProviderAccountNotices,
  rememberProviderIncidentOutcome,
} from '../../src/services/ai/provider-incident.ts';
import { AllProvidersFailedError, aiStreamRound, providerClients } from '../../src/services/ai/streaming.ts';
import { createToolExposure } from '../../src/services/ai/tool-exposure.ts';
import { getToolDefinitions } from '../../src/services/ai/tools.ts';
import {
  hasChainAnswered,
  initProviderAlerts,
  isAiChainDown,
  reportAllProvidersFailed,
  reportProviderAnswered,
  resetProviderAlertState,
} from '../../src/utils/ai-provider-alert.ts';
import { jsonCodec } from '../../src/utils/json-codec.ts';
import {
  apiFailure,
  ask,
  claude,
  completion,
  createProviderAccountAlertHarness,
  nativeReply,
  runMeasuredSchemaRecovery,
  schemaRequest,
  sdkFailure,
} from '../helpers/provider-account-alert-harness.ts';

const harness = createProviderAccountAlertHarness();
const { messages, statePath, noticeStates, noticeFacts, firstNoticeFact } = harness;
beforeEach(harness.beforeTest);
afterEach(harness.afterTest);

test('committed opening failures keep notice ownership when a duplicate SQLite write would fail', async () => {
  const db = new Database(statePath());
  try {
    // The insert from the actual SDK/pool callback commits first. Only a later duplicate
    // for that same account attempt hits this fault; a different credential still inserts.
    db.exec(`CREATE TRIGGER reject_duplicate_account_failure
      BEFORE UPDATE ON provider_incident_account
      WHEN OLD.last_outcome = 'failure' AND NEW.last_outcome = 'failure'
        AND OLD.last_attempt_at = NEW.last_attempt_at
      BEGIN SELECT RAISE(ABORT, 'synthetic duplicate account persistence'); END`);
    claude(() => apiFailure());
    const result = await ask();
    await flushProviderCircuitNotices();
    expect(result.text).toBe('HF answer');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('#1');
    expect(messages[0]).toContain('#2');
    expect(messages[0]).toContain('Hugging Face');
    expect(
      db.query<{ count: number }, []>('SELECT count(*) AS count FROM provider_incident_account').get()?.count,
    ).toBe(2);
    expect(
      db
        .query<{ state: string; notice_state: string }, []>(
          "SELECT state, notice_state FROM provider_circuit WHERE provider = 'claude'",
        )
        .all(),
    ).toEqual([{ state: 'open', notice_state: 'none' }]);
    expect(noticeStates().map((notice) => notice.delivery_state)).toEqual(['sent']);
  } finally {
    db.close();
  }
});

test('a stale sibling failure cannot revoke a committed account notice after a newer pooled request answers', async () => {
  const secondaryEntered = Promise.withResolvers<void>();
  const releaseOlder = Promise.withResolvers<Response>();
  let secondaryCalls = 0;
  claude((slot) => {
    if (slot === 1) return apiFailure();
    secondaryCalls += 1;
    if (secondaryCalls === 1) {
      secondaryEntered.resolve();
      return releaseOlder.promise;
    }
    return completion('newer Claude secondary answer');
  });
  const older = ask();
  try {
    await Promise.race([
      secondaryEntered.promise,
      older.then(() => {
        throw new Error('Older request completed before the held secondary call');
      }),
    ]);
    const newer = await ask();
    expect(newer.text).toBe('newer Claude secondary answer');
    await flushProviderCircuitNotices();
    expect(messages).toHaveLength(0);
    releaseOlder.resolve(apiFailure());
    expect((await older).text).toBe('HF answer');
    await flushProviderCircuitNotices();
    expect(secondaryCalls).toBe(2);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('#1');
    expect(messages[0]).not.toContain('#2');
    expect(messages[0]).toContain('Hugging Face');
    expect(noticeFacts()).toHaveLength(1);
    expect(firstNoticeFact().account.credentialSlot).toBe(1);
    const db = new Database(statePath(), { readonly: true });
    try {
      expect(
        db
          .query<{ notice_state: string }, []>("SELECT notice_state FROM provider_circuit WHERE provider = 'claude'")
          .all(),
      ).toEqual([{ notice_state: 'none' }]);
    } finally {
      db.close();
    }
  } finally {
    releaseOlder.resolve(apiFailure());
    await older.catch(() => undefined);
  }
});

test('a failure while consuming an already opened stream still records its account once', async () => {
  delete process.env.CLAUDE_API_TOKEN2;
  const releaseFailure = Promise.withResolvers<void>();
  const partial = {
    id: 'synthetic',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'claude-alert-test',
    choices: [{ index: 0, delta: { content: 'discard this partial text' }, finish_reason: null }],
  };
  const response = new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(partial)}\n\n`));
        await releaseFailure.promise;
        controller.error(sdkFailure());
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  claude(() => response, 'openai', ['synthetic-primary']);
  try {
    const result = await aiStreamRound(
      { messages: [{ role: 'user', content: 'synthetic request' }], maxTokens: 100 },
      { onTextDelta: () => releaseFailure.resolve() },
    );
    await flushProviderCircuitNotices();
    expect(result.text).toBe('HF answer');
    expect(result.text).not.toContain('discard this partial text');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('#1');
    expect(messages[0]).not.toContain('#2');
    expect(messages[0]).toContain('Hugging Face');
    expect(noticeStates().map((notice) => notice.delivery_state)).toEqual(['sent']);
  } finally {
    releaseFailure.resolve();
  }
});

test('native Anthropic route uses actual key metadata and known email; two exhausted keys produce one round notice', async () => {
  process.env.CLAUDE_ACCOUNT_EMAIL = 'first@example.test';
  process.env.CLAUDE_ACCOUNT_EMAIL2 = 'second@example.test';
  claude(() => apiFailure(), 'native');
  const result = await ask();
  await flushProviderCircuitNotices();
  expect(result.text).toBe('HF answer');
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('first@example.test');
  expect(messages[0]).toContain('second@example.test');
  expect(messages[0]).toContain('native Messages');
  expect(messages[0]).toContain('Hugging Face');
  expect(messages[0]).toContain('ответ получен');
  expect(messages[0]).not.toContain('synthetic-primary');
  expect(messages[0]).not.toContain('synthetic-secondary');
  expect(noticeStates()[0]?.facts_json).not.toContain('credit balance');
});

test('actual native backup reply is confirmed only after the terminal Messages event', async () => {
  claude((slot) => (slot === 1 ? apiFailure() : nativeReply()), 'native');
  expect((await ask()).text).toBe('native answer');
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('#2');
  expect(messages[0]).toContain('native Messages');
});

test('a secondary-only configuration keeps original credential #2 and administrator language', async () => {
  delete process.env.CLAUDE_API_TOKEN;
  process.env.CLAUDE_ACCOUNT_EMAIL2 = 'backup@example.test';
  initProviderAlerts({
    botToken: 'synthetic',
    adminId: 1,
    adminLanguage: () => 'en',
    send: (text) => {
      messages.push(text);
    },
  });
  claude(() => apiFailure(), 'openai', [undefined, 'synthetic-secondary']);
  await ask();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('Claude · API key slot #2 (backup@example.test)');
  expect(messages[0]).toContain('Fallback: a usable response was received from Hugging Face');
  expect(messages[0]).not.toContain('Claude · API key slot #1');
});

test('cancellation after quota persists unconfirmed outcome and never starts the next provider', async () => {
  const controller = new AbortController();
  let hfCalls = 0;
  providerClients.hf = () =>
    new OpenAI({
      apiKey: 'synthetic-hf',
      maxRetries: 0,
      fetch: async () => {
        hfCalls++;
        return completion();
      },
    });
  claude((slot) => {
    if (slot === 1) return apiFailure();
    controller.abort(new DOMException('synthetic cancellation', 'AbortError'));
    throw controller.signal.reason;
  });
  await expect(ask(controller.signal)).rejects.toBeDefined();
  await flushProviderCircuitNotices();
  expect(hfCalls).toBe(0);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('запрос отменён');
  expect(messages[0]).not.toContain('ответ получен');
});

test('a different concurrent round success cannot turn this first failing round into a working fallback', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let backups = 0;
  claude(async (slot) => {
    if (slot === 1) return apiFailure();
    if (++backups === 1) {
      await gate;
      return completion('');
    }
    return completion('other round answer');
  });
  providerClients.hf = () =>
    new OpenAI({
      apiKey: 'synthetic-hf',
      maxRetries: 0,
      fetch: async () => apiFailure(500, 'synthetic temporary failure'),
    });
  const first = ask().catch((error: unknown) => error);
  // Wait only for this synthetic HTTP boundary, never for a real provider.
  for (let i = 0; backups === 0 && i < 100; i++) await Bun.sleep(1);
  try {
    expect(backups).toBe(1);
    expect((await ask()).text).toBe('other round answer');
    expect(messages).toHaveLength(0);
  } finally {
    release();
  }
  expect(await first).toBeInstanceOf(AllProvidersFailedError);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('цепочка исчерпана');
  expect(messages[0]).toContain('Hugging Face');
  expect(messages[0]).not.toContain('ответ получен');
});

test('partial EOF has a safe incomplete-stream cause instead of claiming the provider returned no text', async () => {
  const partial = {
    choices: [{ index: 0, delta: { content: 'private partial response marker' }, finish_reason: null }],
  };
  claude((slot) =>
    slot === 1
      ? apiFailure()
      : new Response(`data: ${JSON.stringify(partial)}\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
  );
  providerClients.hf = () =>
    new OpenAI({ apiKey: 'synthetic-hf', maxRetries: 0, fetch: async () => apiFailure(503, 'synthetic unavailable') });
  const error = await ask().catch((value: unknown) => value);
  expect(error).toBeInstanceOf(AllProvidersFailedError);
  if (!(error instanceof AllProvidersFailedError)) throw new Error('expected exhausted round');
  const partialFailure = error.failures.find((failure) => failure.providerId === 'claude');
  expect(partialFailure?.emptyResponse).toMatchObject({
    classification: 'incomplete_stream',
    chunkCount: 1,
    choiceCount: 1,
    finishReason: null,
  });
  expect(partialFailure?.message).toContain('stream ended without a terminal completion');
  expect(partialFailure?.message).not.toContain('no text and no tool calls');
  expect(JSON.stringify(partialFailure)).not.toContain('private partial response marker');
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).not.toContain('private partial response marker');
  expect(messages[0]).not.toContain('пригодный ответ получен');
});

test('clean EOF after partial text is not a verified backup; the next complete provider answers', async () => {
  claude((slot) =>
    slot === 1
      ? apiFailure()
      : new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial text' }, finish_reason: null }] })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
  );
  const result = await ask();
  await flushProviderCircuitNotices();
  expect(result.text).toBe('HF answer');
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('ответ получен от Hugging Face');
  expect(messages[0]).not.toContain('ответ получен от Claude');
});

test('OpenRouter model B success does not rearm a repeated model A quota notice', async () => {
  const account = createProviderAccount('openrouter', 'synthetic-router', 'https://openrouter.ai/api/v1', 1);
  const circuit = {
    key: 'model-a',
    provider: 'openrouter' as const,
    label: 'OpenRouter (model-a)',
    chain: 'smart' as const,
    managedAccountNotices: true,
  };
  for (let i = 0; i < 3; i++) {
    const round = beginProviderIncidentRound('smart');
    recordProviderAccountFailure(
      round,
      {
        account,
        model: 'model-a',
        startedAtMs: providerAccountAttemptAtMs(),
        error: sdkFailure(429, 'quota exceeded for this model'),
      },
      'smart',
      circuit,
    );
    recordProviderAccountAnswer(
      round,
      { account, model: 'model-b', startedAtMs: providerAccountAttemptAtMs() },
      'smart',
    );
    finishProviderIncidentRound(round, false);
    await flushProviderCircuitNotices();
  }
  expect(messages).toHaveLength(1);
  const recovery = beginProviderIncidentRound('smart');
  recordProviderAccountAnswer(
    recovery,
    { account, model: 'model-a', startedAtMs: providerAccountAttemptAtMs() },
    'smart',
  );
  finishProviderIncidentRound(recovery, false);
  const next = beginProviderIncidentRound('smart');
  recordProviderAccountFailure(
    next,
    {
      account,
      model: 'model-a',
      startedAtMs: providerAccountAttemptAtMs(),
      error: sdkFailure(429, 'quota exceeded for this model'),
    },
    'smart',
    circuit,
  );
  recordProviderAccountAnswer(next, { account, model: 'model-b', startedAtMs: providerAccountAttemptAtMs() }, 'smart');
  finishProviderIncidentRound(next, false);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(2);
});

test('quota exhaustion preserves SMART down state; a FAST-only recovery cannot mark SMART answered', async () => {
  claude(() => apiFailure());
  providerClients.hf = () => new OpenAI({ apiKey: 'synthetic-hf', maxRetries: 0, fetch: async () => apiFailure() });
  await expect(ask()).rejects.toBeInstanceOf(AllProvidersFailedError);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(isAiChainDown()).toBe(true);
  expect(hasChainAnswered()).toBe(false);
});

test('a late failed attempt cannot reopen a newer recovery, and an old success cannot close a newer incident', async () => {
  const account = createProviderAccount('claude', 'synthetic-primary', 'https://api.anthropic.com/v1/', 1);
  const circuit = {
    key: 'synthetic-circuit',
    provider: 'claude' as const,
    label: 'Claude',
    chain: 'smart' as const,
    managedAccountNotices: true,
  };
  const oldAt = providerAccountAttemptAtMs();
  const recovered = beginProviderIncidentRound('smart');
  recordProviderAccountAnswer(
    recovered,
    { account, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs() },
    'smart',
  );
  finishProviderIncidentRound(recovered, false);
  const late = beginProviderIncidentRound('smart');
  recordProviderAccountFailure(
    late,
    { account, model: 'claude-alert-test', startedAtMs: oldAt, error: sdkFailure() },
    'smart',
    circuit,
  );
  finishProviderIncidentRound(late, false);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(0);
  const fresh = beginProviderIncidentRound('smart');
  recordProviderAccountFailure(
    fresh,
    { account, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    circuit,
  );
  finishProviderIncidentRound(fresh, false);
  await flushProviderCircuitNotices();
  recordProviderAccountAnswer(late, { account, model: 'claude-alert-test', startedAtMs: oldAt }, 'smart');
  const repeated = beginProviderIncidentRound('smart');
  recordProviderAccountFailure(
    repeated,
    { account, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    circuit,
  );
  finishProviderIncidentRound(repeated, false);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
});

test('a previously announced legacy outage still reports recovery when later failures are covered by account notices', () => {
  initProviderAlerts({
    botToken: 'synthetic',
    adminId: 1,
    now: () => harness.clock,
    send: (text) => {
      messages.push(text);
    },
  });
  harness.clock += 61_000;
  const failures = [{ provider: 'HF', status: 503, message: 'synthetic unavailable' }];
  reportAllProvidersFailed(failures, 'smart');
  expect(messages).toHaveLength(1);
  reportAllProvidersFailed(failures, 'smart', { noticeManaged: true });
  expect(messages).toHaveLength(1);
  reportProviderAnswered('HF', 'smart');
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain('working again');
});

test('a new full outage after working fallback is announced once, survives restart, and rearms only after recovery', async () => {
  let hfFails = false;
  providerClients.hf = () =>
    new OpenAI({
      apiKey: 'synthetic-hf',
      maxRetries: 0,
      fetch: async () => (hfFails ? apiFailure(500, 'synthetic unavailable') : completion('HF answer')),
    });
  claude(() => apiFailure());
  expect((await ask()).text).toBe('HF answer');
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('ответ получен от Hugging Face');

  hfFails = true;
  await expect(ask()).rejects.toBeInstanceOf(AllProvidersFailedError);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain('AI не дал пригодного ответа');
  expect(messages[1]).not.toContain('исчерпан лимит или бюджет');
  expect(noticeStates().filter((row) => row.facts_json === '[]')).toHaveLength(1);
  expect(isAiChainDown()).toBe(true);

  configureProviderCircuit(statePath());
  resetProviderAlertState();
  initProviderAlerts({
    botToken: 'synthetic',
    adminId: 1,
    now: () => harness.clock,
    send: (text) => {
      messages.push(text);
    },
  });
  harness.clock += 61_000;
  await expect(ask()).rejects.toBeInstanceOf(AllProvidersFailedError);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(2);
  expect(isAiChainDown()).toBe(true);

  hfFails = false;
  harness.clock += 600_000;
  resetEligibility();
  expect((await ask()).text).toBe('HF answer');
  await flushProviderCircuitNotices();
  expect(isAiChainDown()).toBe(false);
  hfFails = true;
  await expect(ask()).rejects.toBeInstanceOf(AllProvidersFailedError);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(3);
  expect(messages.filter((text) => text.includes('Ограничение AI-аккаунта'))).toHaveLength(1);
});

test('a late older answer and a FAST answer cannot clear a newer SMART outage generation', async () => {
  const account = createProviderAccount('claude', 'synthetic-primary', 'https://api.anthropic.com/v1/', 1);
  const hf = createProviderAccount('hf', 'synthetic-hf', 'https://router.huggingface.co/v1', 1);
  const old = beginProviderIncidentRound('smart');
  const newer = beginProviderIncidentRound('smart');
  recordProviderAccountFailure(
    newer,
    { account, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    { key: 'fixture-generation', provider: 'claude', label: 'Claude', chain: 'smart' },
  );
  newer.outcome = { kind: 'exhausted', chain: 'smart', observedAtMs: harness.clock };
  expect(recordProviderChainFailure(newer)).toEqual({ managed: true, stale: false });
  finishProviderIncidentRound(newer, false);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(
    recordProviderAccountAnswer(
      old,
      { account: hf, model: 'hf-alert-test', startedAtMs: providerAccountAttemptAtMs() },
      'smart',
    ),
  ).toBe(false);
  finishProviderIncidentRound(old, false);
  const fast = beginProviderIncidentRound('fast');
  expect(
    recordProviderAccountAnswer(
      fast,
      { account: hf, model: 'hf-alert-fast', startedAtMs: providerAccountAttemptAtMs() },
      'fast',
    ),
  ).toBe(true);
  finishProviderIncidentRound(fast, false);
  configureProviderCircuit(statePath());
  const ongoing = beginProviderIncidentRound('smart');
  ongoing.outcome = { kind: 'exhausted', chain: 'smart', observedAtMs: harness.clock };
  expect(recordProviderChainFailure(ongoing)).toEqual({ managed: true, stale: false });
  finishProviderIncidentRound(ongoing, false);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  const db = new Database(statePath(), { readonly: true });
  try {
    expect(
      db.query<{ state: string }, [string]>('SELECT state FROM provider_incident_chain WHERE chain = ?').get('smart')
        ?.state,
    ).toBe('failed');
    expect(
      db.query<{ state: string }, [string]>('SELECT state FROM provider_incident_chain WHERE chain = ?').get('fast')
        ?.state,
    ).toBe('answered');
  } finally {
    db.close();
  }
});

for (const failureAt of ['allocation', 'settlement'] as const) {
  test(`a late provider answer cannot clear a newer outage when SQLite fails during generation ${failureAt}`, async () => {
    const gate = Promise.withResolvers<void>();
    let olderStarted = false;
    claude(async (_slot, init) => {
      if (schemaRequest(init).otherRequest) {
        olderStarted = true;
        await gate.promise;
        return completion('older successful response');
      }
      return apiFailure();
    });
    providerClients.hf = () =>
      new OpenAI({
        apiKey: 'synthetic-hf',
        maxRetries: 0,
        fetch: async () => apiFailure(503, 'synthetic unavailable'),
      });
    const locker = new Database(statePath());
    let locked = false;
    let older: ReturnType<typeof aiStreamRound> | undefined;
    try {
      if (failureAt === 'allocation') {
        locker.exec('BEGIN IMMEDIATE');
        locked = true;
      }
      older = aiStreamRound({
        messages: [{ role: 'user', content: 'other request' }],
        maxTokens: 100,
        requestId: 'older-generation-fixture',
      });
      if (locked) {
        locker.exec('ROLLBACK');
        locked = false;
      }
      for (let i = 0; !olderStarted && i < 200; i++) await Bun.sleep(1);
      expect(olderStarted).toBe(true);
      await expect(ask()).rejects.toBeInstanceOf(AllProvidersFailedError);
      await flushProviderCircuitNotices();
      expect(isAiChainDown()).toBe(true);
      expect(messages).toHaveLength(1);
      const beforeAnswer = locker
        .query<{ state: string; settled_generation: number }, []>(
          "SELECT state, settled_generation FROM provider_incident_chain WHERE chain = 'smart'",
        )
        .get();
      expect(beforeAnswer?.state).toBe('failed');
      if (failureAt === 'settlement') {
        locker.exec('BEGIN IMMEDIATE');
        locked = true;
      }
      gate.resolve();
      const result = await older;
      expect(result.text).toBe('older successful response');
      expect(result.completionEvidence).toBe('provider_terminal');
      expect(isAiChainDown()).toBe(true);
      expect(hasChainAnswered()).toBe(false);
      if (locked) {
        locker.exec('ROLLBACK');
        locked = false;
      }
      recoverProviderAccountNotices();
      await flushProviderCircuitNotices();
      expect(messages).toHaveLength(1);
      expect(
        locker
          .query<{ state: string; settled_generation: number }, []>(
            "SELECT state, settled_generation FROM provider_incident_chain WHERE chain = 'smart'",
          )
          .get(),
      ).toEqual(beforeAnswer);
    } finally {
      if (locked) locker.exec('ROLLBACK');
      gate.resolve();
      await older?.catch(() => undefined);
      locker.close();
    }
  }, 40_000);
}

test('an account-wide auth escalation does not erase an unresolved model quota or reannounce it after another model answers', async () => {
  const account = createProviderAccount('openrouter', 'synthetic-router', 'https://openrouter.ai/api/v1', 1);
  const circuit = {
    key: 'fixture-model-a',
    provider: 'openrouter' as const,
    label: 'OpenRouter',
    chain: 'smart' as const,
  };
  const failThenAnswerB = async (status: number, message: string) => {
    const round = beginProviderIncidentRound('smart');
    recordProviderAccountFailure(
      round,
      { account, model: 'model-a', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure(status, message) },
      'smart',
      circuit,
    );
    recordProviderAccountAnswer(
      round,
      { account, model: 'model-b', startedAtMs: providerAccountAttemptAtMs() },
      'smart',
    );
    finishProviderIncidentRound(round, false);
    await flushProviderCircuitNotices();
  };
  await failThenAnswerB(429, 'quota exceeded for this model');
  await failThenAnswerB(401, 'invalid api key');
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain('недоступна авторизация');
  await failThenAnswerB(429, 'quota exceeded for this model');
  expect(messages).toHaveLength(2);
  const recovery = beginProviderIncidentRound('smart');
  recordProviderAccountAnswer(
    recovery,
    { account, model: 'model-a', startedAtMs: providerAccountAttemptAtMs() },
    'smart',
  );
  finishProviderIncidentRound(recovery, false);
  await failThenAnswerB(429, 'quota exceeded for this model');
  expect(messages).toHaveLength(3);
});

test('model permission rejection stays usable on permitted models and cannot hide a later actual auth failure', async () => {
  let status = 403;
  claude((slot) =>
    slot === 1
      ? apiFailure(status, status === 403 ? 'API key does not have permission to use this model' : 'invalid api key')
      : completion(),
  );
  await ask();
  await ask();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(0);
  status = 401;
  await ask();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('недоступна авторизация');
  expect(messages[0]).toContain('#1');
});

test('a single Claude key denied on SMART can answer on FAST without an account auth notice, while real 401 still alerts', async () => {
  process.env.CLAUDE_API_TOKEN2 = '';
  const requestedModels: string[] = [];
  const requestCodec = jsonCodec(z.object({ model: z.string() }));
  let authenticationFails = false;
  claude(
    (_slot, init) => {
      const { model } = requestCodec.parse(String(init?.body));
      requestedModels.push(model);
      if (authenticationFails) return apiFailure(401, 'invalid api key');
      return model === 'claude-alert-test'
        ? apiFailure(403, 'API key does not have permission to use this model')
        : completion('permitted FAST model');
    },
    'openai',
    ['synthetic-primary'],
  );
  expect((await ask()).text).toBe('HF answer');
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(0);
  expect((await ask(undefined, true)).text).toBe('permitted FAST model');
  await flushProviderCircuitNotices();
  expect(requestedModels).toEqual(['claude-alert-test', 'claude-alert-fast']);
  expect(messages).toHaveLength(0);
  expect(noticeStates()).toHaveLength(0);

  authenticationFails = true;
  expect((await ask(undefined, true)).text).toBe('HF answer');
  await flushProviderCircuitNotices();
  expect(requestedModels).toEqual(['claude-alert-test', 'claude-alert-fast', 'claude-alert-fast']);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('недоступна авторизация');
  expect(messages[0]).toContain('ключ API #1');
});

test('ordinary per-key rate backoff absorbed by the sibling is silent, while a hard 429 uses the actual one-minute pool cooldown', async () => {
  for (let i = 0; i < 2; i++) {
    claude((slot) => (slot === 1 ? apiFailure(429, 'rate limit reached') : completion()));
    await ask();
    await flushProviderCircuitNotices();
  }
  expect(messages).toHaveLength(0);
  const before = Date.now();
  claude((slot) => (slot === 1 ? apiFailure(429, 'quota exceeded') : completion()));
  await ask();
  const after = Date.now();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  const fact = firstNoticeFact();
  expect(fact.retryAtMs).toBeGreaterThanOrEqual(before + 60_000);
  expect(fact.retryAtMs).toBeLessThanOrEqual(after + 60_000);
});

test('a single-key 400 budget response reports its known reset without inventing a local enforced retry pause', async () => {
  process.env.CLAUDE_API_TOKEN2 = '';
  let calls = 0;
  claude(
    () => {
      calls++;
      return apiFailure(
        400,
        'You have reached your specified API usage limits. You will regain access on 2099-09-01 at 00:00 UTC.',
      );
    },
    'openai',
    ['synthetic-primary'],
  );
  await ask();
  await ask();
  await flushProviderCircuitNotices();
  expect(calls).toBe(2);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('2099-09-01T00:00:00Z');
  expect(messages[0]).toContain('Локальная пауза перед следующей попыткой не подтверждена');
  const fact = firstNoticeFact();
  expect(fact.retryAtMs).toBeNull();
});

test('the production measured schema-recovery caller consolidates its actual fallback before the original deadline, isolated from another request', async () => {
  const schemaError = "attempted to call tool 'search_events' which was not in request.tools";
  let release = () => {};
  let retryStarted = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  claude(async (slot, init) => {
    if (slot === 1) return apiFailure();
    const request = schemaRequest(init);
    if (request.otherRequest) return completion('other request answer');
    if (!request.recovered) return apiFailure(400, schemaError);
    retryStarted = true;
    await gate;
    return completion('owned request backup');
  });
  providerClients.hf = () =>
    new OpenAI({
      apiKey: 'synthetic-hf',
      maxRetries: 0,
      fetch: async (_url, init) =>
        schemaRequest(init).otherRequest ? completion('other request answer') : apiFailure(400, schemaError),
    });
  const pending = runMeasuredSchemaRecovery();
  try {
    for (let i = 0; !retryStarted && i < 200; i++) await Bun.sleep(1);
    expect(retryStarted).toBe(true);
    await flushProviderCircuitNotices();
    expect(messages).toHaveLength(0);
    expect(noticeStates()[0]?.outcome_json).toBeNull();
    expect(isAiChainDown()).toBe(false);
    const other = await aiStreamRound({ messages: [{ role: 'user', content: 'other request' }], maxTokens: 100 });
    expect(other.text).toBe('other request answer');
    await flushProviderCircuitNotices();
    expect(messages).toHaveLength(0);
    expect(noticeStates()[0]?.outcome_json).toBeNull();
  } finally {
    release();
  }
  const { result } = await pending;
  expect(result.text).toBe('owned request backup');
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('пригодный ответ получен от Claude · ключ API #2');
  expect(messages[0]).not.toContain('AI не дал пригодного ответа');
  expect(noticeStates()[0]?.outcome_json).toContain('"kind":"answered"');
  expect(isAiChainDown()).toBe(false);
});

test('the production schema-recovery caller settles its earlier quota notice with the actual terminal safety stop', async () => {
  const schemaError = "attempted to call tool 'search_events' which was not in request.tools";
  const stop = { choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] };
  let hfCalls = 0;
  claude((slot, init) => {
    if (slot === 1) return apiFailure();
    if (!schemaRequest(init).recovered) return apiFailure(400, schemaError);
    return new Response(`data: ${JSON.stringify(stop)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  providerClients.hf = () =>
    new OpenAI({
      apiKey: 'synthetic-hf',
      maxRetries: 0,
      fetch: async () => {
        hfCalls++;
        return apiFailure(400, schemaError);
      },
    });
  await expect(runMeasuredSchemaRecovery()).rejects.toThrow('safety');
  await flushProviderCircuitNotices();
  expect(hfCalls).toBe(1);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('по правилам безопасности');
  expect(messages[0]).toContain('ключ API #2');
  expect(messages[0]).not.toContain('пригодный ответ получен');
  expect(noticeStates()[0]?.outcome_json).toContain('"kind":"blocked"');
  expect(isAiChainDown()).toBe(false);
  expect(hasChainAnswered()).toBe(false);
});

test('the production measured caller settles pending quota facts on cancellation before an uncooperative retry producer returns', async () => {
  const schemaError = "attempted to call tool 'search_events' which was not in request.tools";
  const controller = new AbortController();
  const reason = new DOMException('synthetic request cancelled', 'AbortError');
  let release = () => {};
  let retryStarted = false;
  let hfCalls = 0;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  claude(async (slot, init) => {
    if (slot === 1) return apiFailure();
    if (!schemaRequest(init).recovered) return apiFailure(400, schemaError);
    retryStarted = true;
    await gate;
    return completion('late response after cancellation');
  });
  providerClients.hf = () =>
    new OpenAI({
      apiKey: 'synthetic-hf',
      maxRetries: 0,
      fetch: async () => {
        hfCalls++;
        return apiFailure(400, schemaError);
      },
    });
  const pending = runMeasuredSchemaRecovery(controller).catch((error: unknown) => error);
  try {
    for (let i = 0; !retryStarted && i < 200; i++) await Bun.sleep(1);
    expect(retryStarted).toBe(true);
    expect(messages).toHaveLength(0);
    controller.abort(reason);
    expect(await pending).toBe(reason);
    await flushProviderCircuitNotices();
    expect(messages).toHaveLength(1);
    expect(noticeStates()[0]?.outcome_json).toContain('"reason":"cancelled"');
    expect(messages[0]).toContain('ключ API #2');
    expect(messages[0]).not.toContain('пригодный ответ получен');
    expect(hfCalls).toBe(1);
    expect(isAiChainDown()).toBe(false);
  } finally {
    release();
  }
  await Bun.sleep(0);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(noticeStates()[0]?.outcome_json).toContain('"reason":"cancelled"');
});

test('two request owners sharing an AbortSignal reason retain their own observed account context', () => {
  const reason = new DOMException('shared synthetic cancellation', 'AbortError');
  const first = beginProviderIncidentRound('smart', 'first-owner');
  const second = beginProviderIncidentRound('smart', 'second-owner');
  const firstAccount = createProviderAccount('claude', 'synthetic-primary', 'https://api.anthropic.com/v1/', 1);
  const secondAccount = createProviderAccount('claude', 'synthetic-secondary', 'https://api.anthropic.com/v1/', 2);
  for (const [round, account] of [
    [first, firstAccount],
    [second, secondAccount],
  ] as const) {
    round.outcome = { kind: 'unconfirmed', chain: 'smart', observedAtMs: harness.clock, reason: 'cancelled' };
    round.lastAttempt = { account, model: 'claude-alert-test', chain: 'smart', state: 'unconfirmed', status: null };
    rememberProviderIncidentOutcome(reason, round);
  }
  const firstOutcome = observedProviderIncidentOutcome(reason, first);
  const secondOutcome = observedProviderIncidentOutcome(reason, second);
  expect(firstOutcome?.kind).toBe('unconfirmed');
  expect(secondOutcome?.kind).toBe('unconfirmed');
  if (firstOutcome?.kind === 'answered' || secondOutcome?.kind === 'answered') throw new Error('wrong outcome');
  expect(firstOutcome?.lastAttempt?.account.key).toBe(firstAccount.key);
  expect(secondOutcome?.lastAttempt?.account.key).toBe(secondAccount.key);
  finishProviderIncidentRound(first, true);
  finishProviderIncidentRound(second, true);
});

test('cancellation after schema reveal but before the next streaming round still settles the request-owned pending notice', async () => {
  const schemaError = "attempted to call tool 'search_events' which was not in request.tools";
  const controller = new AbortController();
  const reason = new DOMException('synthetic request cancelled before retry', 'AbortError');
  const exposure = createToolExposure(getToolDefinitions('text'));
  const reveal = exposure.reveal.bind(exposure);
  exposure.reveal = (name) => {
    const changed = reveal(name);
    if (changed) controller.abort(reason);
    return changed;
  };
  let retryCalls = 0;
  claude((slot, init) => {
    if (schemaRequest(init).recovered) retryCalls++;
    return slot === 1 ? apiFailure() : apiFailure(400, schemaError);
  });
  providerClients.hf = () =>
    new OpenAI({ apiKey: 'synthetic-hf', maxRetries: 0, fetch: async () => apiFailure(400, schemaError) });
  await expect(runMeasuredSchemaRecovery(controller, exposure)).rejects.toBe(reason);
  await flushProviderCircuitNotices();
  expect(retryCalls).toBe(0);
  expect(messages).toHaveLength(1);
  expect(noticeStates()[0]?.outcome_json).toContain('"reason":"cancelled"');
  expect(isAiChainDown()).toBe(false);
});

test('schema recovery that finally fails without another schema rejection sends one grouped account/outage notice', async () => {
  const schemaError = "attempted to call tool 'search_events' which was not in request.tools";
  const response = (init?: RequestInit) =>
    schemaRequest(init).recovered ? apiFailure(503, 'synthetic unavailable') : apiFailure(400, schemaError);
  claude((slot, init) => (slot === 1 ? apiFailure() : response(init)));
  providerClients.hf = () =>
    new OpenAI({ apiKey: 'synthetic-hf', maxRetries: 0, fetch: async (_url, init) => response(init) });
  await expect(runMeasuredSchemaRecovery()).rejects.toBeInstanceOf(AllProvidersFailedError);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(noticeStates()).toHaveLength(1);
  expect(noticeStates()[0]?.outcome_json).toContain('"kind":"exhausted"');
  expect(messages[0]).not.toContain('пригодный ответ получен');
  expect(isAiChainDown()).toBe(true);
});

test('an abandoned deferred caller reaches its original deadline and a later known answer cannot edit that historical unknown notice', async () => {
  const schemaError = "attempted to call tool 'search_events' which was not in request.tools";
  let recovered = false;
  claude((slot) => (slot === 1 ? apiFailure() : recovered ? completion('late backup') : apiFailure(400, schemaError)));
  providerClients.hf = () =>
    new OpenAI({ apiKey: 'synthetic-hf', maxRetries: 0, fetch: async () => apiFailure(400, schemaError) });
  const failure = await aiStreamRound({
    messages: [{ role: 'user', content: 'synthetic request' }],
    maxTokens: 100,
    deferOutageAlert: true,
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AllProvidersFailedError);
  if (!(failure instanceof AllProvidersFailedError)) throw new Error('expected deferred failure');
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(0);
  harness.clock += 30_001;
  recoverProviderAccountNotices();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  const historical = noticeStates()[0]?.outcome_json;
  expect(historical).toContain('"kind":"unconfirmed"');
  recovered = true;
  const late = await ask();
  expect(late.text).toBe('late backup');
  failure.settleDeferredOutage({ kind: 'answered', result: late, noticeCovered: false });
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(noticeStates()[0]?.outcome_json).toBe(historical);
});

test('a locally capped backup keeps its usable text but does not claim terminal provider recovery or start another fallback', async () => {
  let hfCalls = 0;
  providerClients.hf = () =>
    new OpenAI({
      apiKey: 'synthetic-hf',
      maxRetries: 0,
      fetch: async () => {
        hfCalls++;
        return completion('HF answer');
      },
    });
  const partial = { choices: [{ index: 0, delta: { content: 'synthetic word '.repeat(200) }, finish_reason: null }] };
  const terminal = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
  claude((slot) =>
    slot === 1
      ? apiFailure()
      : new Response(`data: ${JSON.stringify(partial)}\n\ndata: ${JSON.stringify(terminal)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
  );
  const result = await ask();
  expect(result.text).toContain('synthetic word');
  expect(result.finishReason).toBe('length');
  expect(result.completionEvidence).toBe('local_limit');
  expect(hasChainAnswered()).toBe(false);
  expect(hfCalls).toBe(0);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('локальным лимитом');
  expect(messages[0]).toContain('ключ API #2');
  expect(messages[0]).not.toContain('пригодный ответ получен');
  expect(noticeStates()[0]?.outcome_json).toContain('"reason":"output_limit"');
  const secondary = createProviderAccount('claude', 'synthetic-secondary', 'https://api.anthropic.com/v1/', 2);
  const db = new Database(statePath(), { readonly: true });
  try {
    expect(db.query('SELECT * FROM provider_incident_observation WHERE account_key = ?').get(secondary.key)).toBeNull();
  } finally {
    db.close();
  }
});

test('a safety stop is terminal and is described explicitly rather than as working fallback or restart', async () => {
  let hfCalls = 0;
  providerClients.hf = () =>
    new OpenAI({
      apiKey: 'synthetic-hf',
      maxRetries: 0,
      fetch: async () => {
        hfCalls++;
        return completion();
      },
    });
  const stop = { choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] };
  claude((slot) =>
    slot === 1
      ? apiFailure()
      : new Response(`data: ${JSON.stringify(stop)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
  );
  await expect(ask()).rejects.toThrow();
  await flushProviderCircuitNotices();
  expect(hfCalls).toBe(0);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('по правилам безопасности');
  expect(messages[0]).not.toContain('процесс перезапущен');
  expect(messages[0]).not.toContain('ответ получен');
});
