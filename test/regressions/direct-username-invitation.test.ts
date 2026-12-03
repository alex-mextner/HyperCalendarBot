import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { migrations } from '../../src/database/migrations.ts';
import { ContactRepository } from '../../src/database/repositories/contact.repository.ts';
import { DeepLinkRepository } from '../../src/database/repositories/deep-link.repository.ts';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { InvitationRepository } from '../../src/database/repositories/invitation.repository.ts';
import { NotificationLogRepository } from '../../src/database/repositories/notification-log.repository.ts';
import { SharingSettingsRepository } from '../../src/database/repositories/sharing-settings.repository.ts';
import { TelegramSessionRepository } from '../../src/database/repositories/telegram-session.repository.ts';
import { UserRepository } from '../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../src/database/schema.ts';
import { handleSendInvitation } from '../../src/services/ai/tool-handlers/sharing.ts';
import type { AgentContext } from '../../src/services/ai/types.ts';
import { encryptBlob } from '../../src/services/crypto/session-crypto.ts';
import { EventService } from '../../src/services/event/event-service.ts';
import { DeepLinkService } from '../../src/services/sharing/deep-link-service.ts';
import { InvitationService } from '../../src/services/sharing/invitation-service.ts';
import { createConnectedUserSender } from '../../src/services/telegram-session/connected-user-sender.ts';

const OWNER = 101001;
const OTHER_OWNER = 101002;
const RECIPIENT = 202001;
const MASTER_KEY = Buffer.alloc(32, 0x42);
const OWNER_SESSION = Buffer.from('synthetic owner credential');

function context(overrides: Partial<AgentContext>): AgentContext {
  return overrides as unknown as AgentContext;
}

function sender(overrides: Partial<NonNullable<AgentContext['sender']>>): NonNullable<AgentContext['sender']> {
  return overrides as unknown as NonNullable<AgentContext['sender']>;
}

function bridgeProcess(stdout: string): ReturnType<typeof Bun.spawn> {
  return {
    stdout: new Response(stdout).body,
    stderr: new Response('').body,
    exited: Promise.resolve(0),
    kill: () => true,
  } as unknown as ReturnType<typeof Bun.spawn>;
}

function commandArguments(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((part): part is string => typeof part === 'string')) {
    throw new Error('Expected a Python bridge command');
  }
  return value;
}

describe('direct username invitations with the service tier disabled', () => {
  let db: Database;
  const sessionPaths = new Set<string>();

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db, migrations);
  });

  afterEach(() => {
    mock.restore();
    db.close();
    for (const path of sessionPaths) {
      if (existsSync(path)) unlinkSync(path);
    }
    sessionPaths.clear();
  });

  test('the direct invitation resolves, saves and delivers once through its owner without a preceding find_user', async () => {
    const users = new UserRepository(db);
    users.create({ telegram_id: OWNER, timezone: 'Europe/Belgrade', language: 'ru' });
    users.create({ telegram_id: OTHER_OWNER, timezone: 'UTC', language: 'en' });
    const sessions = new TelegramSessionRepository(db);
    sessions.upsert(OWNER, encryptBlob(OWNER_SESSION, MASTER_KEY), '+***01', 'owner');
    sessions.upsert(OTHER_OWNER, encryptBlob(Buffer.from('unrelated credential'), MASTER_KEY), '+***02', 'other');
    db.prepare("UPDATE user_telegram_sessions SET updated_at = datetime('now', '+1 second') WHERE user_id = ?").run(
      OTHER_OWNER,
    );
    const events = new EventRepository(db);
    const invitations = new InvitationRepository(db);
    const contacts = new ContactRepository(db);
    const audit = new NotificationLogRepository(db);
    const eventService = new EventService({ eventRepo: events });
    const picker = mock(async () => ({ message_id: 9001 }));
    const forward = mock(async () => ({ message_id: 9002 }));
    const reconnect = mock(async () => ({ message_id: 9003 }));
    const ctx = context({
      user: users.findByTelegramId(OWNER)!,
      chatId: OWNER,
      messageText: 'Забей\nДругая задача\n@fixture_contact завтра в 19 по Тбилиси обсудить проект',
      isGroup: false,
      userRepo: users,
      contactRepo: contacts,
      telegramSessionRepo: sessions,
      telegramMasterKey: MASTER_KEY,
      eventService,
      sharing: {
        invitationRepo: invitations,
        invitationService: new InvitationService(invitations, events, new SharingSettingsRepository(db)),
      },
      deepLinkService: new DeepLinkService(new DeepLinkRepository(db)),
      botUsername: 'SyntheticStageBot',
      sender: sender({
        sendInvitation: mock(async () => null),
        sendAsConnectedUser: createConnectedUserSender({
          sessionRepo: sessions,
          masterKey: MASTER_KEY,
          notifLogRepo: audit,
        }),
        sendUserPicker: picker,
        sendMessage: forward,
        sendMessageWithKeyboard: reconnect,
      }),
    });
    const commands: string[][] = [];
    spyOn(Bun, 'spawn').mockImplementation((argv) => {
      const args = commandArguments(argv);
      commands.push(args);
      const path = args[args.indexOf('--session_path') + 1];
      if (!path) throw new Error('Missing session path');
      sessionPaths.add(path);
      expect(readFileSync(path)).toEqual(OWNER_SESSION);
      if (args[1] === 'scripts/connect-session.py' && args[2] === 'resolve_username') {
        expect(args).toContain(String(OWNER));
        expect(args).toContain('fixture_contact');
        return bridgeProcess(
          JSON.stringify({ profile: { id: RECIPIENT, firstName: 'Fixture Contact', username: 'fixture_contact' } }),
        );
      }
      if (args[1] === 'scripts/send-as-user.py') {
        expect(args).toContain(String(RECIPIENT));
        expect(args).toContain('fixture_contact');
        return bridgeProcess('{"status":"ok"}');
      }
      throw new Error('Unexpected external operation');
    });
    const event = eventService.createEvent({
      user_id: OWNER,
      title: 'Synthetic project discussion',
      start_at: new Date(Date.now() + 86_400_000).toISOString(),
      timezone: 'Europe/Belgrade',
    });

    const result = await handleSendInvitation(ctx, { event_id: event.id, invitee_username: 'fixture_contact' });

    expect(result.effect).toEqual({ kind: 'invitation', delivery: 'delivered' });
    expect(result.awaitingInput).toBeUndefined();
    expect(result.output).not.toContain('/connect_telegram');
    expect(picker).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
    expect(users.findByTelegramId(RECIPIENT)).toBeNull();
    expect(contacts.findByTelegramId(OWNER, RECIPIENT)).toMatchObject({
      name: 'Fixture Contact',
      username: 'fixture_contact',
    });
    expect(contacts.findByTelegramId(OTHER_OWNER, RECIPIENT)).toBeNull();
    expect(invitations.getByEvent(event.id)).toHaveLength(1);
    expect(audit.recentByChannel('mtproto_user', 10)).toMatchObject([{ user_id: OWNER, status: 'sent' }]);
    expect(sessions.getActive(OWNER)).not.toBeNull();
    expect(sessions.getActive(OTHER_OWNER)).not.toBeNull();

    const repeated = await handleSendInvitation(ctx, { event_id: event.id, invitee_username: 'fixture_contact' });
    expect(repeated.success).toBe(false);
    expect(invitations.getByEvent(event.id)).toHaveLength(1);
    expect(commands.filter((args) => args[1] === 'scripts/send-as-user.py')).toHaveLength(1);
    expect(audit.recentByChannel('mtproto_user', 10)).toHaveLength(1);
    for (const path of sessionPaths) expect(existsSync(path)).toBe(false);
  });
});
