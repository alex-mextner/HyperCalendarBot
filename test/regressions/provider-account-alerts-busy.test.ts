// SQLite fault regressions: established CI only; no manual workstation/server execution.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  flushProviderCircuitNotices,
  providerCircuitClock,
  withProviderIncidentStore,
} from '../../src/services/ai/provider-circuit.ts';
import { recoverProviderAccountNotices } from '../../src/services/ai/provider-incident.ts';
import { recoverAndDeliverProviderAccountNotices } from '../../src/services/ai/provider-incident-delivery.ts';
import { configureTimeoutReporter, TimeoutReporter } from '../../src/services/incident/timeout-reporter.ts';
import { initProviderAlerts, resetProviderAlertState } from '../../src/utils/ai-provider-alert.ts';
import {
  apiFailure,
  ask,
  claude,
  completion,
  createProviderAccountAlertHarness,
} from '../helpers/provider-account-alert-harness.ts';

const harness = createProviderAccountAlertHarness();
const { messages, statePath, noticeStates } = harness;
let alerts: Array<{ text: string; source: string }>;
beforeEach(() => {
  harness.beforeTest();
  alerts = [];
  configureTimeoutReporter(
    new TimeoutReporter(
      (text, source) => alerts.push({ text, source }),
      () => harness.clock,
    ),
  );
});
afterEach(async () => {
  try {
    await harness.afterTest();
  } finally {
    configureTimeoutReporter(null);
  }
});

function expectSidecarBusyAlert(): void {
  expect(alerts).toHaveLength(1);
  expect(alerts[0]?.source).toBe('timeout');
  expect(alerts[0]?.text).toContain('Timeout (db_busy)');
  expect(alerts[0]?.text).toContain('limitMs: 3000');
  expect(alerts[0]?.text).toContain('elapsedMs: 3000');
  expect(alerts[0]?.text).not.toContain('synthetic-primary');
  expect(alerts[0]?.text).not.toContain('credit balance');
}

test('a real recovery write lock reports the sidecar timeout and still rearms without traffic', async () => {
  resetProviderAlertState();
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  await ask();
  await flushProviderCircuitNotices();
  expect(noticeStates()[0]?.delivery_state).toBe('pending');
  const sent = Promise.withResolvers<void>();
  initProviderAlerts({
    botToken: 'synthetic',
    adminId: 1,
    send: (text) => {
      messages.push(text);
      sent.resolve();
    },
  });
  const store = withProviderIncidentStore(undefined, (value) => value);
  if (!store) throw new Error('fixture store missing');
  const locker = new Database(statePath());
  let locked = false;
  try {
    locker.exec('BEGIN IMMEDIATE');
    locked = true;
    recoverAndDeliverProviderAccountNotices(store, providerCircuitClock.now);
    expectSidecarBusyAlert();
    expect(messages).toHaveLength(0);
    locker.exec('ROLLBACK');
    locked = false;
    await Promise.race([
      sent.promise,
      Bun.sleep(2500).then(() => {
        throw new Error('storage recovery did not rearm after the lock was released');
      }),
    ]);
    await flushProviderCircuitNotices();
    expect(messages).toHaveLength(1);
    expect(noticeStates()[0]?.delivery_state).toBe('sent');
  } finally {
    if (locked) locker.exec('ROLLBACK');
    locker.close();
  }
}, 10_000);

test('a real acknowledgement write lock reports once and retains unknown delivery without replay', async () => {
  const locker = new Database(statePath());
  let locked = false;
  initProviderAlerts({
    botToken: 'synthetic',
    adminId: 1,
    send: (text) => {
      messages.push(text);
      locker.exec('BEGIN IMMEDIATE');
      locked = true;
    },
  });
  claude((slot) => (slot === 1 ? apiFailure() : completion()));
  try {
    expect((await ask()).text).toBe('answer from backup');
    await flushProviderCircuitNotices();
    expectSidecarBusyAlert();
    expect(messages).toHaveLength(1);
    expect(noticeStates()[0]?.delivery_state).toBe('sending');
    expect(noticeStates()[0]?.attempts).toBe(1);
    locker.exec('ROLLBACK');
    locked = false;
    harness.clock += 30_001;
    recoverProviderAccountNotices();
    await flushProviderCircuitNotices();
    expect(noticeStates()[0]?.delivery_state).toBe('unknown');
    expect(noticeStates()[0]?.attempts).toBe(1);
    expect(messages).toHaveLength(1);
  } finally {
    if (locked) locker.exec('ROLLBACK');
    locker.close();
  }
}, 10_000);
