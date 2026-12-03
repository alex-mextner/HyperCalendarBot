import { describe, expect, test } from 'bun:test';
import type { TelegramInlineKeyboardMarkup, TelegramUpdate } from 'gramio';
import { createChatLogging } from '../../../src/bot/middleware/chat-logging.ts';
import { createConnectWizardGuard } from '../../../src/bot/middleware/connect-wizard-guard.ts';
import { CONNECT_WIZARD_REDACTION } from '../../../src/bot/scenes/connect-telegram.scene.ts';
import { DatabaseService } from '../../../src/database/index.ts';
import { currentChatTurn } from '../../../src/services/ai/chat-turn-context.ts';
import { ConversationLogger } from '../../../src/services/conversation-logger.ts';
import { cyrillicOption, fakeTelegram } from '../../helpers/ask-user-keyboard.ts';
import { makeCallbackHandler, makeCallbackTap } from '../../helpers/callback-handler.ts';

describe('chat logging when the connect-wizard state cannot be read (GH-519)', () => {
  test('the text is stored as the connect-wizard marker, stays in the chat and still reaches the next handler', async () => {
    const db = new DatabaseService(':memory:');
    const user = db.users.create({ telegram_id: 719_900, language: 'ru', timezone: 'UTC' });
    const guard = createConnectWizardGuard({
      sceneStorage: {
        get: () => {
          throw new Error('storage unavailable');
        },
      },
      // Never reached: the scene row is read first.
      traces: { read: () => undefined, write: () => undefined },
    });
    const logging = createChatLogging({
      conversationLogger: new ConversationLogger(db.chatHistory),
      actionLog: db.actionLog,
      chatHistoryIds: new Map<number, number>(),
      reserveChatTurn: (chatId, rowId) => ({ chatId, rowId, release() {} }),
      isConnectWizardInput: guard.isConnectWizardInput,
    });
    const update: TelegramUpdate = {
      update_id: 1,
      message: {
        message_id: 5,
        date: 1,
        chat: { id: user.telegram_id, type: 'private' },
        from: { id: user.telegram_id, is_bot: false, first_name: 'Synthetic' },
        text: 'Synthetic pass phrase',
      },
    };
    let deleted = false;
    let reachedNext = false;
    const context = {
      dbUser: user,
      update,
      delete: async () => {
        deleted = true;
      },
    };

    await guard.middleware(context, () =>
      logging(context, async () => {
        reachedNext = true;
      }),
    );

    const stored = db.db.query<{ content: string }, []>('SELECT content FROM chat_history').all();
    expect(stored).toEqual([{ content: CONNECT_WIZARD_REDACTION }]);
    expect(deleted).toBe(false);
    expect(reachedNext).toBe(true);
    db.db.close();
  });
});

describe('the row saved for each update', () => {
  function textUpdate(updateId: number, userId: number, text: string): TelegramUpdate {
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1,
        chat: { id: userId, type: 'private' },
        from: { id: userId, is_bot: false, first_name: 'Synthetic' },
        text,
      },
    };
  }

  test('each update’s context names its own row even after a later message replaced the user’s latest row', async () => {
    const db = new DatabaseService(':memory:');
    const user = db.users.create({ telegram_id: 719_901, language: 'ru', timezone: 'UTC' });
    const chatHistoryIds = new Map<number, number>();
    const logging = createChatLogging({
      conversationLogger: new ConversationLogger(db.chatHistory),
      actionLog: db.actionLog,
      chatHistoryIds,
      reserveChatTurn: (chatId, rowId) => ({ chatId, rowId, release() {} }),
      isConnectWizardInput: () => false,
    });
    const first: { dbUser: typeof user; update: TelegramUpdate; chatHistoryId?: number } = {
      dbUser: user,
      update: textUpdate(1, user.telegram_id, 'first'),
    };
    const second: typeof first = { dbUser: user, update: textUpdate(2, user.telegram_id, 'second') };
    const command: typeof first = { dbUser: user, update: textUpdate(3, user.telegram_id, '/today') };

    await logging(first, async () => {});
    await logging(second, async () => {});
    await logging(command, async () => {});

    const rows = db.db
      .query<{ id: number; content: string }, []>(
        "SELECT id, content FROM chat_history WHERE role = 'user' ORDER BY id",
      )
      .all();
    expect(rows.map((row) => row.content).slice(0, 2)).toEqual(['first', 'second']);
    expect(first.chatHistoryId).toBe(rows[0]?.id);
    expect(second.chatHistoryId).toBe(rows[1]?.id);
    expect(chatHistoryIds.get(user.telegram_id)).toBe(rows[1]?.id); // the per-user entry only knows the latest
    expect(command.chatHistoryId).toBeUndefined(); // a command is logged as a command, not as a turn to answer
    db.db.close();
  });

  test('a saved turn holds its place in the chat at once and gives it up when its handling ends', async () => {
    const db = new DatabaseService(':memory:');
    const user = db.users.create({ telegram_id: 719_902, language: 'ru', timezone: 'UTC' });
    const events: string[] = [];
    const logging = createChatLogging({
      conversationLogger: new ConversationLogger(db.chatHistory),
      actionLog: db.actionLog,
      chatHistoryIds: new Map<number, number>(),
      reserveChatTurn: (chatId, rowId) => {
        events.push(`reserve ${chatId}:${rowId}`);
        return { chatId, rowId, release: () => events.push(`release ${rowId}`) };
      },
      isConnectWizardInput: () => false,
    });
    const message: { dbUser: typeof user; update: TelegramUpdate; chatHistoryId?: number } = {
      dbUser: user,
      update: textUpdate(1, user.telegram_id, 'Yes'),
    };
    const command: typeof message = { dbUser: user, update: textUpdate(2, user.telegram_id, '/today') };

    let seenInHandler: number | undefined;
    await logging(message, async () => {
      events.push('handler');
      seenInHandler = currentChatTurn()?.rowId; // what an agent run started by this update finds to take over
    });
    await logging(command, async () => {});

    const rowId = message.chatHistoryId;
    expect(seenInHandler).toBe(rowId);
    expect(currentChatTurn()).toBeUndefined(); // and nothing leaks out of the update
    expect(events).toEqual([`reserve ${user.telegram_id}:${rowId}`, 'handler', `release ${rowId}`]); // none for the command
    db.db.close();
  });
});

describe('chat logging of an ask_user answer', () => {
  const ASKER = 2002;
  const GROUP_CHAT = -100200;

  test.each([true, false])('a rejected ask_user tap is audit-only (message present: %s)', async (hasMessage) => {
    const db = new DatabaseService(':memory:');
    const user = db.users.create({ telegram_id: ASKER, language: 'en', timezone: 'UTC' });
    const logger = new ConversationLogger(db.chatHistory);
    const oldRow = logger.logUserMessage(ASKER, 'Current request remains untouched');
    const chatHistoryIds = new Map([[ASKER, oldRow]]);
    let reservations = 0;
    let continuations = 0;
    const data = 'ai_btn:STALE ANSWER MUST NOT REENTER HISTORY';
    const update: TelegramUpdate = {
      update_id: 1,
      callback_query: {
        id: 'rejected-tap',
        chat_instance: 'synthetic',
        from: { id: ASKER, is_bot: false, first_name: 'Synthetic' },
        data,
        ...(hasMessage
          ? {
              message: {
                message_id: 7,
                date: 1,
                chat: { id: ASKER, type: 'private' },
                text: 'Old synthetic question',
              },
            }
          : { inline_message_id: 'synthetic-inaccessible-message' }),
      },
    };
    const logging = createChatLogging({
      conversationLogger: logger,
      actionLog: db.actionLog,
      chatHistoryIds,
      reserveChatTurn: (chatId, rowId) => {
        reservations += 1;
        return { chatId, rowId, release() {} };
      },
      isConnectWizardInput: () => false,
      isAiQuestionActive: () => !hasMessage,
    });
    const handler = makeCallbackHandler({
      isAiQuestionActive: () => !hasMessage,
      onAiButtonClick: async () => {
        continuations += 1;
      },
    });
    const tap = makeCallbackTap(data, user);
    Object.assign(tap.ctx, {
      chatId: ASKER,
      from: { id: ASKER },
      message: hasMessage ? { id: 7, text: 'Old synthetic question', chat: { id: ASKER, type: 'private' } } : undefined,
    });
    const context = { dbUser: user, update };
    const historyBefore = db.chatHistory.getRecent(ASKER, 30);
    try {
      await logging(context, async () => {
        expect(currentChatTurn()).toBeUndefined();
        await handler(tap.ctx);
      });
      expect(db.chatHistory.getRecent(ASKER, 30)).toEqual(historyBefore);
      expect(chatHistoryIds.get(ASKER)).toBe(oldRow);
      expect(Object.hasOwn(context, 'chatHistoryId')).toBe(false);
      expect(reservations).toBe(0);
      expect(continuations).toBe(0);
      expect(tap.answer).toHaveBeenCalledTimes(1);
      expect(tap.editText).not.toHaveBeenCalled();
      const audit = db.actionLog.query({ user_id: ASKER, action_type: 'callback' });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        user_id: ASKER,
        chat_id: ASKER,
        action_name: 'ai_btn',
        message_id: hasMessage ? 7 : null,
        success: 0,
        input_summary: null,
        result_summary: 'Ignored inactive or inaccessible ask_user question',
      });
      expect(JSON.stringify(audit)).not.toContain('STALE ANSWER');
      expect(update.callback_query?.data).toBe(data);
    } finally {
      db.db.close();
    }
  });

  test('a stale Cancel tap is not saved as a new user turn', async () => {
    expect(await logTap('ai_btn:Отмена', { group: false, active: false })).toEqual([]);
  });

  test('the Cancel acknowledgement does not reintroduce its old question after the boundary', async () => {
    const rows = await logTap('ai_btn:Отмена', { group: false, cancel: true });
    expect(rows.at(-1)?.content).not.toContain('OLD PENDING QUESTION');
  });

  /** Runs one tap through the middleware and returns what chat_history stored. */
  async function logTap(
    data: string,
    {
      group,
      keyboard,
      active = true,
      cancel = false,
    }: { group: boolean; keyboard?: TelegramInlineKeyboardMarkup; active?: boolean; cancel?: boolean },
  ): Promise<{ role: string; content: string; chat_id: number | null }[]> {
    const db = new DatabaseService(':memory:');
    const user = db.users.create({ telegram_id: ASKER, language: 'ru', timezone: 'UTC' });
    const logging = createChatLogging({
      conversationLogger: new ConversationLogger(db.chatHistory),
      actionLog: db.actionLog,
      chatHistoryIds: new Map<number, number>(),
      reserveChatTurn: (chatId, rowId) => ({ chatId, rowId, release() {} }),
      isConnectWizardInput: () => false,
      isAiQuestionActive: () => active,
    });
    const update: TelegramUpdate = {
      update_id: 1,
      callback_query: {
        id: 'tap-1',
        chat_instance: 'synthetic',
        from: { id: ASKER, is_bot: false, first_name: 'Synthetic' },
        data,
        message: {
          message_id: 7,
          date: 1,
          chat: group ? { id: GROUP_CHAT, type: 'supergroup', title: 'Synthetic' } : { id: ASKER, type: 'private' },
          text: 'Как поступить?',
          ...(keyboard ? { reply_markup: keyboard } : {}),
        },
      },
    };
    const context = { dbUser: user, update, editText: async (_text: string) => {} };
    await logging(context, async () => {
      if (cancel) {
        db.chatHistory.recordCancellation(ASKER);
        await context.editText('OLD PENDING QUESTION\n\n✅ Отмена');
      }
    });
    const stored = db.db
      .query<{ role: string; content: string; chat_id: number | null }, []>(
        'SELECT role, content, chat_id FROM chat_history ORDER BY id',
      )
      .all();
    db.db.close();
    return stored;
  }

  for (const group of [false, true]) {
    for (const length of [20, 30, 60, 200]) {
      test(`a ${length}-character answer is stored as the user's turn, ${group ? 'group' : 'private chat'}`, async () => {
        const option = cyrillicOption(length);
        const { sender, sent } = fakeTelegram();
        await sender.sendButtons!(
          group ? GROUP_CHAT : ASKER,
          'Как поступить?',
          [option, 'Нет'],
          'HTML',
          group ? ASKER : undefined,
        );
        const keyboard = sent[0]!;

        const stored = await logTap(keyboard.inline_keyboard[0]![0]!.callback_data!, { group, keyboard });

        expect(stored).toEqual([{ role: 'user', content: option, chat_id: group ? GROUP_CHAT : null }]);
      });
    }
  }

  test('a short answer sent before the index form existed is stored as before', async () => {
    expect(await logTap('ai_btn:19:00', { group: false })).toEqual([{ role: 'user', content: '19:00', chat_id: null }]);
    expect(await logTap(`ai_btn:${ASKER}:Да`, { group: true })).toEqual([
      { role: 'user', content: 'Да', chat_id: GROUP_CHAT },
    ]);
  });

  test('an index tap whose keyboard is gone is logged as a button press, not as something the user said', async () => {
    const stored = await logTap('ai_opt:1', { group: false });

    expect(stored).toHaveLength(1);
    expect(JSON.parse(stored[0]!.content)).toMatchObject({ kind: 'button', label: 'ai_opt', detail: '1' });
  });
});
