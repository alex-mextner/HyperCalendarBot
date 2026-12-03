import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  buildChatSharedResultText,
  buildPickerResultMessage,
  createPickerAckIo,
  deliverPickerInvitation,
  deliverPickerInvitations,
  type PickerAckIo,
  type PickerChatSendParams,
  type PickerDeliveryOutcome,
  type PickerInvitationDeps,
  pickerAiLine,
  pickerStatusLine,
  runChatShareWithAck,
  runPickerBatchWithAck,
} from '../../../src/bot/handlers/picker-invitation.ts';
import { t } from '../../../src/config/constants.ts';
import { migrations } from '../../../src/database/migrations.ts';
import { ContactRepository } from '../../../src/database/repositories/contact.repository.ts';
import { DeepLinkRepository } from '../../../src/database/repositories/deep-link.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { InvitationRepository } from '../../../src/database/repositories/invitation.repository.ts';
import { SharingSettingsRepository } from '../../../src/database/repositories/sharing-settings.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { User } from '../../../src/database/types.ts';
import type { TelegramSender } from '../../../src/services/ai/types.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import { DeepLinkService } from '../../../src/services/sharing/deep-link-service.ts';
import { InvitationService } from '../../../src/services/sharing/invitation-service.ts';

/** Centralized test cast: build an InvitationService whose sendInvitation we control. */
function invitationServiceWith(sendInvitation: InvitationService['sendInvitation']): InvitationService {
  const partial: Pick<InvitationService, 'sendInvitation'> = { sendInvitation };
  return partial as unknown as InvitationService;
}

const ALL_KINDS: PickerDeliveryOutcome[] = [
  { kind: 'delivered' },
  { kind: 'deeplink' },
  { kind: 'failed' },
  { kind: 'error', error: 'Cannot invite yourself' },
  { kind: 'notConfigured' },
];

interface FakeTelegramMessage {
  id: number;
  text: string;
  params: PickerChatSendParams;
}

/**
 * In-memory Telegram chat for the ack payloads. Mirrors the Bot API rule behind the 2026-09-27
 * `Bad Request: message can't be edited`: editMessageText is refused for a message sent with a
 * reply_markup that is not an inline keyboard (ReplyKeyboardMarkup / ReplyKeyboardRemove), and for
 * a message that no longer exists. `sent` keeps every sendMessage payload, even deleted ones.
 */
function makeTelegramChat() {
  const messages: FakeTelegramMessage[] = [];
  const sent: FakeTelegramMessage[] = [];
  const edits: { messageId: number; text: string; parseMode?: string }[] = [];
  let nextId = 7849;
  return {
    messages,
    sent,
    edits,
    send: async (text: string, params: PickerChatSendParams) => {
      const message = { id: nextId++, text, params };
      messages.push(message);
      sent.push({ ...message });
      return {
        id: message.id,
        delete: async () => {
          const index = messages.findIndex((m) => m.id === message.id);
          if (index === -1) throw new Error('Bad Request: message to delete not found');
          messages.splice(index, 1);
        },
      };
    },
    edit: async (messageId: number, text: string, parseMode?: string) => {
      const message = messages.find((m) => m.id === messageId);
      if (!message) throw new Error('Bad Request: message to edit not found');
      if ('reply_markup' in message.params) throw new Error("Bad Request: message can't be edited");
      message.text = text;
      edits.push({ messageId, text, parseMode });
    },
  };
}

const REMOVE_KEYBOARD_MESSAGE: FakeTelegramMessage = {
  id: 7850,
  text: '.',
  params: { reply_markup: { remove_keyboard: true } },
};

describe('pickerStatusLine', () => {
  test.each(ALL_KINDS.map((o) => o.kind))('EN: %s line contains the name and the status emoji', (kind) => {
    const outcome = ALL_KINDS.find((o) => o.kind === kind)!;
    const line = pickerStatusLine('en', 'Bob', outcome);
    expect(line).toContain('Bob');
    expect(line).toMatch(/✅|🔗|❌|⚠️/u);
  });

  test('EN routes each kind to its distinct localized string', () => {
    expect(pickerStatusLine('en', 'Bob', { kind: 'delivered' })).toBe('✅ Bob');
    expect(pickerStatusLine('en', 'Bob', { kind: 'deeplink' })).toContain('link sent to you to forward');
    expect(pickerStatusLine('en', 'Bob', { kind: 'failed' })).toContain('direct delivery unconfirmed');
    expect(pickerStatusLine('en', 'Bob', { kind: 'notConfigured' })).toContain('invitations not configured');
    expect(pickerStatusLine('en', 'Bob', { kind: 'error', error: 'boom' })).toBe('❌ Bob: boom');
  });

  test('RU routes each kind to its distinct localized string', () => {
    expect(pickerStatusLine('ru', 'Боб', { kind: 'delivered' })).toBe('✅ Боб');
    expect(pickerStatusLine('ru', 'Боб', { kind: 'deeplink' })).toContain('ссылку отправил тебе');
    expect(pickerStatusLine('ru', 'Боб', { kind: 'failed' })).toContain('прямая доставка не подтверждена');
    expect(pickerStatusLine('ru', 'Боб', { kind: 'notConfigured' })).toContain('приглашения не настроены');
    expect(pickerStatusLine('ru', 'Боб', { kind: 'error', error: 'boom' })).toBe('❌ Боб: boom');
  });

  test('is escaping-agnostic — the raw error is interpolated verbatim (caller escapes for HTML)', () => {
    const line = pickerStatusLine('en', 'Bob', { kind: 'error', error: '<b>oops</b>' });
    expect(line).toContain('<b>oops</b>');
  });
});

describe('picker continuation retry guidance', () => {
  test('an unconfirmed result does not authorize an automatic resend', () => {
    const message = buildPickerResultMessage(
      [{ userId: 201, firstName: 'Alice' }],
      [pickerAiLine('Alice', 201, { kind: 'error', error: 'delivery error' })],
    );
    expect(message).not.toContain('MAY retry');
    expect(message).toContain('Do not automatically resend');
    expect(message).toContain('existing invitation status');
    expect(message).toContain('explicit retry request');
  });
});

describe('pickerAiLine', () => {
  test('delivered', () => {
    expect(pickerAiLine('Bob', 42, { kind: 'delivered' })).toBe('"Bob" (id:42): delivered to the invitee');
  });
  test('deeplink', () => {
    expect(pickerAiLine('Bob', 42, { kind: 'deeplink' })).toBe(
      '"Bob" (id:42): direct delivery unconfirmed — a forward link was sent to the inviter',
    );
  });
  test('failed', () => {
    expect(pickerAiLine('Bob', 42, { kind: 'failed' })).toBe('"Bob" (id:42): direct delivery unconfirmed');
  });
  test('error includes the reason', () => {
    expect(pickerAiLine('Bob', 42, { kind: 'error', error: 'Cannot invite yourself' })).toBe(
      '"Bob" (id:42): invitation outcome unconfirmed (Cannot invite yourself)',
    );
  });
  test('notConfigured', () => {
    expect(pickerAiLine('Bob', 42, { kind: 'notConfigured' })).toBe('"Bob" (id:42): invitations not configured');
  });
});

const INVITER_ID = 100;
const INVITEE_ID = 200;
const GROUP_ID = -500;

describe('deliverPickerInvitation', () => {
  let db: Database;
  let userRepo: UserRepository;
  let contactRepo: ContactRepository;
  let invitationRepo: InvitationRepository;
  let eventRepo: EventRepository;
  let eventService: EventService;
  let invitationService: InvitationService;
  let deepLinkService: DeepLinkService;
  let inviter: User;
  let eventId: number;

  const SENDER_BASE: TelegramSender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
  };

  function makeDeps(sender: TelegramSender, extra: Partial<PickerInvitationDeps> = {}): PickerInvitationDeps {
    return {
      sender,
      invitationService,
      eventService,
      invitationRepo,
      userRepo,
      deepLinkService,
      botUsername: 'TestBot',
      contactRepo,
      ...extra,
    };
  }

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db, migrations);
    userRepo = new UserRepository(db);
    contactRepo = new ContactRepository(db);
    invitationRepo = new InvitationRepository(db);
    eventRepo = new EventRepository(db);
    eventService = new EventService({ eventRepo });
    invitationService = new InvitationService(invitationRepo, eventRepo, new SharingSettingsRepository(db));
    deepLinkService = new DeepLinkService(new DeepLinkRepository(db));
    inviter = userRepo.create({ telegram_id: INVITER_ID, timezone: 'UTC', first_name: 'Alex' });
    userRepo.create({ telegram_id: INVITEE_ID, timezone: 'UTC' });
    const event = eventService.createEvent({
      user_id: INVITER_ID,
      title: 'Launch Party',
      start_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      timezone: 'UTC',
    });
    eventId = event.id;
  });

  test('Cancel after the first confirmed delivery keeps its receipt and never creates the second invitation', async () => {
    let cancelled = false;
    const secondId = INVITEE_ID + 10;
    userRepo.create({ telegram_id: secondId, timezone: 'UTC' });
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => {
        cancelled = true;
        return { message_id: 901 };
      },
    };
    const result = await deliverPickerInvitations(
      {
        eventId,
        inviter,
        invitees: [{ userId: INVITEE_ID }, { userId: secondId }],
        lang: 'en',
        fallbackChatId: INVITER_ID,
      },
      makeDeps(sender, { isCancelled: () => cancelled }),
    );
    expect(invitationRepo.findActiveByEventAndInvitee(eventId, INVITEE_ID)?.message_id).toBe(901);
    expect(invitationRepo.findActiveByEventAndInvitee(eventId, secondId)).toBeNull();
    expect(result.receipts).toEqual([{ eventId, recipientId: INVITEE_ID, outcome: 'delivered' }]);
  });

  test('no invitationService → notConfigured, nothing created or sent', async () => {
    let sent = false;
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 9 }) };
    sender.sendMessage = async () => {
      sent = true;
      return { message_id: 1 };
    };
    const outcome = await deliverPickerInvitation(
      { eventId, inviter, inviteeId: INVITEE_ID, fallbackChatId: INVITER_ID },
      makeDeps(sender, { invitationService: undefined }),
    );
    expect(outcome).toEqual({ kind: 'notConfigured' });
    expect(sent).toBe(false);
  });

  test('invitationService rejects → error outcome with the reason (no invitation row)', async () => {
    // Inviting yourself is rejected by InvitationService.
    const outcome = await deliverPickerInvitation(
      { eventId, inviter, inviteeId: INVITER_ID, fallbackChatId: INVITER_ID },
      makeDeps(SENDER_BASE),
    );
    expect(outcome).toEqual({ kind: 'error', error: 'Cannot invite yourself' });
  });

  test('bot API success → delivered', async () => {
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 42 }) };
    const outcome = await deliverPickerInvitation(
      { eventId, inviter, inviteeId: INVITEE_ID, fallbackChatId: INVITER_ID },
      makeDeps(sender),
    );
    expect(outcome).toEqual({ kind: 'delivered' });
  });

  test('persists the picker-supplied invitee_username on the created invitation row', async () => {
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 42 }) };
    await deliverPickerInvitation(
      { eventId, inviter, inviteeId: INVITEE_ID, inviteeUsername: 'invitee_handle', fallbackChatId: INVITER_ID },
      makeDeps(sender),
    );
    const row = invitationRepo.findActiveByEventAndInvitee(eventId, INVITEE_ID);
    expect(row).not.toBeNull();
    expect(row!.invitee_username).toBe('invitee_handle');
  });

  test('bot API fails, deep link available → deeplink, fallback sent to inviter private chat', async () => {
    const sentMessages: { chatId: number; text: string }[] = [];
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => null,
      sendMessage: async (chatId, text) => {
        sentMessages.push({ chatId, text });
        return { message_id: 1 };
      },
    };
    const outcome = await deliverPickerInvitation(
      { eventId, inviter, inviteeId: INVITEE_ID, fallbackChatId: INVITER_ID },
      makeDeps(sender),
    );
    expect(outcome).toEqual({ kind: 'deeplink' });
    // P2-1: the private deep-link fallback must land in the inviter's private chat,
    // never in a group. No message may go to a group id.
    expect(sentMessages.some((m) => m.chatId === INVITER_ID)).toBe(true);
    expect(sentMessages.some((m) => m.chatId === GROUP_ID)).toBe(false);
  });

  test('bot API fails, no deep link configured → failed', async () => {
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => null,
      sendMessage: async () => ({ message_id: 1 }),
    };
    const outcome = await deliverPickerInvitation(
      { eventId, inviter, inviteeId: INVITEE_ID, fallbackChatId: INVITER_ID },
      makeDeps(sender, { deepLinkService: undefined, botUsername: undefined }),
    );
    expect(outcome).toEqual({ kind: 'failed' });
  });

  test("allowInviterSession:false → the inviter's session is skipped even when it would have succeeded", async () => {
    let sessionCalled = false;
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => null,
      sendMessage: async () => ({ message_id: 1 }),
      sendAsConnectedUser: async () => {
        sessionCalled = true;
        return true;
      },
    };
    const outcome = await deliverPickerInvitation(
      { eventId, inviter, inviteeId: INVITEE_ID, fallbackChatId: INVITER_ID, allowInviterSession: false },
      makeDeps(sender),
    );
    expect(sessionCalled).toBe(false);
    // Bot API failed, the inviter's session disabled → deep-link fallback path.
    expect(outcome).toEqual({ kind: 'deeplink' });
  });

  test('group target failed Bot-API delivery → failed (not deeplink), no forward link to inviter (#97)', async () => {
    const sentToInviter: string[] = [];
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => null,
      sendMessage: async (chatId, text) => {
        if (chatId === INVITER_ID) sentToInviter.push(text);
        return { message_id: 1 };
      },
    };
    const outcome = await deliverPickerInvitation(
      {
        eventId,
        inviter,
        inviteeId: GROUP_ID,
        fallbackChatId: INVITER_ID,
        allowInviterSession: false,
        isGroupTarget: true,
      },
      makeDeps(sender),
    );
    // A forward deep-link cannot be accepted in a group, so the outcome must be an honest
    // failure — never a deeplink — and no useless "forward this link" message is sent.
    expect(outcome).toEqual({ kind: 'failed' });
    expect(sentToInviter).toHaveLength(0);
  });

  test('invitationService.sendInvitation throwing → error outcome, not a propagated throw (#96)', async () => {
    const svc = invitationServiceWith(() => {
      throw new Error('invitation service exploded');
    });
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    const outcome = await deliverPickerInvitation(
      { eventId, inviter, inviteeId: INVITEE_ID, fallbackChatId: INVITER_ID },
      makeDeps(sender, { invitationService: svc }),
    );
    expect(outcome.kind).toBe('error');
  });
});

describe('deliverPickerInvitations (batch)', () => {
  let db: Database;
  let userRepo: UserRepository;
  let contactRepo: ContactRepository;
  let invitationRepo: InvitationRepository;
  let eventRepo: EventRepository;
  let eventService: EventService;
  let invitationService: InvitationService;
  let deepLinkService: DeepLinkService;
  let inviter: User;
  let eventId: number;

  const SENDER_BASE: TelegramSender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
  };

  function makeDeps(sender: TelegramSender, extra: Partial<PickerInvitationDeps> = {}): PickerInvitationDeps {
    return {
      sender,
      invitationService,
      eventService,
      invitationRepo,
      userRepo,
      deepLinkService,
      botUsername: 'TestBot',
      contactRepo,
      ...extra,
    };
  }

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db, migrations);
    userRepo = new UserRepository(db);
    contactRepo = new ContactRepository(db);
    invitationRepo = new InvitationRepository(db);
    eventRepo = new EventRepository(db);
    eventService = new EventService({ eventRepo });
    invitationService = new InvitationService(invitationRepo, eventRepo, new SharingSettingsRepository(db));
    deepLinkService = new DeepLinkService(new DeepLinkRepository(db));
    inviter = userRepo.create({ telegram_id: INVITER_ID, timezone: 'UTC', first_name: 'Alex' });
    userRepo.create({ telegram_id: 201, timezone: 'UTC', first_name: 'Alice' });
    userRepo.create({ telegram_id: 202, timezone: 'UTC', first_name: 'Bob' });
    userRepo.create({ telegram_id: 203, timezone: 'UTC', first_name: 'Carol' });
    const event = eventService.createEvent({
      user_id: INVITER_ID,
      title: 'Launch Party',
      start_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      timezone: 'UTC',
    });
    eventId = event.id;
  });

  test('delivers serially (never overlapping) and preserves input order of result lines', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return { message_id: 1 };
      },
    };
    const result = await deliverPickerInvitations(
      {
        eventId,
        inviter,
        lang: 'en',
        fallbackChatId: INVITER_ID,
        invitees: [
          { userId: 201, firstName: 'Alice' },
          { userId: 202, firstName: 'Bob' },
          { userId: 203, firstName: 'Carol' },
        ],
      },
      makeDeps(sender),
    );
    // Serial delivery is REQUIRED: an invitee who never started the bot is sent the invitation
    // from the inviter's own Telegram session (one send-as-user.py spawn on that one account),
    // so at most one send may ever be in flight at a time.
    expect(maxInFlight).toBe(1);
    // Order preserved 1:1 with the input invitee list.
    expect(result.statusLines).toHaveLength(3);
    expect(result.statusLines[0]).toContain('Alice');
    expect(result.statusLines[1]).toContain('Bob');
    expect(result.statusLines[2]).toContain('Carol');
    expect(result.aiResultLines[0]).toContain('Alice');
    expect(result.aiResultLines[1]).toContain('Bob');
    expect(result.aiResultLines[2]).toContain('Carol');
    expect(result.receipts).toEqual(
      [201, 202, 203].map((recipientId) => ({ eventId, recipientId, outcome: 'delivered' })),
    );
  });

  test.each([
    { lang: 'en' as const, withLink: false },
    { lang: 'ru' as const, withLink: false },
    { lang: 'en' as const, withLink: true },
    { lang: 'ru' as const, withLink: true },
  ])('lost acknowledgement stays uncertain ($lang, link: $withLink)', async ({ lang, withLink }) => {
    const acceptedByRemote: number[] = [];
    const sentToInviter: string[] = [];
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async (recipientId) => {
        // Telegram accepted the invitation, but the client never received its acknowledgement.
        acceptedByRemote.push(recipientId);
        throw new Error('Connection reset before acknowledgement');
      },
      sendMessage: async (chatId, text) => {
        expect(chatId).toBe(INVITER_ID);
        sentToInviter.push(text);
        return { message_id: 1 };
      },
    };
    const result = await deliverPickerInvitations(
      {
        eventId,
        inviter: { ...inviter, language: lang },
        lang,
        fallbackChatId: INVITER_ID,
        invitees: [{ userId: 201, firstName: 'Alice' }],
      },
      makeDeps(sender, withLink ? {} : { deepLinkService: undefined, botUsername: undefined }),
    );
    expect(acceptedByRemote).toEqual([201]);
    expect(invitationRepo.getByEvent(eventId)).toHaveLength(1);
    expect(result.receipts).toEqual([
      { eventId, recipientId: 201, outcome: withLink ? 'manual_forward' : 'unconfirmed' },
    ]);
    expect(result.aiResultLines[0]).toContain('direct delivery unconfirmed');
    expect(result.statusLines[0]).toContain(
      lang === 'en' ? 'direct delivery unconfirmed' : 'прямая доставка не подтверждена',
    );
    expect(sentToInviter).toHaveLength(1);
    expect(sentToInviter[0]).toContain(
      lang === 'en' ? 'Could not confirm direct delivery' : 'Не удалось подтвердить прямую доставку',
    );
    if (withLink) {
      expect(sentToInviter[0]).toContain(
        lang === 'en' ? 'If the invitation did not arrive' : 'Если приглашение не пришло',
      );
    }
  });

  test('one invitee throwing in the invitation pipeline does not abort the batch (#96)', async () => {
    const realSvc = invitationService;
    const svc = invitationServiceWith((e, i, id, u) => {
      if (id === 202) throw new Error('invitation service exploded');
      return realSvc.sendInvitation(e, i, id, u);
    });
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    const result = await deliverPickerInvitations(
      {
        eventId,
        inviter,
        lang: 'en',
        fallbackChatId: INVITER_ID,
        invitees: [
          { userId: 201, firstName: 'Alice' },
          { userId: 202, firstName: 'Bob' },
          { userId: 203, firstName: 'Carol' },
        ],
      },
      makeDeps(sender, { invitationService: svc }),
    );
    expect(result.statusLines).toHaveLength(3);
    expect(result.statusLines[0]).toBe('✅ Alice');
    expect(result.statusLines[2]).toBe('✅ Carol');
    // The failing invitee still produces a (failure) line — its error did not abort the batch.
    expect(result.statusLines[1]).toContain('Bob');
    expect(result.aiResultLines[1]).toContain('invitation outcome unconfirmed');
    expect(result.receipts[1]).toEqual({ eventId, recipientId: 202, outcome: 'unconfirmed' });
  });

  test('a throwing contact upsert does NOT cancel that invitee delivery (side effect is isolated)', async () => {
    const realUpsert = contactRepo.upsert.bind(contactRepo);
    spyOn(contactRepo, 'upsert').mockImplementation((userId, name, username, telegramId, preferredName) => {
      if (telegramId === 202) throw new Error('contact write failed');
      return realUpsert(userId, name, username, telegramId, preferredName);
    });
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    const result = await deliverPickerInvitations(
      {
        eventId,
        inviter,
        lang: 'en',
        fallbackChatId: INVITER_ID,
        invitees: [
          { userId: 201, firstName: 'Alice' },
          { userId: 202, firstName: 'Bob' },
          { userId: 203, firstName: 'Carol' },
        ],
      },
      makeDeps(sender),
    );
    expect(result.statusLines).toHaveLength(3);
    expect(result.statusLines[0]).toBe('✅ Alice');
    // The contact write is a side effect — its throw must NOT abort Bob's invitation delivery.
    expect(result.statusLines[1]).toBe('✅ Bob');
    expect(result.statusLines[2]).toBe('✅ Carol');
  });

  test('each failed invitee gets a deep-link fallback that names that invitee (no cross-wiring)', async () => {
    const sentToInviter: string[] = [];
    const sender: TelegramSender = {
      ...SENDER_BASE,
      // Both invitees fail Bot API → each gets a private deep-link fallback to the inviter.
      sendInvitation: async () => null,
      sendMessage: async (chatId, text) => {
        if (chatId === INVITER_ID) sentToInviter.push(text);
        return { message_id: 1 };
      },
    };
    const result = await deliverPickerInvitations(
      {
        eventId,
        inviter,
        lang: 'en',
        fallbackChatId: INVITER_ID,
        invitees: [
          { userId: 201, firstName: 'Alice' },
          { userId: 202, firstName: 'Bob' },
        ],
      },
      makeDeps(sender),
    );
    expect(result.statusLines).toHaveLength(2);
    // Two distinct fallback messages, each identifying its own invitee — so the inviter can't
    // forward Alice's link to Bob.
    const aliceMsg = sentToInviter.find((m) => m.includes('Alice'));
    const bobMsg = sentToInviter.find((m) => m.includes('Bob'));
    expect(aliceMsg).toBeDefined();
    expect(bobMsg).toBeDefined();
    expect(aliceMsg).not.toContain('Bob');
    expect(bobMsg).not.toContain('Alice');
  });

  test('fallback uses the picker display name even when the invitee has no DB row/username', async () => {
    const NO_ROW_ID = 9001; // never created in userRepo, no username — only a picker firstName
    const sentToInviter: string[] = [];
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => null,
      sendMessage: async (chatId, text) => {
        if (chatId === INVITER_ID) sentToInviter.push(text);
        return { message_id: 1 };
      },
    };
    const result = await deliverPickerInvitations(
      {
        eventId,
        inviter,
        lang: 'en',
        fallbackChatId: INVITER_ID,
        invitees: [{ userId: NO_ROW_ID, firstName: 'Zoe' }],
      },
      makeDeps(sender),
    );
    expect(result.statusLines).toHaveLength(1);
    const fallback = sentToInviter.find((m) => m.includes('Zoe'));
    expect(fallback).toBeDefined();
    // Must NOT fall through to the numeric id placeholder.
    expect(fallback).not.toContain(`#${NO_ROW_ID}`);
  });

  test('upserts each invitee as a contact', async () => {
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    await deliverPickerInvitations(
      {
        eventId,
        inviter,
        lang: 'en',
        fallbackChatId: INVITER_ID,
        invitees: [{ userId: 201, firstName: 'Alice', username: 'alice_u' }],
      },
      makeDeps(sender),
    );
    const contact = contactRepo.findByTelegramId(INVITER_ID, 201);
    expect(contact).not.toBeNull();
    expect(contact!.name).toBe('Alice');
  });
});

describe('buildChatSharedResultText', () => {
  test('delivered → invite_delivered with the title HTML-escaped', () => {
    const text = buildChatSharedResultText('en', 'Party <b>X</b> & Co', { kind: 'delivered' });
    expect(text).toContain('Party &lt;b&gt;X&lt;/b&gt; &amp; Co');
    // The injected angle brackets must be escaped, not passed through as live markup.
    expect(text).not.toContain('<b>X</b>');
  });

  test('error → both the title and the error string are HTML-escaped', () => {
    const text = buildChatSharedResultText('en', 'Title <i>', { kind: 'error', error: 'bad <script>' });
    expect(text).toContain('Title &lt;i&gt;');
    expect(text).toContain('bad &lt;script&gt;');
    expect(text).not.toContain('<script>');
  });

  test('RU delivered uses the Russian string', () => {
    const text = buildChatSharedResultText('ru', 'Вечеринка', { kind: 'delivered' });
    expect(text).toContain('отправлено');
    expect(text).toContain('Вечеринка');
  });
});

describe('runPickerBatchWithAck (reply-fast ack)', () => {
  let db: Database;
  let userRepo: UserRepository;
  let contactRepo: ContactRepository;
  let invitationRepo: InvitationRepository;
  let eventRepo: EventRepository;
  let eventService: EventService;
  let invitationService: InvitationService;
  let deepLinkService: DeepLinkService;
  let inviter: User;
  let eventId: number;

  const SENDER_BASE: TelegramSender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
  };

  function makeDeps(sender: TelegramSender, extra: Partial<PickerInvitationDeps> = {}): PickerInvitationDeps {
    return {
      sender,
      invitationService,
      eventService,
      invitationRepo,
      userRepo,
      deepLinkService,
      botUsername: 'TestBot',
      contactRepo,
      ...extra,
    };
  }

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db, migrations);
    userRepo = new UserRepository(db);
    contactRepo = new ContactRepository(db);
    invitationRepo = new InvitationRepository(db);
    eventRepo = new EventRepository(db);
    eventService = new EventService({ eventRepo });
    invitationService = new InvitationService(invitationRepo, eventRepo, new SharingSettingsRepository(db));
    deepLinkService = new DeepLinkService(new DeepLinkRepository(db));
    inviter = userRepo.create({ telegram_id: INVITER_ID, timezone: 'UTC', first_name: 'Alex' });
    userRepo.create({ telegram_id: 201, timezone: 'UTC', first_name: 'Alice' });
    userRepo.create({ telegram_id: 202, timezone: 'UTC', first_name: 'Bob' });
    const event = eventService.createEvent({
      user_id: INVITER_ID,
      title: 'Launch Party',
      start_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      timezone: 'UTC',
    });
    eventId = event.id;
  });

  test('Cancel after one delivery finalizes only the owned ack with that durable result', async () => {
    const controller = new AbortController();
    const chat = makeTelegramChat();
    const delivered: number[] = [];
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async (recipientId) => {
        delivered.push(recipientId);
        controller.abort();
        return { message_id: 901 };
      },
    };
    const result = await runPickerBatchWithAck(
      {
        eventId,
        inviter,
        lang: 'en',
        fallbackChatId: INVITER_ID,
        invitees: [
          { userId: 201, firstName: 'Alice' },
          { userId: 202, firstName: 'Bob' },
        ],
      },
      makeDeps(sender, { signal: controller.signal, isCancelled: () => controller.signal.aborted }),
      createPickerAckIo(chat.send, chat.edit),
    );
    expect(delivered).toEqual([201]);
    expect(invitationRepo.findActiveByEventAndInvitee(eventId, 201)?.message_id).toBe(901);
    expect(invitationRepo.findActiveByEventAndInvitee(eventId, 202)).toBeNull();
    expect(result.receipts).toEqual([{ eventId, recipientId: 201, outcome: 'delivered' }]);
    expect(result.aiResultLines).toEqual([pickerAiLine('Alice', 201, { kind: 'delivered' })]);
    expect(chat.messages).toHaveLength(1);
    expect(chat.edits).toHaveLength(1);
    expect(chat.edits[0]?.messageId).toBe(7849);
    expect(chat.messages[0]?.text).toContain(t('en').cancelled);
    expect(chat.messages[0]?.text).toContain('✅ Alice');
    expect(chat.messages[0]?.text).not.toContain('Bob');
    expect(chat.sent).toHaveLength(2); // The original ack plus the removed keyboard message.
  });

  test('Cancel during a failed final ack edit prevents a new fallback message and preserves delivery', async () => {
    const controller = new AbortController();
    const editEntered = Promise.withResolvers<void>();
    const releaseEdit = Promise.withResolvers<void>();
    const sends: string[] = [];
    const edits: number[] = [];
    let deliveries = 0;
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => {
        deliveries += 1;
        return { message_id: 902 };
      },
    };
    const pending = runPickerBatchWithAck(
      { eventId, inviter, lang: 'en', fallbackChatId: INVITER_ID, invitees: [{ userId: 201, firstName: 'Alice' }] },
      makeDeps(sender, { signal: controller.signal, isCancelled: () => controller.signal.aborted }),
      {
        sendAck: async (text) => {
          sends.push(text);
          return { message_id: 555 };
        },
        editAck: async (messageId) => {
          edits.push(messageId);
          editEntered.resolve();
          await releaseEdit.promise;
          throw new Error('Synthetic ack edit failure');
        },
        clearKeyboard: async () => {},
      },
    );
    try {
      await editEntered.promise;
      controller.abort();
      releaseEdit.resolve();
      const result = await pending;
      expect(edits).toEqual([555]);
      expect(sends).toEqual([t('en').invite_picker_sending]);
      expect(deliveries).toBe(1);
      expect(invitationRepo.findActiveByEventAndInvitee(eventId, 201)?.message_id).toBe(902);
      expect(result.receipts).toEqual([{ eventId, recipientId: 201, outcome: 'delivered' }]);
    } finally {
      releaseEdit.resolve();
      await pending;
    }
  });

  test('acks immediately, then delivers, then edits the ack in place with the final status', async () => {
    const events: string[] = [];
    let editedText = '';
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => {
        events.push('deliver');
        return { message_id: 1 };
      },
    };
    const io: PickerAckIo = {
      sendAck: async (text) => {
        events.push(`sendAck:${text}`);
        return { message_id: 555 };
      },
      editAck: async (messageId, text) => {
        events.push(`editAck:${messageId}`);
        editedText = text;
      },
      clearKeyboard: async () => {
        events.push('clearKeyboard');
      },
    };
    const result = await runPickerBatchWithAck(
      { eventId, inviter, lang: 'en', fallbackChatId: INVITER_ID, invitees: [{ userId: 201, firstName: 'Alice' }] },
      makeDeps(sender),
      io,
    );
    // Reply-fast: the "sending…" ack goes out BEFORE any delivery work, the picker keyboard is
    // cleared before the long delivery, and the final status is an EDIT of that same message AFTER
    // delivery completes — never a second fresh message.
    expect(events).toEqual([`sendAck:${t('en').invite_picker_sending}`, 'clearKeyboard', 'deliver', 'editAck:555']);
    expect(editedText).toBe(`${t('en').invite_picker_header}\n✅ Alice`);
    expect(result.aiResultLines).toEqual([pickerAiLine('Alice', 201, { kind: 'delivered' })]);
  });

  test('uses the Russian sending ack when lang is ru', async () => {
    const sentTexts: string[] = [];
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    const io: PickerAckIo = {
      sendAck: async (text) => {
        sentTexts.push(text);
        return { message_id: 1 };
      },
      editAck: async () => {},
      clearKeyboard: async () => {},
    };
    await runPickerBatchWithAck(
      { eventId, inviter, lang: 'ru', fallbackChatId: INVITER_ID, invitees: [{ userId: 201, firstName: 'Алиса' }] },
      makeDeps(sender),
      io,
    );
    expect(sentTexts[0]).toBe(t('ru').invite_picker_sending);
  });

  test('returns the AI result lines verbatim from the serial delivery (pickerAiLine preserved)', async () => {
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    const io: PickerAckIo = {
      sendAck: async () => ({ message_id: 1 }),
      editAck: async () => {},
      clearKeyboard: async () => {},
    };
    const result = await runPickerBatchWithAck(
      {
        eventId,
        inviter,
        lang: 'en',
        fallbackChatId: INVITER_ID,
        invitees: [
          { userId: 201, firstName: 'Alice' },
          { userId: 202, firstName: 'Bob' },
        ],
      },
      makeDeps(sender),
      io,
    );
    expect(result.aiResultLines).toEqual([
      pickerAiLine('Alice', 201, { kind: 'delivered' }),
      pickerAiLine('Bob', 202, { kind: 'delivered' }),
    ]);
  });

  test('edit failure (deleted message / 429) falls back to sending the final status as a new message', async () => {
    const sends: string[] = [];
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    const io: PickerAckIo = {
      sendAck: async (text) => {
        sends.push(text);
        return { message_id: 555 };
      },
      editAck: async () => {
        throw new Error('message to edit not found');
      },
      clearKeyboard: async () => {},
    };
    const result = await runPickerBatchWithAck(
      { eventId, inviter, lang: 'en', fallbackChatId: INVITER_ID, invitees: [{ userId: 201, firstName: 'Alice' }] },
      makeDeps(sender),
      io,
    );
    // The user must never be left staring at "sending…": when the edit fails, the final status is
    // sent as a fresh message instead.
    expect(sends).toEqual([t('en').invite_picker_sending, `${t('en').invite_picker_header}\n✅ Alice`]);
    expect(result.aiResultLines).toEqual([pickerAiLine('Alice', 201, { kind: 'delivered' })]);
  });

  test('edit failure AND the fallback re-send failing is swallowed (double failure never throws)', async () => {
    let sendCount = 0;
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    const io: PickerAckIo = {
      sendAck: async () => {
        sendCount += 1;
        // First call is the "sending…" ack (succeeds); the second is the edit-failure fallback,
        // which also fails (e.g. the chat is gone). The orchestrator must NOT propagate that throw.
        if (sendCount === 1) return { message_id: 555 };
        throw new Error('chat not found');
      },
      editAck: async () => {
        throw new Error('message to edit not found');
      },
      clearKeyboard: async () => {},
    };
    const result = await runPickerBatchWithAck(
      { eventId, inviter, lang: 'en', fallbackChatId: INVITER_ID, invitees: [{ userId: 201, firstName: 'Alice' }] },
      makeDeps(sender),
      io,
    );
    // The batch result is still returned even though the user is unreachable on BOTH the edit and
    // the re-send — the double failure is logged and swallowed, never thrown.
    expect(result.aiResultLines).toEqual([pickerAiLine('Alice', 201, { kind: 'delivered' })]);
    expect(sendCount).toBe(2);
  });

  test('users_shared: picker keyboard removed, ack sent editable and finalized by editing it in place', async () => {
    const chat = makeTelegramChat();
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    await runPickerBatchWithAck(
      { eventId, inviter, lang: 'en', fallbackChatId: INVITER_ID, invitees: [{ userId: 201, firstName: 'Alice' }] },
      makeDeps(sender),
      createPickerAckIo(chat.send, chat.edit),
    );
    const finalText = `${t('en').invite_picker_header}\n✅ Alice`;
    // The reply keyboard went away through a throwaway ReplyKeyboardRemove message, deleted at once…
    expect(chat.sent).toContainEqual(REMOVE_KEYBOARD_MESSAGE);
    // …so exactly one message stays: the ack, sent plain (editable) and rewritten with the status.
    expect(chat.messages).toEqual([{ id: 7849, text: finalText, params: {} }]);
    expect(chat.edits).toEqual([{ messageId: 7849, text: finalText, parseMode: undefined }]);
  });

  test('a failed keyboard removal never blocks delivery or the in-place finalize', async () => {
    const chat = makeTelegramChat();
    const send: typeof chat.send = async (text, params) => {
      if ('reply_markup' in params) throw new Error('Too Many Requests: retry after 5');
      return chat.send(text, params);
    };
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 1 }) };
    const result = await runPickerBatchWithAck(
      { eventId, inviter, lang: 'en', fallbackChatId: INVITER_ID, invitees: [{ userId: 201, firstName: 'Alice' }] },
      makeDeps(sender),
      createPickerAckIo(send, chat.edit),
    );
    expect(result.aiResultLines).toEqual([pickerAiLine('Alice', 201, { kind: 'delivered' })]);
    expect(chat.messages).toEqual([{ id: 7849, text: `${t('en').invite_picker_header}\n✅ Alice`, params: {} }]);
  });
});

describe('runChatShareWithAck (reply-fast group invite)', () => {
  let db: Database;
  let userRepo: UserRepository;
  let contactRepo: ContactRepository;
  let invitationRepo: InvitationRepository;
  let eventRepo: EventRepository;
  let eventService: EventService;
  let invitationService: InvitationService;
  let deepLinkService: DeepLinkService;
  let inviter: User;
  let eventId: number;

  const SENDER_BASE: TelegramSender = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => {},
  };

  function makeDeps(sender: TelegramSender, extra: Partial<PickerInvitationDeps> = {}): PickerInvitationDeps {
    return {
      sender,
      invitationService,
      eventService,
      invitationRepo,
      userRepo,
      deepLinkService,
      botUsername: 'TestBot',
      contactRepo,
      ...extra,
    };
  }

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db, migrations);
    userRepo = new UserRepository(db);
    contactRepo = new ContactRepository(db);
    invitationRepo = new InvitationRepository(db);
    eventRepo = new EventRepository(db);
    eventService = new EventService({ eventRepo });
    invitationService = new InvitationService(invitationRepo, eventRepo, new SharingSettingsRepository(db));
    deepLinkService = new DeepLinkService(new DeepLinkRepository(db));
    inviter = userRepo.create({ telegram_id: INVITER_ID, timezone: 'UTC', first_name: 'Alex' });
    const event = eventService.createEvent({
      user_id: INVITER_ID,
      title: 'Launch Party',
      start_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      timezone: 'UTC',
    });
    eventId = event.id;
  });

  test('Cancel while the group ack is pending clears only that ack and starts no delivery', async () => {
    const controller = new AbortController();
    const chat = makeTelegramChat();
    const io = createPickerAckIo(chat.send, chat.edit, 'HTML');
    const entered = Promise.withResolvers<void>();
    const releaseAck = Promise.withResolvers<void>();
    let deliveries = 0;
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => {
        deliveries += 1;
        return { message_id: 42 };
      },
    };
    const pending = runChatShareWithAck(
      {
        invitation: {
          eventId,
          inviter,
          inviteeId: GROUP_ID,
          fallbackChatId: INVITER_ID,
          allowInviterSession: false,
          isGroupTarget: true,
        },
        lang: 'en',
        title: 'Launch Party',
      },
      makeDeps(sender, { signal: controller.signal, isCancelled: () => controller.signal.aborted }),
      {
        ...io,
        sendAck: async (text) => {
          const ack = await io.sendAck(text);
          entered.resolve();
          await releaseAck.promise;
          return ack;
        },
      },
    );
    try {
      await entered.promise;
      controller.abort();
      releaseAck.resolve();
      await pending;
      expect(deliveries).toBe(0);
      expect(invitationRepo.getByEvent(eventId)).toEqual([]);
      expect(chat.sent).toHaveLength(1);
      expect(chat.messages).toEqual([{ id: 7849, text: t('en').cancelled, params: { parse_mode: 'HTML' } }]);
      expect(chat.edits).toEqual([{ messageId: 7849, text: t('en').cancelled, parseMode: 'HTML' }]);
    } finally {
      releaseAck.resolve();
      await pending;
    }
  });

  test('Cancel after a confirmed group delivery keeps its durable result in the existing ack', async () => {
    const controller = new AbortController();
    const chat = makeTelegramChat();
    let deliveries = 0;
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => {
        deliveries += 1;
        controller.abort();
        return { message_id: 42 };
      },
    };
    const result = await runChatShareWithAck(
      {
        invitation: {
          eventId,
          inviter,
          inviteeId: GROUP_ID,
          fallbackChatId: INVITER_ID,
          allowInviterSession: false,
          isGroupTarget: true,
        },
        lang: 'en',
        title: 'Launch Party',
      },
      makeDeps(sender, { signal: controller.signal, isCancelled: () => controller.signal.aborted }),
      createPickerAckIo(chat.send, chat.edit, 'HTML'),
    );
    expect(deliveries).toBe(1);
    expect(result.outcome).toEqual({ kind: 'delivered' });
    expect(invitationRepo.findActiveByEventAndInvitee(eventId, GROUP_ID)?.message_id).toBe(42);
    expect(chat.sent).toHaveLength(2);
    expect(chat.messages).toHaveLength(1);
    expect(chat.edits).toHaveLength(1);
    expect(chat.edits[0]?.messageId).toBe(7849);
    expect(chat.messages[0]?.text).toContain(t('en').cancelled);
    expect(chat.messages[0]?.text).toContain(t('en').invite_delivered('Launch Party'));
  });

  test('acks immediately, delivers, then edits with the localized group result', async () => {
    const events: string[] = [];
    let editedText = '';
    const sender: TelegramSender = {
      ...SENDER_BASE,
      sendInvitation: async () => {
        events.push('deliver');
        return { message_id: 42 };
      },
    };
    const io: PickerAckIo = {
      sendAck: async (text) => {
        events.push(`sendAck:${text}`);
        return { message_id: 7 };
      },
      editAck: async (messageId, text) => {
        events.push(`editAck:${messageId}`);
        editedText = text;
      },
      clearKeyboard: async () => {
        events.push('clearKeyboard');
      },
    };
    const { outcome } = await runChatShareWithAck(
      {
        invitation: {
          eventId,
          inviter,
          inviteeId: GROUP_ID,
          fallbackChatId: INVITER_ID,
          allowInviterSession: false,
          isGroupTarget: true,
        },
        lang: 'en',
        title: 'Launch Party',
      },
      makeDeps(sender),
      io,
    );
    expect(outcome).toEqual({ kind: 'delivered' });
    expect(events).toEqual([`sendAck:${t('en').invite_group_sending}`, 'clearKeyboard', 'deliver', 'editAck:7']);
    expect(editedText).toBe(t('en').invite_delivered('Launch Party'));
  });

  test('edit failure falls back to sending the final group result as a new message', async () => {
    const sends: string[] = [];
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 42 }) };
    const io: PickerAckIo = {
      sendAck: async (text) => {
        sends.push(text);
        return { message_id: 7 };
      },
      editAck: async () => {
        throw new Error('message to edit not found');
      },
      clearKeyboard: async () => {},
    };
    const { outcome } = await runChatShareWithAck(
      {
        invitation: {
          eventId,
          inviter,
          inviteeId: GROUP_ID,
          fallbackChatId: INVITER_ID,
          allowInviterSession: false,
          isGroupTarget: true,
        },
        lang: 'en',
        title: 'Launch Party',
      },
      makeDeps(sender),
      io,
    );
    expect(outcome).toEqual({ kind: 'delivered' });
    expect(sends).toEqual([t('en').invite_group_sending, t('en').invite_delivered('Launch Party')]);
  });

  test('chat_shared: picker keyboard removed, HTML ack sent editable and finalized by editing it in place', async () => {
    const chat = makeTelegramChat();
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 42 }) };
    await runChatShareWithAck(
      {
        invitation: {
          eventId,
          inviter,
          inviteeId: GROUP_ID,
          fallbackChatId: INVITER_ID,
          allowInviterSession: false,
          isGroupTarget: true,
        },
        lang: 'en',
        title: 'Launch Party',
      },
      makeDeps(sender),
      createPickerAckIo(chat.send, chat.edit, 'HTML'),
    );
    const finalText = t('en').invite_delivered('Launch Party');
    expect(chat.sent).toContainEqual(REMOVE_KEYBOARD_MESSAGE);
    expect(chat.messages).toEqual([{ id: 7849, text: finalText, params: { parse_mode: 'HTML' } }]);
    expect(chat.edits).toEqual([{ messageId: 7849, text: finalText, parseMode: 'HTML' }]);
  });

  test('a throw during delivery finalizes the ack with a failure instead of leaving "sending…"', async () => {
    const sends: string[] = [];
    let editedText: string | undefined;
    const sender: TelegramSender = { ...SENDER_BASE, sendInvitation: async () => ({ message_id: 42 }) };
    // Force a throw OUTSIDE deliverInvitation's own try/catch: deliverPickerInvitation calls
    // eventService.getEvent before delegating, so a throw there exercises the orchestrator's guard.
    spyOn(eventService, 'getEvent').mockImplementation(() => {
      throw new Error('db exploded mid-delivery');
    });
    const io: PickerAckIo = {
      sendAck: async (text) => {
        sends.push(text);
        return { message_id: 7 };
      },
      editAck: async (_id, text) => {
        editedText = text;
      },
      clearKeyboard: async () => {},
    };
    const { outcome } = await runChatShareWithAck(
      {
        invitation: {
          eventId,
          inviter,
          inviteeId: GROUP_ID,
          fallbackChatId: INVITER_ID,
          allowInviterSession: false,
          isGroupTarget: true,
        },
        lang: 'en',
        title: 'Launch Party',
      },
      makeDeps(sender),
      io,
    );
    // The throw is contained: an honest failure outcome, and the ack is edited away from "sending…"
    // so the user is never left staring at the in-progress message.
    expect(outcome.kind).toBe('error');
    expect(sends).toEqual([t('en').invite_group_sending]);
    expect(editedText).toBeDefined();
    expect(editedText).not.toBe(t('en').invite_group_sending);
  });
});
