import { afterEach, expect, spyOn, test } from 'bun:test';
import { scenes } from '@gramio/scenes';
import { Bot, type TelegramMessageEntity } from 'gramio';
import { z } from 'zod';
import { createMessageHandler } from '../../src/bot/handlers/message.handler.ts';
import { createChatLogging } from '../../src/bot/middleware/chat-logging.ts';
import { createConnectWizardGuard } from '../../src/bot/middleware/connect-wizard-guard.ts';
import { createSceneCommandEscape } from '../../src/bot/middleware/scene-command-escape.ts';
import { createUserResolver } from '../../src/bot/middleware/user-resolver.ts';
import { runWithChatId } from '../../src/bot/scenes/chat-scoped-storage.ts';
import { CONNECT_TELEGRAM_SCENE, CONNECT_WIZARD_REDACTION } from '../../src/bot/scenes/connect-telegram.scene.ts';
import { createConnectWizardTraces } from '../../src/bot/scenes/connect-wizard-trace.ts';
import { createScopedSceneStorage } from '../../src/bot/scenes/index.ts';
import { DatabaseService } from '../../src/database/index.ts';
import { IntentRepository } from '../../src/database/repositories/intent.repository.ts';
import { CalendarBotAgent } from '../../src/services/ai/agent.ts';
import { currentChatTurn } from '../../src/services/ai/chat-turn-context.ts';
import type { TelegramSender } from '../../src/services/ai/types.ts';
import { ConversationLogger } from '../../src/services/conversation-logger.ts';
import { EventService } from '../../src/services/event/event-service.ts';
import { HolidayService } from '../../src/services/holiday/holiday-service.ts';
import { IntentExecutor } from '../../src/services/intent/intent-executor.ts';
import { IntentMatcher } from '../../src/services/intent/intent-matcher.ts';
import type { Level2Step } from '../../src/services/intent/workflow-schema.ts';
import { jsonCodec } from '../../src/utils/json-codec.ts';
import { makeStreamImpl } from '../services/ai/agent-run-helpers.ts';

const USER = 719_922;
const GROUP = -719_922;
const BOT_NAME = 'CancelTestBot';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const TelegramRequest = jsonCodec(
  z.object({
    text: z.string().optional(),
    chat_id: z.number().optional(),
  }),
);

/** Real middleware, repositories, intent executor and agent; only Telegram and model transport are synthetic. */
function fixture() {
  const db = new DatabaseService(':memory:');
  db.users.create({ telegram_id: USER, first_name: 'Synthetic', language: 'en', timezone: 'UTC' });
  const history = new ConversationLogger(db.chatHistory);
  const storage = createScopedSceneStorage(db);
  const guard = createConnectWizardGuard({ sceneStorage: storage, traces: createConnectWizardTraces(db.db) });
  const chatHistoryIds = new Map<number, number>();
  const script = makeStreamImpl([{ kind: 'text', text: 'Fresh task answered.' }]);
  const shown: string[] = [];
  let outgoing = 100;
  const sender: TelegramSender = {
    sendMessage: async (_chatId, text) => {
      shown.push(text);
      return { message_id: outgoing++ };
    },
    editMessageText: async (_chatId, _messageId, text) => {
      shown.push(text);
    },
  };
  const agent = new CalendarBotAgent({}, sender, { streamImpl: script.impl });
  const matcher = new IntentMatcher();
  const intentRepo = new IntentRepository(db.db);
  const eventService = new EventService({ eventRepo: db.events });
  const handler = createMessageHandler({
    agent,
    eventService,
    holidayService: new HolidayService(db.holidays),
    chatHistory: db.chatHistory,
    conversationLogger: history,
    userRepo: db.users,
    eventReminderRepo: db.eventReminders,
    sceneStorage: storage,
    chatHistoryIds,
    botUsername: BOT_NAME,
    botId: 42,
    intentMatcher: matcher,
    intentRepo,
    intentExecutor: new IntentExecutor(),
    workflowSessions: db.workflowSessions,
    actionLogRepo: db.actionLog,
  });
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const method = new URL(request.url).pathname.split('/').at(-1);
      if (method === 'deleteMessage') return Response.json({ ok: true, result: true });
      const payload = TelegramRequest.parse(await request.text());
      if (payload.text !== undefined) shown.push(payload.text);
      const chatId = payload.chat_id ?? USER;
      return Response.json({
        ok: true,
        result: {
          message_id: outgoing++,
          date: 1,
          text: payload.text ?? '',
          chat: { id: chatId, type: chatId === USER ? 'private' : 'supergroup' },
        },
      });
    },
  });
  const observations: { raw: string; contextText: string | undefined; rowId?: number; reservedChat?: number }[] = [];
  const errors: Error[] = [];
  const bot = new Bot('42:synthetic-cancel-routing', {
    info: { id: 42, is_bot: true, first_name: 'Synthetic bot', username: BOT_NAME },
    api: { baseURL: `http://127.0.0.1:${server.port}/bot` },
  })
    .derive(createUserResolver(db))
    .use((ctx, next) => runWithChatId(ctx.update?.message?.chat.id ?? USER, next))
    .use(guard.middleware)
    .use(
      createChatLogging({
        conversationLogger: history,
        actionLog: db.actionLog,
        chatHistoryIds,
        reserveChatTurn: (chatId, rowId) => agent.reserveChatTurn(chatId, rowId),
        isConnectWizardInput: guard.isConnectWizardInput,
      }),
    )
    .use((ctx, next) => {
      if (ctx.is('message') && ctx.text !== undefined) {
        const place = currentChatTurn();
        observations.push({
          raw: ctx.update?.message?.text ?? '',
          contextText: ctx.text,
          rowId: place?.rowId,
          reservedChat: place?.chatId,
        });
      }
      return next();
    })
    .use(
      createSceneCommandEscape(storage, {
        cancelDialogue: (userId, chatId, resumeRowId) => {
          agent.cancelConversation(userId, chatId, db.chatHistory, resumeRowId);
          db.workflowSessions.delete(chatId, userId);
        },
        clearPausedScene: async () => {},
        isConnectWizardInput: guard.isConnectWizardInput,
      }),
    )
    .extend(scenes([], { storage }))
    .use(guard.stopUnhandledInput)
    .on('message', handler);
  bot.onError((ctx) => {
    errors.push(ctx.error);
  });

  let incoming = 1;
  cleanups.push(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    server.stop(true);
    db.db.close();
  });
  async function send(text: string, chatId = USER) {
    const id = incoming++;
    const entities: TelegramMessageEntity[] = [];
    if (text.startsWith('/')) entities.push({ type: 'bot_command', offset: 0, length: text.split(/\s/)[0]!.length });
    const mention = text.indexOf(`@${BOT_NAME}`, text.indexOf('\n') + 1);
    if (mention >= 0) entities.push({ type: 'mention', offset: mention, length: BOT_NAME.length + 1 });
    await bot.updates.handleUpdate({
      update_id: id,
      message: {
        message_id: id,
        date: 1,
        chat:
          chatId === USER
            ? { id: chatId, type: 'private' }
            : { id: chatId, type: 'supergroup', title: 'Synthetic group' },
        from: { id: USER, is_bot: false, first_name: 'Synthetic', language_code: 'en' },
        text,
        entities,
      },
    });
    expect(errors).toEqual([]);
  }
  function seedRule(name: string, phrase: string, steps: Level2Step[]) {
    const id = intentRepo.create({
      canonical_name: name,
      phrases: [phrase],
      trigger_words: [],
      workflow: { version: 2, steps },
      format: 'text',
    });
    intentRepo.updateStatus(id, 'approved');
    matcher.load(intentRepo.getApproved());
    return id;
  }
  return { db, history, storage, chatHistoryIds, agent, script, shown, observations, send, seedRule };
}

test.each([
  '/cancel',
  '/cancel@CancelTestBot',
])('%s plus replacement keeps its raw row and runs the fresh task once', async (prefix) => {
  const f = fixture();
  const oldRow = f.history.logUserMessage(USER, 'Old pending request');
  f.chatHistoryIds.set(USER, oldRow);
  f.history.logBotResponse(USER, 'Old pending question');
  await runWithChatId(USER, () => f.storage.set(`@gramio/scenes:${USER}`, { name: 'add_event', stepId: 0, state: {} }));
  const raw = `${prefix}\nNew task\nShow my free time`;
  await f.send(raw);
  expect(f.script.calls).toHaveLength(1);
  expect(f.shown.at(-1)).toBe('Fresh task answered.');
  const observed = f.observations.at(-1);
  if (!observed || observed.rowId === undefined) throw new Error('Replacement turn was not reserved');
  expect(observed.raw).toBe(raw);
  expect(observed.contextText).toBe(raw);
  expect(observed.rowId).toBeGreaterThan(oldRow);
  expect(observed.reservedChat).toBe(USER);
  const boundary = f.db.chatHistory.latestCancellation(USER)!;
  expect(boundary.resumeRowId).toBe(observed.rowId);
  expect(
    f.db.db.query<{ content: string }, [number]>('SELECT content FROM chat_history WHERE id = ?').get(observed.rowId),
  ).toEqual({ content: raw });
  expect(
    f.db.db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM chat_history WHERE json_valid(content) AND json_extract(content, '$.kind') = 'conversation_cancelled'",
      )
      .get()?.n,
  ).toBe(1);
  const sentToModel = JSON.stringify(f.script.calls[0]?.messages);
  expect(sentToModel).toContain('Show my free time');
  expect(sentToModel).not.toContain('Old pending question');
  expect(sentToModel).not.toContain('Old pending request');
  expect(await runWithChatId(USER, () => f.storage.get(`@gramio/scenes:${USER}`))).toBeFalsy();
  expect(
    f.db.db
      .query<{ action_name: string }, []>("SELECT action_name FROM user_action_log WHERE action_type = 'command'")
      .all()
      .some((row) => row.action_name.startsWith(prefix)),
  ).toBe(true);
});

test('plain Cancel replacement runs the new intent before one supplement and cannot resume the old workflow', async () => {
  const f = fixture();
  f.seedRule('synthetic.pending', 'Choose duration', [
    { call: 'ask_user', input: { question: 'Use 30 minutes?', options: ['Yes', 'No'] }, as: 'choice' },
    {
      call: 'manage_settings',
      input: { action: 'update', category: 'general', updates: { default_event_duration_minutes: 30 } },
    },
    { respond: 'Old workflow completed.' },
  ]);
  f.seedRule('synthetic.read', 'Read settings', [
    { call: 'manage_settings', input: { action: 'get', category: 'general' } },
    { respond: 'Current settings read.' },
  ]);
  await f.send('Choose duration');
  expect(f.db.workflowSessions.get(USER, USER)).not.toBeNull();
  expect(f.script.calls).toHaveLength(0);
  const run = spyOn(f.agent, 'run');
  cleanups.push(async () => {
    run.mockRestore();
  });
  const previousShown = f.shown.length;
  const raw = 'Забей\nДругая задача\nRead settings';
  await f.send(raw);
  expect(
    f.db.db
      .query<{ action_name: string; input_summary: string }, []>(
        "SELECT action_name, input_summary FROM user_action_log WHERE action_type = 'intent_match' ORDER BY id",
      )
      .all(),
  ).toEqual([
    { action_name: 'synthetic.pending', input_summary: 'Choose duration' },
    { action_name: 'synthetic.read', input_summary: 'Read settings' },
  ]);
  expect(f.shown.slice(previousShown)).toEqual(['Current settings read.', 'Fresh task answered.']);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[0]).toMatchObject({
    messageText: 'Read settings',
    supplementMode: true,
    supplementAutoResponse: 'Current settings read.',
  });
  expect(f.script.calls).toHaveLength(1);
  const sentToModel = JSON.stringify(f.script.calls[0]?.messages);
  expect(sentToModel).toContain('Read settings');
  expect(sentToModel).toContain('Current settings read.');
  expect(sentToModel).not.toContain('Choose duration');
  expect(sentToModel).not.toContain('Use 30 minutes?');
  expect(f.shown).not.toContain('Old workflow completed.');
  expect(f.db.workflowSessions.get(USER, USER)).toBeNull();
  expect(f.db.users.findByTelegramId(USER)?.default_event_duration_minutes).toBe(60);
  const observed = f.observations.at(-1);
  if (!observed || observed.rowId === undefined) throw new Error('Replacement turn was not reserved');
  expect(f.db.chatHistory.latestCancellation(USER)?.resumeRowId).toBe(observed.rowId);
});

test('an ordinary explicit group mention reaches the agent without a cancellation command', async () => {
  const f = fixture();
  const raw = '@CancelTestBot Hello';
  await f.send(raw, GROUP);
  expect(f.script.calls).toHaveLength(1);
  expect(f.shown.at(-1)).toBe('Fresh task answered.');
  expect(JSON.stringify(f.script.calls[0]?.messages)).toContain(raw);
  expect(f.db.chatHistory.latestCancellation(USER, GROUP)).toBeNull();
  expect(f.db.chatHistory.latestCancellation(USER)).toBeNull();
});

test('group replacement keeps the raw mention offsets and cancels only its own chat', async () => {
  const f = fixture();
  f.history.logUserMessage(USER, 'Private history stays private');
  f.history.logUserMessage(USER, 'Old group request', GROUP);
  const raw = '/cancel\n@CancelTestBot Show my free time';
  await f.send(raw, GROUP);
  expect(f.script.calls).toHaveLength(1);
  expect(f.shown.at(-1)).toBe('Fresh task answered.');
  const resumeRowId = f.db.chatHistory.latestCancellation(USER, GROUP)?.resumeRowId;
  if (resumeRowId === undefined || resumeRowId === null) throw new Error('Group replacement row was not retained');
  expect(f.observations.at(-1)).toEqual({
    raw,
    contextText: raw,
    rowId: resumeRowId,
    reservedChat: GROUP,
  });
  expect(f.db.chatHistory.latestCancellation(USER)).toBeNull();
  const sentToModel = JSON.stringify(f.script.calls[0]?.messages);
  expect(sentToModel).toContain('@CancelTestBot Show my free time');
  expect(sentToModel).not.toContain('Old group request');
  expect(sentToModel).not.toContain('Private history stays private');
});

test('a slash Cancel-shaped credential stays redacted and never reaches replacement routing', async () => {
  const f = fixture();
  await runWithChatId(USER, () =>
    f.storage.set(`@gramio/scenes:${USER}`, {
      name: CONNECT_TELEGRAM_SCENE,
      stepId: 3,
      state: {},
    }),
  );
  const raw = '/cancel\nSYNTHETIC_PRIVATE_PASSWORD';
  await f.send(raw);
  expect(f.script.calls).toHaveLength(0);
  expect(f.db.chatHistory.latestCancellation(USER)).toBeNull();
  const rows = f.db.db.query<{ content: string }, []>('SELECT content FROM chat_history').all();
  expect(rows.some((row) => row.content === CONNECT_WIZARD_REDACTION)).toBe(true);
  expect(JSON.stringify(rows)).not.toContain('SYNTHETIC_PRIVATE_PASSWORD');
  expect(
    f.db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM user_action_log WHERE action_type = 'command'").get()
      ?.n,
  ).toBe(0);
  expect(f.shown.join('\n')).not.toContain('SYNTHETIC_PRIVATE_PASSWORD');
});
