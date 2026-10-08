import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { migrations } from '../../../src/database/migrations.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { TelegramSessionRepository } from '../../../src/database/repositories/telegram-session.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { TelegramSession } from '../../../src/database/types.ts';
import { encryptBlob } from '../../../src/services/crypto/session-crypto.ts';
import { NotificationPreferencesService } from '../../../src/services/notification/preferences.ts';
import { SessionBridge } from '../../../src/services/telegram-session/session-bridge.ts';
import { makeCallbackTap } from '../../helpers/callback-handler.ts';

function makeSession(overrides: Partial<TelegramSession> = {}): TelegramSession {
  return {
    user_id: 100,
    encrypted_session: Buffer.from('fake-session-data'),
    phone_masked: '+7 ••• 4567',
    phone_hash: 'abc123',
    status: 'active',
    tz_detection_consent_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('buildTelegramView', () => {
  test('shows "not connected" when no session', async () => {
    const { buildTelegramView } = await import('../../../src/bot/commands/settings.ts');

    const { text, kb } = buildTelegramView(null, 'en');

    expect(text).toContain('not connected');
    const kbJson = JSON.stringify(kb);
    expect(kbJson).toContain('stg:tg_connect');
    expect(kbJson).not.toContain('stg:tg_disconnect_confirm');
  });

  test('shows connected with masked phone in RU', async () => {
    const { buildTelegramView } = await import('../../../src/bot/commands/settings.ts');
    const session = makeSession();

    const { text, kb } = buildTelegramView(session, 'ru');

    expect(text).toContain('подключён');
    // Masked phone should show last 4 digits
    expect(text).toContain('4567');
    const kbJson = JSON.stringify(kb);
    expect(kbJson).toContain('stg:tg_disconnect_confirm');
    expect(kbJson).not.toContain('stg:tg_connect');
  });

  test('shows connected with masked phone in EN', async () => {
    const { buildTelegramView } = await import('../../../src/bot/commands/settings.ts');
    const session = makeSession();

    const { text } = buildTelegramView(session, 'en');

    expect(text).toContain('connected');
    expect(text).toContain('4567');
  });

  test('shows not connected for expired session', async () => {
    const { buildTelegramView } = await import('../../../src/bot/commands/settings.ts');
    const session = makeSession({ status: 'expired' });

    const { text, kb } = buildTelegramView(session, 'en');

    expect(text).toContain('not connected');
    const kbJson = JSON.stringify(kb);
    expect(kbJson).toContain('stg:tg_connect');
  });

  test('shows not connected for revoked session', async () => {
    const { buildTelegramView } = await import('../../../src/bot/commands/settings.ts');
    const session = makeSession({ status: 'revoked' });

    const { text } = buildTelegramView(session, 'ru');

    expect(text).toContain('не подключён');
  });

  test('shows phone_masked directly without decryption', async () => {
    const { buildTelegramView } = await import('../../../src/bot/commands/settings.ts');
    const session = makeSession({ phone_masked: '+1 ••• 9999' });

    const { text } = buildTelegramView(session, 'en');

    expect(text).toContain('connected');
    expect(text).toContain('+1 ••• 9999');
  });

  test('reconnect after revoke: new session shows active status', async () => {
    const { buildTelegramView } = await import('../../../src/bot/commands/settings.ts');

    // First: revoked session
    const revokedSession = makeSession({ status: 'revoked' });
    const revokedResult = buildTelegramView(revokedSession, 'en');
    expect(revokedResult.text).toContain('not connected');

    // Then: new active session after reconnect
    const newSession = makeSession({ status: 'active' });
    const activeResult = buildTelegramView(newSession, 'en');
    expect(activeResult.text).toContain('connected');
    expect(activeResult.text).toContain('4567');
  });
});

describe('settingsCategoryKeyboard', () => {
  test('includes telegram account button', async () => {
    const { settingsCategoryKeyboard } = await import('../../../src/bot/commands/settings.ts');
    const kb = settingsCategoryKeyboard('ru', false);
    const kbJson = JSON.stringify(kb);
    expect(kbJson).toContain('stg:telegram');
  });

  test('includes telegram account button in EN', async () => {
    const { settingsCategoryKeyboard } = await import('../../../src/bot/commands/settings.ts');
    const kb = settingsCategoryKeyboard('en', false);
    const kbJson = JSON.stringify(kb);
    expect(kbJson).toContain('stg:telegram');
  });
});

describe('disconnect (stg:tg_disconnect_confirm)', () => {
  const masterKey = Buffer.alloc(32, 7);
  const original = { ...SessionBridge };
  afterEach(() => Object.assign(SessionBridge, original));

  async function disconnect(reconnectDuringLogout: boolean) {
    const { handleSettingsCallback } = await import('../../../src/bot/commands/settings.ts');
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    const user = new UserRepository(db).create({ telegram_id: 100, language: 'en' });
    const sessionRepo = new TelegramSessionRepository(db);
    const replacement = encryptBlob(Buffer.from('synthetic S2'), masterKey);
    sessionRepo.upsert(100, encryptBlob(Buffer.from('synthetic S1'), masterKey), '+1 ••• 0001', 'synthetic-hash');
    SessionBridge.createTempSessionFile = mock(async () => '/tmp/synthetic-disconnect.session');
    SessionBridge.cleanupTempFile = mock(async () => {});
    SessionBridge.logOut = mock(async () => {
      if (reconnectDuringLogout) sessionRepo.upsert(100, replacement, '+1 ••• 0002', 'synthetic-hash');
      return { success: true as const, data: { status: 'ok' as const } };
    });
    const prefsService = new NotificationPreferencesService(new NotificationPreferencesRepository(db));
    const { ctx, editText } = makeCallbackTap('stg:tg_disconnect_confirm', user);
    await handleSettingsCallback(ctx, user, 'tg_disconnect_confirm', prefsService, undefined, undefined, undefined, {
      sessionRepo,
      masterKey,
      enterScene: async () => {},
    });
    const result = { session: sessionRepo.findByUserId(100), text: String(editText.mock.calls[0]?.[0]), replacement };
    db.close();
    return result;
  }

  test('revokes the logged-out session', async () => {
    const { session, text } = await disconnect(false);
    expect(session?.status).toBe('revoked');
    expect(text).toContain('disconnected');
  });

  test('a reconnect that lands while the remote logout is pending stays active and is shown as connected', async () => {
    const { session, text, replacement } = await disconnect(true);
    expect(session?.status).toBe('active');
    expect(Buffer.from(session!.encrypted_session).equals(replacement)).toBe(true);
    expect(text).toContain('connected');
    expect(text).toContain('0002');
    expect(text).not.toContain('disconnected');
  });
});
