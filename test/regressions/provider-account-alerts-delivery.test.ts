// Lifecycle/failure-injection regressions: execute in established CI, not manually on workstation/server.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { z } from 'zod';
import { claudeCredentialScope } from '../../src/services/ai/claude-client-pool.ts';
import { createProviderAccount, providerAccountAttemptAtMs } from '../../src/services/ai/provider-account.ts';
import {
  configureProviderCircuit,
  flushProviderCircuitNotices,
  providerCircuitClock,
  providerCircuitKey,
  settleFailure,
  withProviderIncidentStore,
} from '../../src/services/ai/provider-circuit.ts';
import {
  beginProviderIncidentRound,
  finishProviderIncidentRound,
  recordProviderAccountAnswer,
  recordProviderAccountFailure,
  recoverProviderAccountNotices,
} from '../../src/services/ai/provider-incident.ts';
import { scheduleProviderAccountNotices } from '../../src/services/ai/provider-incident-delivery.ts';
import { initProviderAlerts, resetProviderAlertState } from '../../src/utils/ai-provider-alert.ts';
import { jsonCodec } from '../../src/utils/json-codec.ts';
import {
  apiFailure,
  ask,
  claude,
  completion,
  createProviderAccountAlertHarness,
  sdkFailure,
} from '../helpers/provider-account-alert-harness.ts';

const telegramTargetCodec = jsonCodec(z.object({ chat_id: z.number().int().positive() }));

const harness = createProviderAccountAlertHarness();
const { messages, statePath, noticeStates, noticeFacts, telegramTransport } = harness;
beforeEach(harness.beforeTest);
afterEach(harness.afterTest);

test('same credential incident survives restart and a different chain/model; a working sibling never closes it', async () => {
  const strategy = (slot: number) => (slot === 1 ? apiFailure() : completion());
  claude(strategy);
  await ask(undefined, true);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('claude-alert-fast');
  configureProviderCircuit(statePath());
  claude(strategy); // A fresh pool after restart attempts the primary again.
  await ask();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
});

test('a legacy already-notified pooled circuit imports suppression instead of announcing its child keys on deploy', async () => {
  const scope = claudeCredentialScope('synthetic-primary', 'synthetic-secondary');
  if (!scope) throw new Error('fixture scope missing');
  const context = {
    key: providerCircuitKey('claude', '', scope),
    provider: 'claude' as const,
    label: 'Claude (claude-alert-test)',
    chain: 'smart' as const,
  };
  settleFailure(context, { kind: 'allow' }, { status: 402, message: 'Payment Required', providerDown: false });
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  configureProviderCircuit(statePath());
  harness.clock += 6 * 60_000;
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  expect((await ask()).text).toBe('answer from backup');
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
});

test.each([
  undefined,
  -10012345,
  0,
  Number.NaN,
])('absent or non-private admin %s never sends details to an origin user or group', async (adminId) => {
  let calls = 0;
  telegramTransport(async () => {
    calls++;
    return Response.json({ ok: true, result: { message_id: 1 } });
  });
  initProviderAlerts({ botToken: 'synthetic', adminId });
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  expect((await ask()).text).toBe('answer from backup');
  await flushProviderCircuitNotices();
  expect(calls).toBe(0);
  expect(noticeStates()[0]?.delivery_state).toBe('pending');
});

test('actual Telegram transport targets only configured private admin, never request user', async () => {
  const targets: number[] = [];
  telegramTransport(async (_url, init) => {
    const payload = telegramTargetCodec.parse(String(init?.body));
    targets.push(payload.chat_id);
    return Response.json({ ok: true, result: { message_id: 99 } });
  });
  initProviderAlerts({ botToken: 'synthetic', adminId: 1001 });
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  await ask();
  await flushProviderCircuitNotices();
  expect(targets).toEqual([1001]);
  expect(noticeStates()[0]?.delivery_state).toBe('sent');
});

test.each([
  'lost_ack',
  'server_error',
  'malformed_ack',
])('unknown Telegram delivery %s is frozen across restart and never blindly resent', async (mode) => {
  let attempts = 0;
  telegramTransport(async () => {
    attempts++;
    if (mode === 'lost_ack') throw new Error('synthetic acknowledgement lost');
    return mode === 'server_error' ? Response.json({ ok: false }, { status: 500 }) : Response.json({ ok: true });
  });
  initProviderAlerts({ botToken: 'synthetic', adminId: 1 });
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  await ask();
  await flushProviderCircuitNotices();
  expect(noticeStates()[0]?.delivery_state).toBe('unknown');
  configureProviderCircuit(statePath());
  harness.clock += 24 * 60 * 60_000;
  recoverProviderAccountNotices();
  await flushProviderCircuitNotices();
  expect(attempts).toBe(1);
});

test('a definitive Telegram rejection can retry later, with one accepted notice', async () => {
  let attempts = 0;
  telegramTransport(async () =>
    ++attempts === 1
      ? Response.json({ ok: false, error_code: 429 }, { status: 429 })
      : Response.json({ ok: true, result: { message_id: 2 } }),
  );
  initProviderAlerts({ botToken: 'synthetic', adminId: 1 });
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  await ask();
  await flushProviderCircuitNotices();
  expect(noticeStates()[0]?.delivery_state).toBe('pending');
  recoverProviderAccountNotices();
  expect(attempts).toBe(1);
  harness.clock += 60_001;
  recoverProviderAccountNotices();
  await flushProviderCircuitNotices();
  expect(attempts).toBe(2);
  expect(noticeStates()[0]?.delivery_state).toBe('sent');
});

test('a Telegram 429 keeps its ten-minute retry deadline across restart without consuming early attempts', async () => {
  let attempts = 0;
  const firstAttemptAt = harness.clock;
  telegramTransport(async () =>
    ++attempts === 1
      ? Response.json({ ok: false, error_code: 429, parameters: { retry_after: 600 } }, { status: 429 })
      : Response.json({ ok: true, result: { message_id: 2 } }),
  );
  initProviderAlerts({ botToken: 'synthetic', adminId: 1 });
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  await ask();
  await flushProviderCircuitNotices();
  expect(noticeStates()[0]?.retry_after).toBe(firstAttemptAt + 600_000);
  expect(noticeStates()[0]?.attempts).toBe(1);
  configureProviderCircuit(statePath());
  for (const elapsed of [60_000, 120_000, 240_000, 599_999]) {
    harness.clock = firstAttemptAt + elapsed;
    recoverProviderAccountNotices();
    await flushProviderCircuitNotices();
    expect(attempts).toBe(1);
    expect(noticeStates()[0]?.attempts).toBe(1);
  }
  harness.clock = firstAttemptAt + 600_001;
  recoverProviderAccountNotices();
  await flushProviderCircuitNotices();
  expect(attempts).toBe(2);
  expect(noticeStates()[0]?.delivery_state).toBe('sent');
});

test('slow administrator delivery does not hold a successful user response', async () => {
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  initProviderAlerts({ botToken: 'synthetic', adminId: 1, send: async () => pending });
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  try {
    const result = await Promise.race([
      ask(),
      Bun.sleep(500).then(() => {
        throw new Error('admin transport blocked user response');
      }),
    ]);
    expect(result.text).toBe('answer from backup');
    expect(noticeStates()[0]?.delivery_state).toBe('sending');
  } finally {
    release();
    await flushProviderCircuitNotices();
  }
});

test('a crash pending notice becomes unconfirmed without another user request even if startup precedes deadline', async () => {
  const round = beginProviderIncidentRound('smart');
  round.settleAfterMs = harness.clock + 30;
  const account = createProviderAccount('claude', 'synthetic-primary', 'https://api.anthropic.com/v1/', 1);
  recordProviderAccountFailure(
    round,
    { account, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    { key: 'fixture-old-circuit', provider: 'claude', label: 'Claude', chain: 'smart', managedAccountNotices: true },
  );
  configureProviderCircuit(statePath()); // Loss of volatile round object; no settle call follows.
  recoverProviderAccountNotices();
  harness.clock += 31;
  await Bun.sleep(50);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('Резерв не подтверждён');
  expect(messages[0]).not.toContain('ответ получен');
});

test('a claimed send that lost the process becomes unknown on its persisted deadline without another request', async () => {
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  await ask();
  await flushProviderCircuitNotices();
  messages.length = 0;
  const db = new Database(statePath());
  db.query(
    "UPDATE provider_incident_notice SET delivery_state = 'sending', claim_token = 'synthetic-crashed-owner', claim_until = ?",
  ).run(harness.clock + 30);
  db.close();
  configureProviderCircuit(statePath());
  recoverProviderAccountNotices();
  harness.clock += 31;
  await Bun.sleep(50);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(0);
  expect(noticeStates()[0]?.delivery_state).toBe('unknown');
});

test('previously unsent legacy pooled incident is not silenced on skip or guessed as key #1', async () => {
  resetProviderAlertState();
  const scope = claudeCredentialScope('synthetic-primary', 'synthetic-secondary');
  if (!scope) throw new Error('fixture scope missing');
  settleFailure(
    {
      key: providerCircuitKey('claude', '', scope),
      provider: 'claude',
      label: 'Claude (claude-alert-test)',
      chain: 'smart',
    },
    { kind: 'allow' },
    { status: 402, message: 'Payment Required', providerDown: false },
  );
  configureProviderCircuit(statePath());
  initProviderAlerts({
    botToken: 'synthetic',
    adminId: 1,
    send: (text) => {
      messages.push(text);
    },
  });
  let claudeCalls = 0;
  claude(() => {
    claudeCalls++;
    return apiFailure();
  });
  expect((await ask()).text).toBe('HF answer');
  await flushProviderCircuitNotices();
  expect(claudeCalls).toBe(0);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('Конкретный API-аккаунт');
  expect(messages[0]).not.toContain('ключ API #1');
  expect(messages[0]).not.toContain('ответ получен');
  await ask();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
});

test('the abandoned-round timer cannot freeze a live round and lose its later account fact', async () => {
  const round = beginProviderIncidentRound('smart');
  const first = createProviderAccount('claude', 'synthetic-primary', 'https://api.anthropic.com/v1/', 1);
  const second = createProviderAccount('claude', 'synthetic-secondary', 'https://api.anthropic.com/v1/', 2);
  const hf = createProviderAccount('hf', 'synthetic-hf', 'https://router.huggingface.co/v1', 1);
  const circuit = { key: 'fixture-active', provider: 'claude' as const, label: 'Claude', chain: 'smart' as const };
  recordProviderAccountFailure(
    round,
    { account: first, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    circuit,
  );
  harness.clock += 30_001; // A wall-clock boundary does not terminate a request governed by its own deadline.
  recoverProviderAccountNotices();
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(0);
  recordProviderAccountFailure(
    round,
    { account: second, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    circuit,
  );
  recordProviderAccountAnswer(
    round,
    { account: hf, model: 'hf-alert-test', startedAtMs: providerAccountAttemptAtMs() },
    'smart',
  );
  finishProviderIncidentRound(round, false);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('#1');
  expect(messages[0]).toContain('#2');
  expect(noticeFacts()).toHaveLength(2);
});

test('consecutive recovery write failures back off even when deadline reads succeed', async () => {
  const round = beginProviderIncidentRound('smart');
  const account = createProviderAccount('claude', 'synthetic-primary', 'https://api.anthropic.com/v1/', 1);
  recordProviderAccountFailure(
    round,
    { account, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    { key: 'fixture-write-backoff', provider: 'claude', label: 'Claude', chain: 'smart' },
  );
  const store = withProviderIncidentStore(null, (value) => value);
  expect(store).not.toBeNull();
  if (!store) return;
  const originalRecover = store.recover.bind(store);
  const attempts: number[] = [];
  store.recover = (now) => {
    attempts.push(performance.now());
    if (attempts.length <= 2) throw new Error('synthetic recovery write rejection');
    originalRecover(now);
  };
  try {
    finishProviderIncidentRound(round, false);
    const until = performance.now() + 7000;
    while (attempts.length < 3 && performance.now() < until) await Bun.sleep(25);
    expect(attempts.length).toBeGreaterThanOrEqual(3);
    expect((attempts[1] ?? 0) - (attempts[0] ?? 0)).toBeGreaterThanOrEqual(900);
    expect((attempts[2] ?? 0) - (attempts[1] ?? 0)).toBeGreaterThanOrEqual(1900);
    await flushProviderCircuitNotices();
    expect(messages).toHaveLength(1);
  } finally {
    store.recover = originalRecover;
  }
}, 10_000);

test('one transient storage failure rearms unattended recovery without another user request', async () => {
  const round = beginProviderIncidentRound('smart');
  const account = createProviderAccount('claude', 'synthetic-primary', 'https://api.anthropic.com/v1/', 1);
  recordProviderAccountFailure(
    round,
    { account, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    { key: 'fixture-storage', provider: 'claude', label: 'Claude', chain: 'smart' },
  );
  configureProviderCircuit(statePath());
  harness.clock += 30_001;
  const store = withProviderIncidentStore(undefined, (value) => value);
  if (!store) throw new Error('fixture store missing');
  const recover = store.recover.bind(store);
  let attempts = 0;
  store.recover = (now) => {
    attempts++;
    if (attempts === 1) throw new Error('synthetic SQLITE_BUSY');
    recover(now);
  };
  const sent = new Promise<void>((resolve) => {
    initProviderAlerts({
      botToken: 'synthetic',
      adminId: 1,
      send: (text) => {
        messages.push(text);
        resolve();
      },
    });
  });
  scheduleProviderAccountNotices(store, providerCircuitClock.now);
  await Promise.race([
    sent,
    Bun.sleep(2500).then(() => {
      throw new Error('unattended recovery did not resume');
    }),
  ]);
  await flushProviderCircuitNotices();
  expect(attempts).toBeGreaterThanOrEqual(2);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('Резерв не подтверждён');
});

test('failed final settlement schedules recovery after its SQLite write lock is released without further traffic', async () => {
  const round = beginProviderIncidentRound('smart');
  const account = createProviderAccount('claude', 'synthetic-primary', 'https://api.anthropic.com/v1/', 1);
  recordProviderAccountFailure(
    round,
    { account, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    { key: 'fixture-settle-lock', provider: 'claude', label: 'Claude', chain: 'smart' },
  );
  round.outcome = { kind: 'exhausted', chain: 'smart', observedAtMs: harness.clock };
  harness.clock += 30_001;
  const sent = new Promise<void>((resolve) => {
    initProviderAlerts({
      botToken: 'synthetic',
      adminId: 1,
      send: (text) => {
        messages.push(text);
        resolve();
      },
    });
  });
  const locker = new Database(statePath());
  try {
    locker.exec('BEGIN IMMEDIATE');
    finishProviderIncidentRound(round, false);
    locker.exec('ROLLBACK');
  } finally {
    locker.close();
  }
  await Promise.race([
    sent,
    Bun.sleep(2500).then(() => {
      throw new Error('failed settlement lost its recovery timer');
    }),
  ]);
  await flushProviderCircuitNotices();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('Резерв не подтверждён');
  expect(noticeStates()[0]?.delivery_state).toBe('sent');
}, 10_000);

test('direct startup recovery rearms after storage fails before ready or delivery can schedule a timer', async () => {
  const round = beginProviderIncidentRound('smart');
  const account = createProviderAccount('claude', 'synthetic-primary', 'https://api.anthropic.com/v1/', 1);
  recordProviderAccountFailure(
    round,
    { account, model: 'claude-alert-test', startedAtMs: providerAccountAttemptAtMs(), error: sdkFailure() },
    'smart',
    { key: 'fixture-startup-storage', provider: 'claude', label: 'Claude', chain: 'smart' },
  );
  configureProviderCircuit(statePath());
  harness.clock += 30_001;
  const store = withProviderIncidentStore(undefined, (value) => value);
  if (!store) throw new Error('fixture store missing');
  const recover = store.recover.bind(store);
  let attempts = 0;
  store.recover = (now) => {
    if (++attempts === 1) throw new Error('synthetic SQLITE_BUSY');
    recover(now);
  };
  const sent = new Promise<void>((resolve) => {
    initProviderAlerts({
      botToken: 'synthetic',
      adminId: 1,
      send: (text) => {
        messages.push(text);
        resolve();
      },
    });
  });
  recoverProviderAccountNotices();
  await Promise.race([
    sent,
    Bun.sleep(2500).then(() => {
      throw new Error('startup recovery stopped after transient storage failure');
    }),
  ]);
  await flushProviderCircuitNotices();
  expect(attempts).toBeGreaterThanOrEqual(2);
  expect(messages).toHaveLength(1);
});
