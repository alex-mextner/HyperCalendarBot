// Failure-injection regressions: established CI only; no manual workstation/server execution.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import OpenAI from 'openai';
import { resetEligibility } from '../../src/services/ai/provider-eligibility.ts';
import { AllProvidersFailedError, aiStreamRound, providerClients } from '../../src/services/ai/streaming.ts';
import { hasChainAnswered, isAiChainDown } from '../../src/utils/ai-provider-alert.ts';
import {
  apiFailure,
  ask,
  completion,
  createProviderAccountAlertHarness,
  schemaRequest,
} from '../helpers/provider-account-alert-harness.ts';

const harness = createProviderAccountAlertHarness();
beforeEach(() => {
  harness.beforeTest();
  process.env.AI_SMART_CHAIN = 'hf';
});
afterEach(harness.afterTest);

function holdOlderHf(freshResponse: () => Response | Promise<Response>) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  providerClients.hf = () =>
    new OpenAI({
      apiKey: 'synthetic-hf',
      maxRetries: 0,
      fetch: async (_url, init) => {
        if (schemaRequest(init).otherRequest) {
          entered.resolve();
          return release.promise;
        }
        return freshResponse();
      },
    });
  return { entered, release };
}
function startOlder() {
  return aiStreamRound({
    messages: [{ role: 'user', content: 'other request' }],
    maxTokens: 100,
    requestId: 'older-chain-order-fixture',
  });
}
async function awaitEntered(entered: Promise<void>, request: ReturnType<typeof aiStreamRound>): Promise<void> {
  await Promise.race([
    entered,
    request.then(() => {
      throw new Error('Request completed before the held provider call');
    }),
  ]);
}
function chainState(db: Database) {
  return db
    .query<{ next_generation: number; settled_generation: number; state: string }, []>(
      "SELECT next_generation, settled_generation, state FROM provider_incident_chain WHERE chain = 'smart'",
    )
    .get();
}

for (const failureAt of ['allocation', 'failure settlement'] as const) {
  test(`a newer failed round fences an older answer when SQLite rejects its ${failureAt}`, async () => {
    let recovered = false;
    const held = holdOlderHf(() =>
      recovered ? completion('current recovery') : apiFailure(503, 'synthetic unavailable'),
    );
    const db = new Database(harness.statePath());
    const older = startOlder();
    try {
      await awaitEntered(held.entered.promise, older);
      db.exec(
        failureAt === 'allocation'
          ? `CREATE TRIGGER reject_newer_chain_write
             BEFORE UPDATE OF next_generation ON provider_incident_chain
             WHEN NEW.chain = 'smart'
             BEGIN SELECT RAISE(ABORT, 'synthetic chain allocation failure'); END`
          : `CREATE TRIGGER reject_newer_chain_write
             BEFORE UPDATE OF settled_generation ON provider_incident_chain
             WHEN NEW.chain = 'smart' AND NEW.state = 'failed'
             BEGIN SELECT RAISE(ABORT, 'synthetic chain settlement failure'); END`,
      );
      await expect(ask()).rejects.toBeInstanceOf(AllProvidersFailedError);
      expect(isAiChainDown()).toBe(true);
      expect(hasChainAnswered()).toBe(false);
      const beforeAnswer = chainState(db);
      expect(beforeAnswer).toEqual({
        next_generation: failureAt === 'allocation' ? 1 : 2,
        settled_generation: 0,
        state: 'answered',
      });
      db.exec('DROP TRIGGER reject_newer_chain_write');
      held.release.resolve(completion('older successful response'));
      const result = await older;
      expect(result.text).toBe('older successful response');
      expect(result.completionEvidence).toBe('provider_terminal');
      expect(isAiChainDown()).toBe(true);
      expect(hasChainAnswered()).toBe(false);
      expect(chainState(db)).toEqual(beforeAnswer);

      recovered = true;
      harness.clock += 600_000;
      resetEligibility();
      expect((await ask()).text).toBe('current recovery');
      expect(isAiChainDown()).toBe(false);
      expect(hasChainAnswered()).toBe(true);
      expect(chainState(db)?.state).toBe('answered');
      expect(chainState(db)?.settled_generation).toBe((beforeAnswer?.next_generation ?? 0) + 1);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS reject_newer_chain_write');
      held.release.resolve(completion('released older response'));
      await older.catch(() => undefined);
      db.close();
    }
  }, 40_000);
}

test('an older failure cannot lower a newer confirmed recovery while SQLite is locked', async () => {
  const held = holdOlderHf(() => completion('newer successful response'));
  const db = new Database(harness.statePath());
  const older = startOlder();
  let locked = false;
  try {
    await awaitEntered(held.entered.promise, older);
    expect((await ask()).text).toBe('newer successful response');
    expect(hasChainAnswered()).toBe(true);
    const recovered = chainState(db);
    expect(recovered?.settled_generation).toBe(2);
    db.exec('BEGIN IMMEDIATE');
    locked = true;
    held.release.resolve(apiFailure(503, 'synthetic older unavailable'));
    await expect(older).rejects.toBeInstanceOf(AllProvidersFailedError);
    expect(isAiChainDown()).toBe(false);
    expect(hasChainAnswered()).toBe(true);
    db.exec('ROLLBACK');
    locked = false;
    expect(chainState(db)).toEqual(recovered);
  } finally {
    if (locked) db.exec('ROLLBACK');
    held.release.resolve(apiFailure(503, 'synthetic cleanup failure'));
    await older.catch(() => undefined);
    db.close();
  }
}, 40_000);

test('starting a newer round alone does not invalidate an older observed answer', async () => {
  const newerEntered = Promise.withResolvers<void>();
  const releaseNewer = Promise.withResolvers<Response>();
  const held = holdOlderHf(() => {
    newerEntered.resolve();
    return releaseNewer.promise;
  });
  const db = new Database(harness.statePath());
  const older = startOlder();
  let newer: ReturnType<typeof ask> | undefined;
  try {
    await awaitEntered(held.entered.promise, older);
    newer = ask();
    await awaitEntered(newerEntered.promise, newer);
    held.release.resolve(completion('older answer before newer outcome'));
    expect((await older).text).toBe('older answer before newer outcome');
    expect(hasChainAnswered()).toBe(true);
    expect(chainState(db)).toEqual({ next_generation: 2, settled_generation: 1, state: 'answered' });
    releaseNewer.resolve(completion('newer answer'));
    expect((await newer).text).toBe('newer answer');
  } finally {
    held.release.resolve(completion('released older response'));
    releaseNewer.resolve(completion('released newer response'));
    await Promise.allSettled([older, newer]);
    db.close();
  }
}, 40_000);
