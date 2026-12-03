import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { migrations } from '../../../src/database/migrations.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { GoogleSyncState } from '../../../src/database/types.ts';
import type { GoogleSyncJobData } from '../../../src/services/google/sync-queue.ts';
import { mockBullmq } from '../../helpers/mock-bullmq.ts';

// ─── BullMQ mock ───────────────────────────────────────────────────────────────

const mockQueueAdd = mock(async () => ({ id: 'j1' }));

mockBullmq({
  Queue: class MockQueue {
    add = mockQueueAdd;
  },
  Worker: class MockWorker {
    on = mock(() => {});
  },
});

const { Queue } = await import('bullmq');
const { createPushScheduler } = await import('../../../src/services/google/push-scheduler.ts');

// ─── Helpers ───────────────────────────────────────────────────────────────────

function makeDeps() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db, migrations);
  new UserRepository(db).create({ telegram_id: 1, timezone: 'UTC' });
  const syncRepo = new GoogleSyncRepository(db);
  const eventRepo = new EventRepository(db);
  const event = eventRepo.create({
    user_id: 1,
    title: 'Scheduler fixture',
    start_at: '2026-11-25T10:00:00Z',
    timezone: 'UTC',
  });
  const mockGetSyncState = spyOn(syncRepo, 'getSyncState');
  const mockUpdateSyncFields = spyOn(eventRepo, 'updateSyncFields');
  const mockFindForSync = spyOn(eventRepo, 'findForSync');
  const queue = new Queue<GoogleSyncJobData>('push-scheduler-test');
  return { db, event, syncRepo, eventRepo, queue, mockGetSyncState, mockUpdateSyncFields, mockFindForSync };
}

function makeActiveState(overrides: Partial<GoogleSyncState> = {}): GoogleSyncState {
  return {
    user_id: 1,
    access_token: 'tok',
    expires_at: null,
    scopes: 'calendar',
    status: 'active',
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('createPushScheduler', () => {
  let fixture: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    mockQueueAdd.mockClear();
    fixture = makeDeps();
  });

  afterEach(() => {
    fixture.mockGetSyncState.mockRestore();
    fixture.mockUpdateSyncFields.mockRestore();
    fixture.mockFindForSync.mockRestore();
    fixture.db.close();
  });

  test('does nothing when user has no sync state', async () => {
    fixture.mockGetSyncState.mockReturnValueOnce(null);
    const { syncRepo, eventRepo, queue } = fixture;
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, fixture.event.id, 'create');
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  test('does nothing when sync status is revoked', async () => {
    fixture.mockGetSyncState.mockReturnValueOnce(makeActiveState({ status: 'revoked' }));
    const { syncRepo, eventRepo, queue } = fixture;
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, fixture.event.id, 'create');
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  test('marks event pending_push and queues create job', async () => {
    fixture.mockGetSyncState.mockReturnValueOnce(makeActiveState());
    const { syncRepo, eventRepo, queue } = fixture;
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, fixture.event.id, 'create');
    expect(fixture.mockUpdateSyncFields).toHaveBeenCalledWith(fixture.event.id, { sync_status: 'pending_push' });
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [
      string,
      { type: string; userId: number; eventId: number; action: string },
    ];
    expect(jobData.type).toBe('push-event');
    expect(jobData.userId).toBe(1);
    expect(jobData.eventId).toBe(fixture.event.id);
    expect(jobData.action).toBe('create');
  });

  test('update with existing google_event_id queues as update', async () => {
    fixture.mockGetSyncState.mockReturnValueOnce(makeActiveState());
    fixture.mockFindForSync.mockReturnValueOnce({ ...fixture.event, google_event_id: 'goog-123' });
    const { syncRepo, eventRepo, queue } = fixture;
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, fixture.event.id, 'update');
    expect(fixture.mockFindForSync).toHaveBeenCalledWith(fixture.event.id, 1);
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [string, { action: string }];
    expect(jobData.action).toBe('update');
  });

  test('update without google_event_id queues as create', async () => {
    fixture.mockGetSyncState.mockReturnValueOnce(makeActiveState());
    fixture.mockFindForSync.mockReturnValueOnce({ ...fixture.event, google_event_id: null });
    const { syncRepo, eventRepo, queue } = fixture;
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, fixture.event.id, 'update');
    expect(fixture.mockFindForSync).toHaveBeenCalledWith(fixture.event.id, 1);
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [string, { action: string }];
    expect(jobData.action).toBe('create');
  });

  test('update with no matching event does nothing', async () => {
    fixture.mockGetSyncState.mockReturnValueOnce(makeActiveState());
    fixture.mockFindForSync.mockReturnValueOnce(null);
    const { syncRepo, eventRepo, queue } = fixture;
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, fixture.event.id, 'update');
    expect(fixture.mockFindForSync).toHaveBeenCalledWith(fixture.event.id, 1);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  test('delete does not call updateSyncFields but queues job with googleEventId', async () => {
    fixture.mockGetSyncState.mockReturnValueOnce(makeActiveState());
    const { syncRepo, eventRepo, queue } = fixture;
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, fixture.event.id, 'delete', { googleEventId: 'goog-456' });
    expect(fixture.mockUpdateSyncFields).not.toHaveBeenCalled();
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [string, { action: string; googleEventId: string }];
    expect(jobData.action).toBe('delete');
    expect(jobData.googleEventId).toBe('goog-456');
  });

  test('delete without googleEventId queues job without googleEventId field', async () => {
    fixture.mockGetSyncState.mockReturnValueOnce(makeActiveState());
    const { syncRepo, eventRepo, queue } = fixture;
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, fixture.event.id, 'delete');
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [string, { action: string; googleEventId?: string }];
    expect(jobData.action).toBe('delete');
    expect(jobData.googleEventId).toBeUndefined();
  });
});
