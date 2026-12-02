import { Database } from 'bun:sqlite';
import { describe, expect, mock, test } from 'bun:test';
import { Scene } from '@gramio/scenes';
import { handleDelete } from '../../../src/bot/commands/delete.ts';
import {
  type CallbackHandlerOpts,
  createCallbackHandler,
  handleProposalAccept,
  handleProposalDecline,
  handleSecretaryAccept,
  handleSecretaryDecline,
  type ProposalDeps,
  parseAiBtnPayload,
  type SecretaryDeps,
} from '../../../src/bot/handlers/callback.handler.ts';
import { EVENT_PICKER_MAX_ITEMS } from '../../../src/bot/keyboards.ts';
import type { BotCallbackContext } from '../../../src/bot/types.ts';
import { migrations } from '../../../src/database/migrations.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { HolidayRepository } from '../../../src/database/repositories/holiday.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import { HolidayService } from '../../../src/services/holiday/holiday-service.ts';
import { NotificationPreferencesService } from '../../../src/services/notification/preferences.ts';

interface MockCallbackCtxOverrides {
  from?: { id: number };
  data?: undefined;
  chat?: { id: number; type: string };
}

function makeCtx(data: string, overrides: MockCallbackCtxOverrides = {}) {
  return {
    data,
    chatId: 100,
    dbUser: { telegram_id: 100, language: 'ru', timezone: 'UTC' },
    answer: mock(() => Promise.resolve()),
    editText: mock(() => Promise.resolve()),
    message: { id: 1, text: '', chat: { id: 100, type: 'private' }, send: mock(() => Promise.resolve()) },
    from: { id: 100 },
    ...overrides,
  };
}

function makeHandler(overrides: { [key: string]: unknown } = {}) {
  const eventService = {
    getEvent: mock(() => ({
      id: 1,
      title: 'Test',
      start_at: '2026-03-17T10:00:00Z',
      end_at: null,
      all_day: 0,
      description: null,
      location: null,
      category: null,
      recurrence_rule: null,
    })),
    getEventsForDay: mock(() => [
      {
        event: { id: 1, title: 'Test', start_at: '2026-03-17T10:00:00Z', recurrence_rule: null },
        occurrence_start: '2026-03-17T10:00:00Z',
        occurrence_end: '2026-03-17T11:00:00Z',
      },
    ]),
    getEventsForWeek: mock(() => []),
    ...overrides,
  };
  return createCallbackHandler(eventService as never, {} as never, {} as never, {} as never);
}

describe('createCallbackHandler', () => {
  test('handles event view callback', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('ev:1');
    await handler(ctx as never);
    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.editText).toHaveBeenCalled();
  });

  test('handles event view cancel', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('ev:cancel');
    await handler(ctx as never);
    expect(ctx.editText).toHaveBeenCalled();
    const text = (ctx.editText.mock.calls[0] as unknown[])[0] as string;
    expect(text).toBe('❌ Закрыто');
  });

  test('handles unknown action gracefully', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('unknown_action:123');
    await handler(ctx as never);
    expect(ctx.answer).toHaveBeenCalled();
  });

  test('handles empty data', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('', { data: undefined });
    await handler(ctx as never);
    // Should return without error
  });

  describe('ai_btn', () => {
    type ButtonClick = NonNullable<CallbackHandlerOpts['onAiButtonClick']>;

    // ai_btn reads only the tap and the click hook. Real services satisfy the handler's other
    // parameters, and the one cast to the full callback context lives here, not at each test.
    function aiButtonHandler(onAiButtonClick?: ButtonClick): <Tap>(tap: Tap) => Promise<void> {
      const db = new Database(':memory:');
      runMigrations(db, migrations);
      const handler = createCallbackHandler(
        new EventService({ eventRepo: new EventRepository(db) }),
        new Scene('unused'),
        new HolidayService(new HolidayRepository(db)),
        new NotificationPreferencesService(new NotificationPreferencesRepository(db)),
        { onAiButtonClick },
      );
      return async (tap) => {
        await handler(tap as unknown as BotCallbackContext);
      };
    }

    // Incident 2026-09-27: the tap replaced a four-event delete list with just '✅ Да', so the
    // chat no longer showed what the user had confirmed.
    test('keeps the question and its formatting and appends the chosen answer', async () => {
      const onAiButtonClick = mock<ButtonClick>(() => Promise.resolve());
      const ctx = makeCtx('ai_btn:Да');
      const question = 'Удалить:\n• Урок (вт, 29 сен, 12:30)\n• Урок (вт, 29 сен, 13:30)\nТочно?';
      const bold = { type: 'bold', offset: 0, length: 8 };
      Object.assign(ctx.message, { text: question, entities: [{ payload: bold }] });
      await aiButtonHandler(onAiButtonClick)(ctx);
      expect(ctx.editText).toHaveBeenCalledWith(`${question}\n\n✅ Да`, { entities: [bold] });
      expect(onAiButtonClick).toHaveBeenCalledWith(100, 100, 'Да');
    });

    test('on a message whose text is unavailable still records the answer', async () => {
      const onAiButtonClick = mock<ButtonClick>(() => Promise.resolve());
      const ctx = makeCtx('ai_btn:Да');
      await aiButtonHandler(onAiButtonClick)(ctx);
      expect(ctx.editText).toHaveBeenCalledWith('✅ Да', { entities: [] });
      expect(onAiButtonClick).toHaveBeenCalledWith(100, 100, 'Да');
    });

    test('records the answer alone when question plus answer is too long, and still continues', async () => {
      const onAiButtonClick = mock<ButtonClick>(() => Promise.resolve());
      const editText = mock((text: string, _opts?: { [key: string]: unknown }) =>
        text.length > 4096 ? Promise.reject(new Error('Bad Request: MESSAGE_TOO_LONG')) : Promise.resolve(),
      );
      const ctx = { ...makeCtx('ai_btn:Да'), editText };
      Object.assign(ctx.message, { text: 'x'.repeat(4096) });
      await aiButtonHandler(onAiButtonClick)(ctx);
      expect(editText).toHaveBeenLastCalledWith('✅ Да');
      expect(onAiButtonClick).toHaveBeenCalledWith(100, 100, 'Да');
    });

    // Two taps racing on the original question: the second edit changes nothing.
    test('a racing duplicate tap does not continue the AI twice', async () => {
      const onAiButtonClick = mock<ButtonClick>(() => Promise.resolve());
      const ctx = makeCtx('ai_btn:Да');
      Object.assign(ctx.message, { text: 'Удалить?' });
      ctx.editText.mockImplementation(() => Promise.reject(new Error('Bad Request: message is not modified')));
      await aiButtonHandler(onAiButtonClick)(ctx);
      expect(onAiButtonClick).not.toHaveBeenCalled();
    });

    // A later tap from a client that still shows the buttons arrives with the message as it is
    // now: the answer is already appended, or is the whole text after the too-long fallback.
    test.each([
      ['kept question', 'Удалить?\n\n✅ Да'],
      ['too-long fallback', '✅ Да'],
      // The user already answered "Нет": a stale "Да" must not run the confirmation after the decline.
      ['another option already chosen', 'Удалить?\n\n✅ Нет'],
      ['another option, too-long fallback', '✅ Нет'],
    ])('a repeat tap on an answered message (%s) does not continue the AI again', async (_state, text) => {
      const onAiButtonClick = mock<ButtonClick>(() => Promise.resolve());
      const ctx = makeCtx('ai_btn:Да');
      Object.assign(ctx.message, { text });
      await aiButtonHandler(onAiButtonClick)(ctx);
      expect(ctx.editText).not.toHaveBeenCalled();
      expect(onAiButtonClick).not.toHaveBeenCalled();
    });

    test('a failed edit that is not about length keeps the question and still hands the answer on', async () => {
      const onAiButtonClick = mock<ButtonClick>(() => Promise.resolve());
      const ctx = makeCtx('ai_btn:Да');
      Object.assign(ctx.message, { text: 'Удалить?' });
      ctx.editText.mockImplementation(() => Promise.reject(new Error('Too Many Requests: retry after 5')));
      await aiButtonHandler(onAiButtonClick)(ctx);
      expect(ctx.editText).toHaveBeenCalledTimes(1);
      expect(onAiButtonClick).toHaveBeenCalledWith(100, 100, 'Да');
    });

    test('preserves a private time answer containing a colon', async () => {
      const onAiButtonClick = mock<ButtonClick>(() => Promise.resolve());
      const ctx = makeCtx('ai_btn:19:00');
      Object.assign(ctx.message, { text: 'Во сколько?' });
      await aiButtonHandler(onAiButtonClick)(ctx);
      expect(ctx.editText).toHaveBeenCalledWith('Во сколько?\n\n✅ 19:00', { entities: [] });
      expect(onAiButtonClick).toHaveBeenCalledWith(100, 100, '19:00');
    });

    test('with userId restriction allows matching user', async () => {
      const onAiButtonClick = mock<ButtonClick>(() => Promise.resolve());
      // User 100 clicks on button restricted to user 100
      const ctx = makeCtx('ai_btn:100:Да', { from: { id: 100 } });
      ctx.message.chat.type = 'group';
      Object.assign(ctx.message, { text: 'Удалить?' });
      await aiButtonHandler(onAiButtonClick)(ctx);
      expect(ctx.editText).toHaveBeenCalledWith('Удалить?\n\n✅ Да', { entities: [] });
      expect(onAiButtonClick).toHaveBeenCalledWith(100, 100, 'Да');
    });

    test('with userId restriction blocks wrong user', async () => {
      // User 200 clicks on button restricted to user 100
      const ctx = makeCtx('ai_btn:100:Нет', { from: { id: 200 } });
      ctx.message.chat.type = 'group';
      await aiButtonHandler()(ctx);
      expect(ctx.answer).toHaveBeenCalledWith({ text: 'Не твой вопрос', show_alert: false });
      expect(ctx.editText).not.toHaveBeenCalled();
    });
  });

  test('share_evt:today shows events for today', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('share_evt:today');
    await handler(ctx as never);
    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.editText).toHaveBeenCalled();
  });

  test('share_evt:evt shows event detail', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('share_evt:evt:1');
    await handler(ctx as never);
    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.editText).toHaveBeenCalled();
  });
});

// ── Event picker pagination: noop label + page: navigation ────────
describe('event picker pagination callbacks', () => {
  function makeUpcomingEvents(count: number) {
    return Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      title: `Event ${i + 1}`,
      start_at: '2026-03-15T10:00:00Z',
      end_at: null,
      recurrence_rule: null,
    }));
  }

  test('ed:noop answers without editing the message', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('ed:noop');
    await handler(ctx as never);
    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.editText).not.toHaveBeenCalled();
  });

  test('ee:noop answers without editing the message', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('ee:noop');
    await handler(ctx as never);
    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.editText).not.toHaveBeenCalled();
  });

  test('invp:noop answers without editing the message', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('invp:noop');
    await handler(ctx as never);
    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.editText).not.toHaveBeenCalled();
  });

  test('ev:noop answers without editing the message', async () => {
    const handler = makeHandler();
    const ctx = makeCtx('ev:noop');
    await handler(ctx as never);
    expect(ctx.answer).toHaveBeenCalled();
    expect(ctx.editText).not.toHaveBeenCalled();
  });

  test('ed:page:1 re-renders page 1 of a 15-event delete picker', async () => {
    const events = makeUpcomingEvents(15);
    const getUpcoming = mock((_id: number, limit: number) => events.slice(0, limit));
    const handler = makeHandler({ getUpcoming });
    const ctx = makeCtx('ed:page:1');

    await handler(ctx as never);

    expect(ctx.answer).toHaveBeenCalled();
    const args = ctx.editText.mock.calls[0] as unknown[];
    const kb = JSON.stringify((args[1] as { reply_markup?: unknown }).reply_markup);
    // page 1 (0-indexed) holds events 11..15 — 5 items, no forward button, has back button
    expect(kb).toContain('"ed:11"');
    expect(kb).toContain('"ed:15"');
    expect(kb).not.toContain('"ed:10"');
    expect(kb).toContain('◀️');
    expect(kb).not.toContain('▶️');
  });

  test('ee:page:1 re-renders page 1 of a 15-event edit picker with a back button and no forward button', async () => {
    const events = makeUpcomingEvents(15);
    const getUpcoming = mock((_id: number, limit: number) => events.slice(0, limit));
    const handler = makeHandler({ getUpcoming });
    const ctx = makeCtx('ee:page:1');

    await handler(ctx as never);

    const args = ctx.editText.mock.calls[0] as unknown[];
    const kb = JSON.stringify((args[1] as { reply_markup?: unknown }).reply_markup);
    expect(kb).toContain('"ee:11"');
    expect(kb).toContain('◀️');
    expect(kb).not.toContain('▶️');
  });

  test('invp:page:1 re-renders page 1 of a 15-event invite picker', async () => {
    const events = makeUpcomingEvents(15);
    const getUpcoming = mock((_id: number, limit: number) => events.slice(0, limit));
    const handler = makeHandler({ getUpcoming });
    const ctx = makeCtx('invp:page:1');

    await handler(ctx as never);

    const args = ctx.editText.mock.calls[0] as unknown[];
    const kb = JSON.stringify((args[1] as { reply_markup?: unknown }).reply_markup);
    expect(kb).toContain('"invp:11"');
    expect(kb).toContain('◀️');
  });

  test('ev:page:1:query re-runs the search and renders page 1 as HTML with continued numbering', async () => {
    const events = makeUpcomingEvents(15);
    const searchEvents = mock(() => events);
    const handler = makeHandler({ searchEvents });
    const ctx = makeCtx('ev:page:1:meeting');

    await handler(ctx as never);

    expect(searchEvents).toHaveBeenCalledWith(100, 'meeting', EVENT_PICKER_MAX_ITEMS + 1);
    const args = ctx.editText.mock.calls[0] as unknown[];
    const text = args[0] as string;
    const options = args[1] as { reply_markup?: unknown; parse_mode?: string };
    const kb = JSON.stringify(options.reply_markup);
    expect(options.parse_mode).toBe('HTML');
    expect(text).toContain('\n11. ');
    expect(text).not.toMatch(/^1\. /m);
    expect(kb).toContain('"ev:11"');
    expect(kb).toContain('◀️');
  });

  for (const data of ['ed:page:-1', 'ee:page:abc', 'invp:page:50', 'ed:page:1e3', 'ev:page:x:meeting', 'ev:page:1']) {
    test(`${data} is ignored: answered, nothing fetched or edited`, async () => {
      const getUpcoming = mock(() => []);
      const searchEvents = mock(() => []);
      const handler = makeHandler({ getUpcoming, searchEvents });
      const ctx = makeCtx(data);

      await handler(ctx as never);

      expect(ctx.answer).toHaveBeenCalled();
      expect(getUpcoming).not.toHaveBeenCalled();
      expect(searchEvents).not.toHaveBeenCalled();
      expect(ctx.editText).not.toHaveBeenCalled();
    });
  }

  // Review of #207: the group SQL limit counts rows before recurring templates expand, so a page
  // fetched with a page-dependent limit dropped a one-off event that sorts after many old templates.
  test('group delete picker: a one-off after 11 older weekly templates is on page 0, pages do not overlap', async () => {
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    const eventRepo = new EventRepository(db);
    const eventService = new EventService({ eventRepo });
    const groupId = -500;
    const day = 86_400_000;
    const now = Date.now();
    for (let i = 0; i < 11; i++) {
      eventRepo.create({
        user_id: 100,
        title: `Weekly ${i}`,
        // first occurrence 4 weeks ago; the next one is 2 days (+i minutes) from now
        start_at: new Date(now - 28 * day + 2 * day + i * 60_000).toISOString(),
        timezone: 'UTC',
        recurrence_rule: 'RRULE:FREQ=WEEKLY',
        owner_type: 'group',
        group_id: groupId,
        created_by: 100,
      });
    }
    const oneOff = eventRepo.create({
      user_id: 100,
      title: 'Tomorrow',
      start_at: new Date(now + day).toISOString(),
      timezone: 'UTC',
      owner_type: 'group',
      group_id: groupId,
      created_by: 100,
    });
    const groupChat = { id: groupId, type: 'supergroup' };
    const groupRepo = { getTimezone: () => 'UTC' };
    // Event titles of a serialized keyboard's event buttons ("<n>. <HH:MM> <title>")
    const titles = (markup: unknown) =>
      [...JSON.stringify(markup).matchAll(/"text":"\d+\. \S+ ([^"]*)","callback_data":"ed:\d+"/g)].map(
        ([, title]) => title,
      );

    const send = mock((_text: string, _options: { reply_markup: unknown }) => Promise.resolve());
    await handleDelete(
      { dbUser: { telegram_id: 100, language: 'en', timezone: 'UTC' }, chat: groupChat, send } as never,
      eventService,
      groupRepo as never,
    );
    const page0 = titles(send.mock.calls[0]?.[1].reply_markup);

    const handler = createCallbackHandler(eventService, {} as never, {} as never, {} as never, {
      groupRepo: groupRepo as never,
    });
    const ctx = makeCtx('ed:page:1', { chat: groupChat });
    await handler(ctx as never);
    const editArgs = ctx.editText.mock.calls[0] as unknown[];
    const page1 = titles(editArgs[1]);

    // Page 0: the one-off, then the first nine templates' next occurrences
    expect(page0).toEqual([oneOff.title, ...Array.from({ length: 9 }, (_, i) => `Weekly ${i}`)]);
    // Page 1 continues where page 0 stopped: the last two templates, then the next week's round
    expect(page1).toEqual(['Weekly 9', 'Weekly 10', ...Array.from({ length: 8 }, (_, i) => `Weekly ${i}`)]);
  });
});

// ── editProposal:accept|reject end-to-end callback wiring ─────────
// Regression coverage: editProposalDeps was never injected in bot/index.ts
// for an unknown period — the button clicks from `sendEditProposal` reached
// the dispatch table but returned early because of the missing dep. These
// tests lock the happy paths so a future refactor can't silently re-break it.

function makeEditProposalDeps(
  overrides: {
    proposalStatus?: 'pending' | 'accepted' | 'rejected';
    proposalEventId?: number;
    ownerId?: number;
    updatedEvent?: { id: number; title: string } | null;
    proposerLang?: 'en' | 'ru';
  } = {},
) {
  const {
    proposalStatus = 'pending',
    proposalEventId = 42,
    ownerId = 100,
    updatedEvent = { id: 42, title: 'Team meeting' },
    proposerLang = 'en',
  } = overrides;

  const updateStatus = mock(() => true);
  const sendMessage = mock(async () => {});

  const eventService = {
    getEvent: mock(() => ({ id: proposalEventId, title: 'Team meeting' })),
    getEventOwnerId: mock(() => ownerId),
    getEventIncludingSoftDeleted: mock(() => ({ id: proposalEventId, title: 'Team meeting' })),
    updateEvent: mock(() => updatedEvent),
    getEventsForDay: mock(() => []),
    getEventsForWeek: mock(() => []),
  };

  const handler = createCallbackHandler(eventService as never, {} as never, {} as never, {} as never, {
    editProposalDeps: {
      editProposalRepo: {
        findById: mock(() => ({
          id: 7,
          event_id: proposalEventId,
          proposer_id: 200,
          changes: JSON.stringify({ title: 'New title' }),
          status: proposalStatus,
          reason: null,
          created_at: '',
        })),
        updateStatus,
      } as never,
      sendMessage,
    },
    userRepo: {
      findByTelegramId: mock(() => ({ telegram_id: 200, language: proposerLang })),
    } as never,
  });

  return { handler, eventService, updateStatus, sendMessage };
}

describe('editProposal callback wiring', () => {
  test('owner Accept: updates status, updates event, notifies proposer with title', async () => {
    const { handler, eventService, updateStatus, sendMessage } = makeEditProposalDeps();
    const ctx = makeCtx('epr:accept:7', { from: { id: 100 } });
    await handler(ctx as never);

    expect(updateStatus).toHaveBeenCalledWith(7, 'accepted');
    expect(eventService.updateEvent).toHaveBeenCalledWith(
      42,
      100,
      { title: 'New title' },
      {
        source: 'proposal_accept',
        skipProposalExpiry: true,
        excludeUserIds: [200],
      },
    );
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [chatId, text] = sendMessage.mock.calls[0] as unknown as [number, string];
    expect(chatId).toBe(200);
    expect(text).toContain('Team meeting');
    expect(text).toContain('accepted');
  });

  test('owner Reject: updates status, notifies proposer with title', async () => {
    const { handler, updateStatus, sendMessage } = makeEditProposalDeps();
    const ctx = makeCtx('epr:reject:7', { from: { id: 100 } });
    await handler(ctx as never);

    expect(updateStatus).toHaveBeenCalledWith(7, 'rejected');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [chatId, text] = sendMessage.mock.calls[0] as unknown as [number, string];
    expect(chatId).toBe(200);
    expect(text).toContain('Team meeting');
    expect(text).toContain('rejected');
  });

  test('Reject still notifies with title even after event is soft-deleted', async () => {
    // Simulates the flow that motivated the whole soft-delete refactor:
    // owner has removed the event before processing the proposal. The
    // notification must still carry the event title via
    // getEventIncludingSoftDeleted.
    const { handler, updateStatus, sendMessage } = makeEditProposalDeps({ updatedEvent: null });
    const ctx = makeCtx('epr:reject:7', { from: { id: 100 } });
    await handler(ctx as never);
    expect(updateStatus).toHaveBeenCalledWith(7, 'rejected');
    const [, text] = sendMessage.mock.calls[0] as unknown as [number, string];
    expect(text).toContain('Team meeting');
  });

  test('non-owner click is rejected with notAuthorized and no side effects', async () => {
    const { handler, eventService, updateStatus, sendMessage } = makeEditProposalDeps({ ownerId: 100 });
    // Different clicker id — not the owner.
    const ctx = makeCtx('epr:accept:7', { from: { id: 999 } });
    (ctx as { dbUser: { telegram_id: number } }).dbUser = {
      telegram_id: 999,
      language: 'en',
      timezone: 'UTC',
    } as never;
    await handler(ctx as never);

    expect(updateStatus).not.toHaveBeenCalled();
    expect(eventService.updateEvent).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(ctx.answer).toHaveBeenCalledWith({ text: 'Not authorized' });
  });
});

const pendingRecord = {
  id: 5,
  owner_id: 10,
  secretary_id: 20,
  permission: 'write' as const,
  status: 'pending' as const,
  dm_message_id: 777,
  created_at: '',
  updated_at: '',
};

function makeDeps(overrides: Partial<SecretaryDeps> & { [key: string]: unknown } = {}) {
  return {
    secretaryRepo: {
      findById: mock(() => pendingRecord),
      updateStatus: mock(() => true),
      setDmMessageId: mock(() => {}),
    },
    userRepo: { findByTelegramId: mock(() => ({ first_name: 'Alice', username: 'alice', telegram_id: 10 })) },
    sendMessage: mock(async () => {}),
    editMessage: mock(async () => {}),
    ...overrides,
  };
}

test('sec:accept: sets status active and notifies owner', async () => {
  const deps = makeDeps();
  await handleSecretaryAccept(5, pendingRecord.secretary_id, deps as never);

  expect(deps.secretaryRepo.updateStatus).toHaveBeenCalledWith(5, 'active');
  expect(deps.sendMessage).toHaveBeenCalledWith(pendingRecord.owner_id, expect.stringContaining('принял'));
});

test('sec:accept: edits invitation message at secretary', async () => {
  const deps = makeDeps();
  await handleSecretaryAccept(5, pendingRecord.secretary_id, deps as never);

  expect(deps.editMessage).toHaveBeenCalledWith(
    pendingRecord.secretary_id,
    pendingRecord.dm_message_id,
    expect.stringContaining('Принято'),
  );
});

test('sec:accept: no-op if record not found', async () => {
  const deps = makeDeps({
    secretaryRepo: { findById: mock(() => null), updateStatus: mock(() => true) },
  });
  await expect(handleSecretaryAccept(5, pendingRecord.secretary_id, deps as never)).resolves.toBeUndefined();
  expect(deps.secretaryRepo.updateStatus).not.toHaveBeenCalled();
});

test('sec:accept: no-op if caller is not the secretary', async () => {
  const deps = makeDeps();
  await handleSecretaryAccept(5, 999, deps as never);

  expect(deps.secretaryRepo.updateStatus).not.toHaveBeenCalled();
});

test('sec:accept: no-op if record is not pending', async () => {
  const deps = makeDeps({
    secretaryRepo: {
      findById: mock(() => ({ ...pendingRecord, status: 'active' as const })),
      updateStatus: mock(() => true),
    },
  });
  await handleSecretaryAccept(5, pendingRecord.secretary_id, deps as never);

  expect(deps.secretaryRepo.updateStatus).not.toHaveBeenCalled();
});

test('sec:decline: sets status declined and notifies owner', async () => {
  const deps = makeDeps();
  await handleSecretaryDecline(5, pendingRecord.secretary_id, deps as never);

  expect(deps.secretaryRepo.updateStatus).toHaveBeenCalledWith(5, 'declined');
  expect(deps.sendMessage).toHaveBeenCalledWith(pendingRecord.owner_id, expect.stringContaining('отклонил'));
});

test('sec:decline: no-op if caller is not the secretary', async () => {
  const deps = makeDeps();
  await handleSecretaryDecline(5, 999, deps as never);

  expect(deps.secretaryRepo.updateStatus).not.toHaveBeenCalled();
});

const basePendingProposal = {
  id: 10,
  proposer_id: 1,
  target_id: 2,
  status: 'pending' as const,
  action: 'create' as const,
  payload: JSON.stringify({
    action: 'create',
    event: {
      title: 'Ретро',
      start_at: '2099-03-20T15:00:00Z',
      end_at: '2099-03-20T16:00:00Z',
      timezone: 'UTC',
    },
  }),
  summary: 'добавить Ретро',
  group_chat_id: -100,
  group_message_id: 555,
  dm_message_id: 777,
  expires_at: '2099-12-31T00:00:00Z',
  group_chat_title: 'Dev Team',
  created_at: '',
  updated_at: '',
};

function makeProposalDeps(overrides: Partial<ProposalDeps> & { [key: string]: unknown } = {}) {
  return {
    proposalRepo: {
      findById: mock(() => basePendingProposal),
      updateStatus: mock(() => true),
    },
    eventService: {
      createEvent: mock(() => ({ id: 99, title: 'Ретро' })),
      updateEvent: mock(() => ({ id: 1 })),
      deleteEvent: mock(() => true),
    },
    userRepo: { findByTelegramId: mock(() => ({ first_name: 'Alice', username: 'alice', telegram_id: 1 })) },
    editMessage: mock(async () => {}),
    sendMessage: mock(async () => {}),
    ...overrides,
  };
}

test('prop:accept: executes create payload as target_id=2, edits DM and group', async () => {
  const deps = makeProposalDeps();
  await handleProposalAccept(10, basePendingProposal.target_id, deps as never);

  expect(deps.proposalRepo.updateStatus).toHaveBeenCalledWith(10, 'accepted');
  expect(deps.eventService.createEvent).toHaveBeenCalledWith(2, expect.objectContaining({ title: 'Ретро' }));
  expect(deps.editMessage).toHaveBeenCalledTimes(2); // DM + group
});

test('prop:accept: event gone → notifies both parties, does not crash', async () => {
  const deps = makeProposalDeps({
    eventService: { createEvent: mock(() => null), updateEvent: mock(() => null), deleteEvent: mock(() => true) },
  });
  await handleProposalAccept(10, basePendingProposal.target_id, deps as never);

  expect(deps.proposalRepo.updateStatus).toHaveBeenCalledWith(10, 'expired');
  expect(deps.sendMessage).toHaveBeenCalledTimes(2); // proposer + target notified
});

test('prop:accept: no-op if status != pending, edits DM only', async () => {
  const deps = makeProposalDeps({
    proposalRepo: {
      findById: mock(() => ({ ...basePendingProposal, status: 'expired' as const })),
      updateStatus: mock(() => true),
    },
  });
  await handleProposalAccept(10, basePendingProposal.target_id, deps as never);

  expect(deps.eventService.createEvent).not.toHaveBeenCalled();
  expect(deps.editMessage).toHaveBeenCalledWith(
    basePendingProposal.target_id,
    basePendingProposal.dm_message_id,
    expect.stringContaining('истекло'),
  );
});

test('prop:accept: no-op if caller is not the target', async () => {
  const deps = makeProposalDeps();
  await handleProposalAccept(10, 999, deps as never);

  expect(deps.proposalRepo.updateStatus).not.toHaveBeenCalled();
  expect(deps.eventService.createEvent).not.toHaveBeenCalled();
});

test('prop:decline: sets declined, edits DM + group, notifies proposer', async () => {
  const deps = makeProposalDeps();
  await handleProposalDecline(10, basePendingProposal.target_id, deps as never);

  expect(deps.proposalRepo.updateStatus).toHaveBeenCalledWith(10, 'declined');
  expect(deps.editMessage).toHaveBeenCalledTimes(2);
  expect(deps.sendMessage).toHaveBeenCalledWith(basePendingProposal.proposer_id, expect.stringContaining('отклонил'));
});

test('prop:decline: no-op if caller is not the target', async () => {
  const deps = makeProposalDeps();
  await handleProposalDecline(10, 999, deps as never);

  expect(deps.proposalRepo.updateStatus).not.toHaveBeenCalled();
});

describe('parseAiBtnPayload', () => {
  test('private chat — plain text payload', () => {
    expect(parseAiBtnPayload('Да')).toEqual({ answerText: 'Да' });
  });

  test('private chat — a time with colon is not mistaken for a user restriction', () => {
    expect(parseAiBtnPayload('19:00')).toEqual({ answerText: '19:00' });
  });

  test('group chat — userId:text payload', () => {
    expect(parseAiBtnPayload('123:Нет', true)).toEqual({ answerText: 'Нет', restrictedToUserId: 123 });
  });

  test('group chat — answer text may itself contain a colon', () => {
    expect(parseAiBtnPayload('123:19:00', true)).toEqual({ answerText: '19:00', restrictedToUserId: 123 });
  });

  test('non-numeric first segment treated as plain text', () => {
    expect(parseAiBtnPayload('text:with:colons')).toEqual({ answerText: 'text:with:colons' });
  });

  test('non-numeric prefix with colons treated as plain text', () => {
    expect(parseAiBtnPayload('yes:please')).toEqual({ answerText: 'yes:please' });
  });
});

describe('geo timezone confirm/dismiss callbacks', () => {
  test('GEO_TZ_CONFIRM updates user timezone and edits message', async () => {
    const update = mock(() => ({ telegram_id: 100, timezone: 'Europe/Moscow' }));
    const handler = createCallbackHandler({} as never, {} as never, {} as never, {} as never, {
      userRepo: { update, findByTelegramId: mock(() => null) } as never,
    });
    const ctx = makeCtx('gtzc:Europe/Moscow');
    await handler(ctx as never);

    expect(update).toHaveBeenCalledTimes(1);
    const [id, data] = update.mock.calls[0] as unknown as [number, { timezone: string; country_code?: string }];
    expect(id).toBe(100);
    expect(data.timezone).toBe('Europe/Moscow');
    expect(data.country_code).toBe('RU');
    expect(ctx.answer).toHaveBeenCalledTimes(1);
    expect(ctx.editText).toHaveBeenCalledTimes(1);
    const editedText = (ctx.editText.mock.calls[0] as unknown[])[0] as string;
    expect(editedText).toContain('Europe/Moscow');
  });

  test('GEO_TZ_DISMISS keeps timezone and edits message', async () => {
    const handler = createCallbackHandler({} as never, {} as never, {} as never, {} as never);
    const ctx = makeCtx('gtzd');
    await handler(ctx as never);

    expect(ctx.answer).toHaveBeenCalledTimes(1);
    expect(ctx.editText).toHaveBeenCalledTimes(1);
    const editedText = (ctx.editText.mock.calls[0] as unknown[])[0] as string;
    expect(editedText).toContain('не изменён');
  });

  test('GEO_TZ_CONFIRM shows error when userRepo is absent', async () => {
    const handler = createCallbackHandler({} as never, {} as never, {} as never, {} as never);
    const ctx = makeCtx('gtzc:Europe/Moscow');
    await handler(ctx as never);

    expect(ctx.answer).toHaveBeenCalledTimes(1);
    const answerArg = ctx.answer.mock.calls[0] as unknown[];
    expect(answerArg[0]).toEqual({ text: 'Ошибка' });
    expect(ctx.editText).not.toHaveBeenCalled();
  });

  test('GEO_TZ_CONFIRM rejects invalid timezone payload', async () => {
    const update = mock(() => null);
    const handler = createCallbackHandler({} as never, {} as never, {} as never, {} as never, {
      userRepo: { update, findByTelegramId: mock(() => null) } as never,
    });
    const ctx = makeCtx('gtzc:Invalid/Timezone_Zone');
    await handler(ctx as never);

    expect(update).not.toHaveBeenCalled();
    expect(ctx.answer).toHaveBeenCalledTimes(1);
    expect(ctx.editText).not.toHaveBeenCalled();
  });
});

describe('group settings timezone callback', () => {
  test('gst:select stores pending input and sends city prompt', async () => {
    const { pendingGroupTzInput } = await import('../../../src/bot/commands/settings.ts');
    const groupRepo = { findByChatId: mock(() => null) };
    const handler = createCallbackHandler({} as never, {} as never, {} as never, {} as never, {
      groupRepo: groupRepo as never,
    });
    const send = mock(() => Promise.resolve());
    const ctx = {
      ...makeCtx('gst:select'),
      chatId: -200,
      send,
    };
    await handler(ctx as never);

    expect(ctx.answer).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    const prompt = send.mock.calls[0] as unknown as [string];
    expect(prompt[0]).toContain('Введите название города');
    const pending = pendingGroupTzInput.get(100);
    expect(pending).toBeDefined();
    expect(pending?.chatId).toBe(-200);
    pendingGroupTzInput.delete(100);
  });

  test('gst:select returns early when chatId is missing', async () => {
    const groupRepo = { findByChatId: mock(() => null) };
    const handler = createCallbackHandler({} as never, {} as never, {} as never, {} as never, {
      groupRepo: groupRepo as never,
    });
    const send = mock(() => Promise.resolve());
    const ctx = {
      ...makeCtx('gst:select'),
      chatId: undefined,
      send,
    };
    await handler(ctx as never);

    expect(ctx.answer).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
});
