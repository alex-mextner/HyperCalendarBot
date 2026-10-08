import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { TelegramSessionRepository } from '../../src/database/repositories/telegram-session.repository.ts';
import { encryptBlob } from '../../src/services/crypto/session-crypto.ts';
import { createConnectedUserSender } from '../../src/services/telegram-session/connected-user-sender.ts';
import { SessionBridge } from '../../src/services/telegram-session/session-bridge.ts';
import { processSessionKeepalive } from '../../src/worker/session-keepalive.ts';

const key = Buffer.alloc(32, 42);
const original = { ...SessionBridge };
let db: Database;
let sessions: TelegramSessionRepository;
beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE user_telegram_sessions (
    user_id INTEGER PRIMARY KEY, encrypted_session BLOB NOT NULL, phone_masked TEXT,
    phone_hash TEXT, status TEXT NOT NULL DEFAULT 'active',
    tz_detection_consent_at TEXT, updated_at TEXT DEFAULT (datetime('now')));`);
  sessions = new TelegramSessionRepository(db);
  SessionBridge.createTempSessionFile = mock(async () => '/tmp/synthetic-session-race.session');
  SessionBridge.cleanupTempFile = mock(async () => {});
});
afterEach(() => {
  Object.assign(SessionBridge, original);
  db.close();
});

const expired = { success: false as const, error: 'SESSION_EXPIRED', message: 'synthetic revoked session' };

test('in-flight sender cannot expire or notify expiry for replacement credentials', async () => {
  const userId = 8765401;
  const current = encryptBlob(Buffer.from('new session'), key);
  sessions.upsert(userId, encryptBlob(Buffer.from('old session'), key), 'masked', 'synthetic-phone');
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<typeof expired>();
  SessionBridge.sendAsUser = mock(async () => {
    started.resolve();
    return result.promise;
  });
  const notify = mock(() => {});
  const send = createConnectedUserSender({ sessionRepo: sessions, masterKey: key, onSessionExpired: notify });
  const pending = send(userId, 9000, 'synthetic message');
  await started.promise;
  sessions.upsert(userId, current, 'masked', 'synthetic-phone');
  result.resolve(expired);
  expect(await pending).toBe(false);
  expect(sessions.getActive(userId)?.status).toBe('active');
  expect(Buffer.from(sessions.getActive(userId)!.encrypted_session).equals(current)).toBe(true);
  expect(notify).not.toHaveBeenCalled();
  expect(SessionBridge.cleanupTempFile).toHaveBeenCalledTimes(1);
});

test('keepalive snapshot cannot expire a reconnected user', async () => {
  const userId = 8765402;
  sessions.upsert(userId, Buffer.from('old ciphertext'), 'masked', 'synthetic-phone');
  const notify = mock(() => {});
  const cleanup = mock(async () => {});
  const outcome = await processSessionKeepalive({
    sessionRepo: sessions,
    masterKey: key,
    rateLimitMs: 0,
    decrypt: () => Buffer.from('synthetic session'),
    createTempFile: async () => '/tmp/synthetic-keepalive.session',
    getAuthorizations: async () => {
      sessions.upsert(userId, Buffer.from('new ciphertext'), 'masked', 'synthetic-phone');
      return expired;
    },
    cleanupFile: cleanup,
    onSessionExpired: notify,
  });
  expect(outcome).toEqual({ checked: 1, expired: 0 });
  expect(sessions.getActive(userId)).not.toBeNull();
  expect(notify).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledTimes(1);
});

test('disconnect during a pending send stays revoked and is not reported as an expiry', async () => {
  const userId = 8765403;
  sessions.upsert(userId, encryptBlob(Buffer.from('only session'), key), 'masked', 'synthetic-phone');
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<typeof expired>();
  SessionBridge.sendAsUser = mock(async () => {
    started.resolve();
    return result.promise;
  });
  const notify = mock(() => {});
  const send = createConnectedUserSender({ sessionRepo: sessions, masterKey: key, onSessionExpired: notify });
  const pending = send(userId, 9000, 'synthetic message');
  await started.promise;
  const loggedOut = sessions.getActive(userId)!.encrypted_session;
  expect(sessions.revokeIfCurrent(userId, loggedOut)).toBe(true);
  result.resolve(expired);
  expect(await pending).toBe(false);
  expect(sessions.findByUserId(userId)?.status).toBe('revoked');
  expect(notify).not.toHaveBeenCalled();
});

test('reconnecting twice: late failures of S1 and S2 cannot expire S3, a real S3 failure notifies once', async () => {
  const userId = 8765404;
  const credentials = ['s1', 's2', 's3'].map((name) => encryptBlob(Buffer.from(name), key));
  sessions.upsert(userId, credentials[0]!, 'masked', 'synthetic-phone');
  const calls: { started: PromiseWithResolvers<void>; result: PromiseWithResolvers<typeof expired> }[] = [];
  SessionBridge.sendAsUser = mock(async () => {
    const call = calls.shift()!;
    call.started.resolve();
    return call.result.promise;
  });
  const notify = mock(() => {});
  const send = createConnectedUserSender({ sessionRepo: sessions, masterKey: key, onSessionExpired: notify });
  const inFlight = async (credentialIndex: number) => {
    const call = { started: Promise.withResolvers<void>(), result: Promise.withResolvers<typeof expired>() };
    calls.push(call);
    const pending = send(userId, 9000 + credentialIndex, 'synthetic message');
    await call.started.promise;
    sessions.upsert(userId, credentials[credentialIndex + 1]!, 'masked', 'synthetic-phone');
    return { pending, call };
  };
  const first = await inFlight(0);
  const second = await inFlight(1);
  second.call.result.resolve(expired);
  first.call.result.resolve(expired);
  expect(await Promise.all([first.pending, second.pending])).toEqual([false, false]);
  expect(Buffer.from(sessions.getActive(userId)!.encrypted_session).equals(credentials[2]!)).toBe(true);
  expect(notify).not.toHaveBeenCalled();

  for (let attempt = 0; attempt < 2; attempt++) {
    const call = { started: Promise.withResolvers<void>(), result: Promise.withResolvers<typeof expired>() };
    calls.push(call);
    call.result.resolve(expired);
    expect(await send(userId, 9100, 'synthetic message')).toBe(false);
  }
  expect(sessions.findByUserId(userId)?.status).toBe('expired');
  expect(notify).toHaveBeenCalledTimes(1);
});
