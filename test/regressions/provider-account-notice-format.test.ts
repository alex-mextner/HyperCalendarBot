// Lifecycle/failure-injection regressions: execute in established CI, not manually on workstation/server.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createProviderAccount } from '../../src/services/ai/provider-account.ts';
import { flushProviderCircuitNotices } from '../../src/services/ai/provider-circuit.ts';
import type { ProviderIncidentFact, ProviderIncidentOutcome } from '../../src/services/ai/provider-incident-types.ts';
import { renderProviderAccountNotice } from '../../src/utils/provider-account-notice.ts';
import { quotaResetHint, zonedQuotaResetAt } from '../../src/utils/quota-reset.ts';
import {
  apiFailure,
  ask,
  claude,
  completion,
  createProviderAccountAlertHarness,
} from '../helpers/provider-account-alert-harness.ts';

const harness = createProviderAccountAlertHarness();
const { messages, noticeStates, firstNoticeFact } = harness;
beforeEach(harness.beforeTest);
afterEach(harness.afterTest);

test('an invalid configured email uses its original key slot without displaying the invalid label', async () => {
  process.env.CLAUDE_ACCOUNT_EMAIL = 'owner@team..example.com';
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  await ask();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('#1');
  expect(messages[0]).not.toContain('owner@team..example.com');
  expect(firstNoticeFact().account.email).toBeNull();
});

test('other configured credentials accidentally placed in model/email metadata are never displayed', async () => {
  process.env.CLAUDE_MODEL = 'synthetic-secondary';
  process.env.CLAUDE_ACCOUNT_EMAIL = 'synthetic-secondary@example.test';
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  await ask();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('#1');
  expect(messages[0]).not.toContain('synthetic-primary');
  expect(messages[0]).not.toContain('synthetic-secondary');
  expect(noticeStates()[0]?.facts_json).not.toContain('synthetic-secondary');
});

test('known reset keeps its explicit zone; a zoneless hint does not invent one', async () => {
  claude(() => apiFailure(429, 'Weekly/Monthly Limit Exhausted, quota resets at 2099-09-03 08:00:00'));
  await ask();
  await flushProviderCircuitNotices();
  expect(messages[0]).toContain('2099-09-03 08:00:00');
  expect(messages[0]).toContain('часовой пояс не указан');
  expect(messages[0]).not.toContain('Belgrade');
});

test('long safe metadata remains one bounded Telegram message with every credential ordinal and model', () => {
  const host = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.example.test`;
  const model = `model-${'m'.repeat(150)}`;
  const accounts = [
    createProviderAccount('claude', 'synthetic-a', `https://${host}/v1`, 1, `${'a'.repeat(64)}@example.test`),
    createProviderAccount('claude', 'synthetic-b', `https://${host}/v1`, 2, `${'b'.repeat(64)}@example.test`),
    createProviderAccount('zai', 'synthetic-c', `https://${host}/coding/v1`, 1),
    createProviderAccount('hf', 'synthetic-d', `https://${host}/v1`, 1),
    createProviderAccount('openrouter', 'synthetic-e', `https://${host}/v1`, 1),
  ];
  const facts: ProviderIncidentFact[] = accounts.map((account) => ({
    account,
    model,
    chain: 'role:orchestrator',
    failureClass: 'quota_exhausted',
    failureScope: 'model',
    status: 429,
    resetHint: '2099-09-03 08:00:00',
    retryAtMs: harness.clock + 60_000,
    observedAtMs: harness.clock,
  }));
  const winner = accounts[4];
  if (!winner) throw new Error('fixture account missing');
  for (const lang of ['ru', 'en'] as const) {
    const text = renderProviderAccountNotice(
      {
        facts,
        outcome: { kind: 'answered', account: winner, model, chain: 'role:orchestrator', observedAtMs: harness.clock },
      },
      lang,
    );
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain('#2');
    expect(text).toContain('Claude');
    expect(text).toContain('OpenRouter');
    expect(text).toContain('Hugging Face');
    expect(text).toContain('z.ai');
    expect(text).toContain(model);
    expect(text).not.toContain('synthetic-a');
  }
});

test('documented Anthropic spend-cap regain-access UTC date is shown exactly and can schedule a retry', async () => {
  harness.clock = Date.parse('2026-08-31T22:00:00Z');
  const message =
    'You have reached your specified API usage limits. You will regain access on 2026-09-01 at 00:00 UTC.';
  expect(quotaResetHint(message)).toBe('2026-09-01T00:00:00Z');
  expect(zonedQuotaResetAt(quotaResetHint(message))).toBe(Date.parse('2026-09-01T00:00:00Z'));
  expect(quotaResetHint('You will regain access on 2026-09-01 at 00:00.')).toBeNull();
  expect(quotaResetHint('You will regain access on 2026-02-30 at 00:00 UTC.')).toBeNull();
  claude(() => apiFailure(429, message));
  await ask();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('2026-09-01T00:00:00Z');
  expect(messages[0]).not.toContain('Время обновления лимита провайдер не сообщил');
  expect(messages[0]).not.toContain('часовой пояс не указан');
});

test('an overprecision provider reset is rejected before storage and cannot overflow the Telegram notice', async () => {
  const oversized = `2099-09-03T08:00:00.${'1'.repeat(12_000)}Z`;
  expect(quotaResetHint(`quota will reset at ${oversized}`)).toBeNull();
  expect(zonedQuotaResetAt(oversized)).toBeNull();
  claude((slot) =>
    slot === 1 ? apiFailure(402, `credit balance is too low; quota will reset at ${oversized}`) : completion(),
  );
  await ask();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]?.length).toBeLessThanOrEqual(4096);
  expect(messages[0]).toContain('Время обновления лимита провайдер не сообщил');
  const fact = firstNoticeFact();
  expect(fact.resetHint).toBeNull();
});

test('six grouped facts including same-credential quota-to-auth escalation preserve identities, resets and outcome within Telegram limit', () => {
  const host = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.example.test`;
  const modelA = `model-${'m'.repeat(150)}`;
  const modelB = `model-${'n'.repeat(150)}`;
  const accounts = [
    createProviderAccount('claude', 'synthetic-a', `https://${host}/v1`, 1),
    createProviderAccount('claude', 'synthetic-b', `https://${host}/v1`, 2),
    createProviderAccount('zai', 'synthetic-c', `https://${host}/coding/v1`, 1),
    createProviderAccount('hf', 'synthetic-d', `https://${host}/v1`, 1),
    createProviderAccount('openrouter', 'synthetic-e', `https://${host}/v1`, 1),
  ];
  const last = accounts[4];
  if (!last) throw new Error('fixture account missing');
  const knownReset = '2099-09-03T08:00:00.123456789+08:00';
  for (const resetHint of [knownReset, `2099-09-03T08:00:00.${'7'.repeat(12_000)}Z`]) {
    const facts: ProviderIncidentFact[] = accounts.map((account) => ({
      account,
      model: modelA,
      chain: 'role:orchestrator',
      failureClass: 'quota_exhausted',
      failureScope: 'model',
      status: 429,
      resetHint,
      retryAtMs: harness.clock + 60_000,
      observedAtMs: harness.clock,
    }));
    facts.push({
      account: last,
      model: modelB,
      chain: 'role:orchestrator',
      failureClass: 'auth_failed',
      failureScope: 'account',
      status: 401,
      resetHint: null,
      retryAtMs: harness.clock + 300_000,
      observedAtMs: harness.clock,
    });
    for (const lang of ['ru', 'en'] as const) {
      const text = renderProviderAccountNotice(
        {
          facts,
          outcome: {
            kind: 'exhausted',
            chain: 'smart',
            observedAtMs: harness.clock,
            lastAttempt: { account: last, model: modelB, chain: 'role:orchestrator', state: 'failed', status: 401 },
          },
        },
        lang,
      );
      expect(text.length).toBeLessThanOrEqual(4096);
      for (const expected of [
        'Claude',
        'z.ai',
        'Hugging Face',
        'OpenRouter',
        '#1',
        '#2',
        modelA,
        modelB,
        'HTTP 401',
        'HTTP 429',
      ])
        expect(text).toContain(expected);
      expect(text).toContain(
        lang === 'ru' ? 'Резерв не дал пригодного ответа' : 'Fallback produced no usable response',
      );
      if (resetHint === knownReset) expect(text).toContain(knownReset);
      else expect(text).not.toContain('7'.repeat(100));
      expect(text).not.toContain('synthetic-');
    }
  }
});

function fifteenFacts(reset: string, observedAtMs: number): ProviderIncidentFact[] {
  const host = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.example.test`;
  const accounts = [
    createProviderAccount('claude', 'synthetic-a', `https://${host}/v1`, 1),
    createProviderAccount('claude', 'synthetic-b', `https://${host}/v1`, 2),
    createProviderAccount('zai', 'synthetic-c', `https://${host}/coding/v1`, 1),
    createProviderAccount('hf', 'synthetic-d', `https://${host}/v1`, 1),
    createProviderAccount('openrouter', 'synthetic-e', `https://${host}/v1`, 1),
  ];
  const restrictions = [
    { failureClass: 'quota_exhausted', failureScope: 'model', status: 429 },
    { failureClass: 'quota_exhausted', failureScope: 'account', status: 402 },
    { failureClass: 'auth_failed', failureScope: 'account', status: 401 },
  ] as const;
  return accounts.flatMap((account, i) =>
    restrictions.map((restriction, j) => ({
      account,
      model: `model-${i}-${j}-${'m'.repeat(150)}`,
      chain: 'role:orchestrator',
      ...restriction,
      resetHint: restriction.failureClass === 'quota_exhausted' ? reset : null,
      retryAtMs: observedAtMs + 60_000,
      observedAtMs: observedAtMs,
    })),
  );
}

function fifteenOutcomes(last: ProviderIncidentFact, observedAtMs: number): ProviderIncidentOutcome[] {
  const lastAttempt = {
    account: last.account,
    model: last.model,
    chain: 'role:orchestrator',
    state: 'failed' as const,
    status: 401,
  };
  return [
    {
      kind: 'answered' as const,
      account: last.account,
      model: last.model,
      chain: 'role:orchestrator',
      observedAtMs: observedAtMs,
    },
    { kind: 'exhausted' as const, chain: 'smart', observedAtMs: observedAtMs, lastAttempt },
    {
      kind: 'unconfirmed' as const,
      reason: 'interrupted' as const,
      chain: 'smart',
      observedAtMs: observedAtMs,
      lastAttempt,
    },
    {
      kind: 'unconfirmed' as const,
      reason: 'output_limit' as const,
      chain: 'smart',
      observedAtMs: observedAtMs,
      lastAttempt,
    },
  ];
}

function assertEnvelopeNotice(
  facts: ProviderIncidentFact[],
  outcome: ProviderIncidentOutcome,
  reset: string,
  lang: 'ru' | 'en',
  observedAtMs: number,
): void {
  const text = renderProviderAccountNotice({ facts, outcome }, lang);
  expect(text.length).toBeLessThanOrEqual(4096);
  for (const fact of facts) expect(text).toContain(fact.model);
  for (const identity of ['Claude', 'z.ai', 'Hugging Face', 'OpenRouter', '#1', '#2']) expect(text).toContain(identity);
  expect(text).toContain(reset);
  expect(text).toContain('example.test');
  expect(text).toContain(new Date(observedAtMs).toISOString());
  if (outcome.kind === 'answered')
    expect(text).toContain(
      lang === 'ru' ? 'Резерв: пригодный ответ получен от' : 'Fallback: a usable response was received from',
    );
  else if (outcome.kind === 'exhausted')
    expect(text).toContain(lang === 'ru' ? 'Резерв: пригодного ответа нет' : 'Fallback: no usable response');
  else expect(text).toContain(lang === 'ru' ? 'Резерв не подтверждён' : 'Fallback unconfirmed');
  expect(text).not.toContain('synthetic-');
}

test('the supported fifteen-fact account and scope envelope keeps every full model, reset and actual result in one message', () => {
  for (const reset of ['2099-09-03T08:00:00.123456789+08:00', '2099-09-03T08:00:00.123456789']) {
    const facts = fifteenFacts(reset, harness.clock);
    const last = facts[14];
    if (!last) throw new Error('fixture fact missing');
    for (const outcome of fifteenOutcomes(last, harness.clock))
      for (const lang of ['ru', 'en'] as const) assertEnvelopeNotice(facts, outcome, reset, lang, harness.clock);
  }
});
