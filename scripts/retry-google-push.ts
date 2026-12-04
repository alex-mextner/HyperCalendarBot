#!/usr/bin/env bun
/** Inspect one durable Google push failure; --apply retries just that operation with five attempts. */
import { Database } from 'bun:sqlite';
import { parseArgs } from 'node:util';
import { Queue } from 'bullmq';
import { loadConfig } from '../src/config/env.ts';
import { EventRepository } from '../src/database/repositories/event.repository.ts';
import { GoogleSyncRepository } from '../src/database/repositories/google-sync.repository.ts';
import { ParticipantGoogleSyncRepository } from '../src/database/repositories/participant-google-sync.repository.ts';
import { GooglePushFailures } from '../src/services/google/push-failure.ts';
import { retryFailedGooglePush } from '../src/services/google/retry-failed-push.ts';
import type { GoogleSyncJobData } from '../src/services/google/sync-queue.ts';
import { parseRedisUrl } from '../src/utils/redis.ts';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      receipt: { type: 'string' },
      database: { type: 'string' },
      apply: { type: 'boolean', default: false },
      help: { type: 'boolean' },
    },
    strict: true,
  });
  if (values.help) {
    console.log('Usage: bun scripts/retry-google-push.ts --receipt <sync_log.id> [--database PATH] [--apply]');
    return;
  }
  const receiptId = Number(values.receipt);
  if (!Number.isSafeInteger(receiptId) || receiptId < 1) throw new Error('--receipt must be a positive sync_log id');
  const config = loadConfig();
  const db = new Database(values.database ?? config.DATABASE_PATH, { readonly: true, create: false });
  const queue = new Queue<GoogleSyncJobData>('google-sync', { connection: parseRedisUrl(config.REDIS_URL) });
  try {
    const syncRepo = new GoogleSyncRepository(db);
    const failures = new GooglePushFailures({
      db,
      syncRepo,
      eventRepo: new EventRepository(db),
      participantSyncRepo: new ParticipantGoogleSyncRepository(db),
      // The worker owns status changes and notification delivery; this command only prepares or queues the repair.
      sendMessage: async () => {},
    });
    console.log(JSON.stringify(await retryFailedGooglePush(queue, syncRepo, failures, receiptId, values.apply)));
  } finally {
    await queue.close();
    db.close();
  }
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Google push repair failed');
    process.exitCode = 1;
  });
