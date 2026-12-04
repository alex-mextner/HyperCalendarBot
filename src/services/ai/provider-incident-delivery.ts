import { canSendProviderIncident, sendProviderAccountNotice } from '../../utils/ai-provider-alert.ts';
import { logger } from '../../utils/logger.ts';
import { reportIfDatabaseBusy } from '../incident/database-busy.ts';
import { CIRCUIT_BUSY_TIMEOUT_MS } from './provider-circuit-constants.ts';
import type { ProviderIncidentStore } from './provider-incident-store.ts';

const pending = new Set<Promise<void>>();
let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
let storageFailures = 0;
export async function flushProviderAccountNotices(): Promise<void> {
  await Promise.all([...pending]);
}
export function resetProviderAccountNoticeDelivery(): void {
  generation++;
  storageFailures = 0;
  clearTimeout(recoveryTimer);
  recoveryTimer = undefined;
}

/** A bounded storage-recovery delay; this timer does not terminate an application operation. */
function armProviderNoticeRecovery(recover: () => void, delayMs: number): void {
  clearTimeout(recoveryTimer);
  const currentGeneration = generation;
  recoveryTimer = setTimeout(
    () => {
      recoveryTimer = undefined;
      if (currentGeneration !== generation) return;
      try {
        recover();
      } catch (error) {
        reportIfDatabaseBusy(error, CIRCUIT_BUSY_TIMEOUT_MS);
        retryProviderNoticeStorage(recover);
      }
    },
    Math.max(1, Math.min(2_147_483_647, delayMs)),
  );
  recoveryTimer.unref();
}

export function retryProviderNoticeStorage(recover: () => void): void {
  storageFailures++;
  logger.warn({ module: 'ai-provider-incident' }, 'Provider incident storage recovery will retry');
  armProviderNoticeRecovery(recover, Math.min(60_000, 1000 * 2 ** Math.min(storageFailures - 1, 6)));
}

/** One shot at the earliest persisted deadline; a failed read re-arms without another storage dependency. */
export function scheduleProviderAccountNotices(store: ProviderIncidentStore, now: () => number): boolean {
  const recover = () => recoverAndDeliverProviderAccountNotices(store, now);
  try {
    const wakeAt = store.nextWakeAt(canSendProviderIncident());
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    if (wakeAt !== null) armProviderNoticeRecovery(recover, wakeAt - now() + 1);
    return true;
  } catch (error) {
    reportIfDatabaseBusy(error, CIRCUIT_BUSY_TIMEOUT_MS);
    retryProviderNoticeStorage(recover);
    return false;
  }
}

/** One coordinator owns recovery and rearming. A successful read cannot erase a failed write's backoff. */
export function recoverAndDeliverProviderAccountNotices(store: ProviderIncidentStore, now: () => number): void {
  try {
    store.recover(now());
    deliverProviderAccountNotices(store, now);
    if (scheduleProviderAccountNotices(store, now)) storageFailures = 0;
  } catch (error) {
    reportIfDatabaseBusy(error, CIRCUIT_BUSY_TIMEOUT_MS);
    retryProviderNoticeStorage(() => recoverAndDeliverProviderAccountNotices(store, now));
  }
}

/** The DB claim precedes transport; Telegram network work never delays the provider or user's reply. */
function deliverProviderAccountNotices(store: ProviderIncidentStore, now: () => number): void {
  if (!canSendProviderIncident()) return;
  const currentGeneration = generation;
  for (const roundId of store.ready(now())) {
    const claimed = store.claim(roundId, now());
    if (!claimed) continue;
    const task = Promise.resolve()
      .then(() => sendProviderAccountNotice(claimed.notice))
      .then(
        (result) => store.acknowledge(roundId, claimed.token, result, now()),
        () => store.acknowledge(roundId, claimed.token, { kind: 'unknown' }, now()),
      )
      .then(() => {
        if (currentGeneration === generation) recoverAndDeliverProviderAccountNotices(store, now);
      })
      .catch((error) => {
        reportIfDatabaseBusy(error, CIRCUIT_BUSY_TIMEOUT_MS);
        // A send may have succeeded. Leave its durable claim for recovery as unknown; never expose the body.
        logger.warn(
          { module: 'ai-provider-incident' },
          'Provider incident delivery acknowledgement could not be stored',
        );
        if (currentGeneration === generation)
          retryProviderNoticeStorage(() => recoverAndDeliverProviderAccountNotices(store, now));
      })
      .finally(() => pending.delete(task));
    pending.add(task);
  }
}
