import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  admitProvider,
  classifyCircuitFailure,
  configureProviderCircuit,
  providerCircuitClock,
  providerCircuitKey,
  resetProviderCircuit,
  settleFailure,
} from '../../src/services/ai/provider-circuit.ts';
import { noteFailureForEligibility, resetEligibility } from '../../src/services/ai/provider-eligibility.ts';
import { initProviderAlerts, resetProviderAlertState } from '../../src/utils/ai-provider-alert.ts';

const NOW = Date.parse('2026-09-02T20:00:00Z');
const ZONED = 'Weekly limit exhausted. Quota will reset at 2026-09-03T21:15:09+08:00';
const ZONELESS = 'Weekly limit exhausted. Quota will reset at 2026-09-03 21:15:09';
const context = {
  key: providerCircuitKey('zai', 'https://example.test/v1', 'synthetic-key'),
  provider: 'zai' as const,
  label: 'z.ai (synthetic-model)',
  chain: 'smart' as const,
};
let sent: string[];

beforeEach(() => {
  resetEligibility();
  resetProviderCircuit();
  resetProviderAlertState();
  configureProviderCircuit(':memory:');
  providerCircuitClock.now = () => NOW;
  sent = [];
  initProviderAlerts({
    botToken: 'synthetic',
    adminId: 1,
    now: () => NOW,
    send: (html) => {
      sent.push(html);
    },
  });
});

afterEach(() => {
  resetEligibility();
  resetProviderCircuit();
  resetProviderAlertState();
  providerCircuitClock.now = () => Date.now();
});

describe('quota reset scheduling and the first incident notice', () => {
  test('both scheduling layers honour the stated timezone offset', () => {
    const block = noteFailureForEligibility('zai', 'smart', false, 429, ZONED, undefined, NOW);
    const verdict = classifyCircuitFailure({ status: 429, message: ZONED, providerDown: false }, NOW);
    expect(block?.untilMs).toBe(Date.parse('2026-09-03T13:15:09Z'));
    expect(verdict?.retryAtMs).toBe(Date.parse('2026-09-03T13:15:09Z'));
  });

  test.each([
    ['2026-09-03T21:15:09.123Z', '2026-09-03T21:15:09.123Z'],
    ['2026-09-03T21:15:09.123+08:00', '2026-09-03T13:15:09.123Z'],
    ['2026-09-03T21:15:09+0800', '2026-09-03T13:15:09Z'],
    ['2026-09-03T21:15:09.123-0330', '2026-09-04T00:45:09.123Z'],
  ])('preserves the complete zoned reset %s in both schedulers and the one notice', (reset, expectedUtc) => {
    const message = `Weekly limit exhausted. Quota will reset at ${reset} PRIVATE_BODY`;
    const failure = { status: 429, message, providerDown: false };
    const block = noteFailureForEligibility('zai', 'smart', false, 429, message, undefined, NOW);
    const verdict = classifyCircuitFailure(failure, NOW);
    expect(block?.untilMs).toBe(Date.parse(expectedUtc));
    expect(verdict?.retryAtMs).toBe(Date.parse(expectedUtc));
    settleFailure(context, admitProvider(context), failure);
    settleFailure(context, { kind: 'allow' }, failure);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(reset);
    expect(sent[0]).not.toContain('часовой пояс не указан');
    expect(sent[0]).not.toContain('PRIVATE_BODY');
  });

  test('a timestamp without a timezone cannot bench the provider until an invented UTC reset', () => {
    const block = noteFailureForEligibility('zai', 'smart', false, 429, ZONELESS, undefined, NOW);
    const verdict = classifyCircuitFailure({ status: 429, message: ZONELESS, providerDown: false }, NOW);
    expect(block?.untilMs).toBe(NOW + 120_000);
    expect(verdict?.retryAtMs).toBeNull();
  });

  test('the single quota notice preserves the provider timezone and excludes the error body', () => {
    const failure = { status: 429, message: `${ZONED} PRIVATE_BODY`, providerDown: false };
    settleFailure(context, admitProvider(context), failure);
    settleFailure(context, { kind: 'allow' }, failure);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('2026-09-03T21:15:09+08:00');
    expect(sent[0]).not.toContain('PRIVATE_BODY');
  });

  test('Retry-After reaches the first notice as an exact UTC retry time', () => {
    settleFailure(context, admitProvider(context), {
      status: 429,
      message: 'Weekly limit exhausted',
      providerDown: false,
      headers: { 'Retry-After': '90' },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('2026-09-02T20:01:30.000Z');
    expect(sent[0]).toContain('Время обновления лимита провайдер не сообщил.');
  });

  test('a missing timezone is stated explicitly instead of implying a known local reset', () => {
    settleFailure(context, admitProvider(context), { status: 429, message: ZONELESS, providerDown: false });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('2026-09-03 21:15:09');
    expect(sent[0]).toContain('часовой пояс не указан');
  });
});
