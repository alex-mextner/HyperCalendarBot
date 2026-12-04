import { Job, type JobsOptions, type MinimalQueue, type Queue } from 'bullmq';
import type { GoogleCalendarApi } from '../../src/services/google/calendar-api.ts';
import type { GoogleSyncJobData } from '../../src/services/google/sync-queue.ts';

/** Real Job methods use this queue shell; tests substitute only the Redis script boundary. */
export function makeJobQueue(overrides: Partial<MinimalQueue> = {}): MinimalQueue {
  const queue: Partial<MinimalQueue> = {
    name: 'google-sync',
    qualifiedName: 'synthetic:google-sync',
    toKey: (suffix) => `synthetic:${suffix}`,
    keys: {},
    opts: { connection: { host: '127.0.0.1', port: 6379 } },
    trace: async (_kind, _operation, _name, callback) => callback(),
    ...overrides,
  };
  return queue as unknown as MinimalQueue;
}

export function makeGoogleApi(partial: Partial<GoogleCalendarApi>): GoogleCalendarApi {
  return partial as unknown as GoogleCalendarApi;
}

export function makeGoogleQueue(partial: Partial<Queue<GoogleSyncJobData>>): Queue<GoogleSyncJobData> {
  return partial as unknown as Queue<GoogleSyncJobData>;
}

export function makeGoogleJob(
  data: GoogleSyncJobData,
  options: JobsOptions = {},
  id = 'synthetic-job',
  name: string = data.type,
): Job<GoogleSyncJobData> {
  return new Job<GoogleSyncJobData>(makeJobQueue(), name, data, options, id);
}
