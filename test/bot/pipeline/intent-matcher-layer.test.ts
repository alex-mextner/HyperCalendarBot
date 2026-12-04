import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import { createIntentMatcherLayer } from '../../../src/bot/pipeline/intent-matcher-layer.ts';
import type { WorkflowSession, WorkflowSessionStore } from '../../../src/bot/pipeline/types.ts';
import type { BotCommandContext } from '../../../src/bot/types.ts';
import { t } from '../../../src/config/constants.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import type { Intent, User } from '../../../src/database/types.ts';
import { handleGetFreeSlots } from '../../../src/services/ai/tool-handlers/slots.ts';
import type { ToolResult } from '../../../src/services/ai/types.ts';
import type { ToolAnswer } from '../../../src/services/intent/answer-renderers.ts';
import { IntentExecutor } from '../../../src/services/intent/intent-executor.ts';
import type { Workflow } from '../../../src/services/intent/workflow-schema.ts';
import {
  createEventToolFixture,
  type EventToolFixture,
  USER_ID,
} from '../../services/ai/tool-handlers/events-fixtures.ts';

const TTL_MS = 5 * 60 * 1000;

// In-memory WorkflowSessionStore for tests. Also exposes has() for assertions.
function makeWorkflowStore(): WorkflowSessionStore & { has(chatId: number, userId: number): boolean } {
  const m = new Map<string, WorkflowSession>();
  const k = (c: number, u: number) => `${c}:${u}`;
  return {
    get(chatId, userId) {
      const s = m.get(k(chatId, userId));
      if (!s || Date.now() - s.createdAt >= TTL_MS) {
        m.delete(k(chatId, userId));
        return null;
      }
      return s;
    },
    set(chatId, userId, s) {
      m.set(k(chatId, userId), s);
    },
    delete(chatId, userId) {
      m.delete(k(chatId, userId));
    },
    deleteByUser(userId) {
      for (const key of [...m.keys()]) {
        if (key.endsWith(`:${userId}`)) m.delete(key);
      }
    },
    has(chatId, userId) {
      return m.has(k(chatId, userId));
    },
  };
}

/** Executor result shape returned by IntentExecutor.run() */
interface ExecutorResult {
  success: boolean;
  response?: string;
  answer?: ToolAnswer;
  completeResponse?: boolean;
  mutationEvidence?: 'none' | 'applied' | 'unknown';
  errorCode?: string;
  suspended?: boolean;
  suspendedAt?: number;
  stepResults?: { [key: string]: unknown };
  mentionedEventId?: number;
}

/** Match result shape from IntentMatcher.match() */
interface MatchResult {
  intentId: number;
  captures: { [key: string]: string };
}

/**
 * Mock interfaces matching what createIntentMatcherLayer uses from its dependencies.
 * IntentMatcher, IntentRepository, IntentExecutor are classes with private members,
 * so structural mocks need a boundary assertion.
 */
interface MockMatcher {
  match: ReturnType<typeof mock<(text: string) => MatchResult | null>>;
  load: ReturnType<typeof mock<(intents: Intent[]) => void>>;
}

interface MockIntentRepo {
  getById: ReturnType<typeof mock<(id: number) => Partial<Intent> | null>>;
  currentRuleFingerprint: ReturnType<typeof mock<(id: number) => string | null>>;
  runnableFingerprint: ReturnType<typeof mock<(row: Partial<Intent>) => string | null>>;
}

/** Identity every mocked rule reports; sessions carry it as if stored by a first pass. */
const RULE = 'rule-fingerprint';

interface MockExecutor {
  run: ReturnType<typeof mock<(...args: unknown[]) => Promise<ExecutorResult>>>;
}

function makeUser(overrides: Partial<User> = {}): Partial<User> {
  return { telegram_id: 1, timezone: 'UTC', language: 'ru', ...overrides };
}

// chatId defaults to telegram_id — mirrors the layer's fallback for private chats.
// BotCommandContext extends MessageContext (many methods); the layer only uses dbUser, chatId, send.
function makeCtx(user = makeUser()): BotCommandContext {
  return {
    dbUser: user as User,
    chatId: user.telegram_id,
    send: mock(() => Promise.resolve()),
  } as unknown as BotCommandContext;
}

function makeMatcher(match: MatchResult | null = null): MockMatcher {
  return { match: mock(() => match), load: mock(() => {}) };
}

function makeIntentRepo(intent: Partial<Intent> | null = null, fingerprint: string | null = RULE): MockIntentRepo {
  return {
    getById: mock(() => intent),
    currentRuleFingerprint: mock(() => fingerprint),
    runnableFingerprint: mock(() => fingerprint),
  };
}

function makeExecutor(result: ExecutorResult = { success: true, response: 'done' }): MockExecutor {
  return { run: mock(() => Promise.resolve(result)) };
}

function makeToolExecutor() {
  return mock((_name: string, _input: unknown): ToolResult => ({ success: true, output: 'ok' }));
}

/** Single boundary cast for createIntentMatcherLayer arguments.
 *  IntentMatcher, IntentRepository, IntentExecutor all have private fields,
 *  so structural mocks need `as unknown as` at this one place. */
function callLayer(
  matcher: MockMatcher,
  repo: MockIntentRepo,
  executor: MockExecutor,
  toolExecutor: ReturnType<typeof makeToolExecutor>,
  sessions: ReturnType<typeof makeWorkflowStore>,
  notifyAdmin?: (text: string) => Promise<void>,
) {
  return createIntentMatcherLayer(
    matcher as unknown as Parameters<typeof createIntentMatcherLayer>[0],
    repo as unknown as Parameters<typeof createIntentMatcherLayer>[1],
    executor as unknown as Parameters<typeof createIntentMatcherLayer>[2],
    toolExecutor,
    sessions,
    notifyAdmin,
  );
}

describe('createIntentMatcherLayer', () => {
  let workflowSessions: ReturnType<typeof makeWorkflowStore>;

  beforeEach(() => {
    workflowSessions = makeWorkflowStore();
  });

  test('returns handled:false when matcher finds no match', async () => {
    const layer = callLayer(makeMatcher(null), makeIntentRepo(), makeExecutor(), makeToolExecutor(), workflowSessions);

    const result = await layer(makeCtx(), 'hello');
    expect(result.handled).toBe(false);
  });

  test('returns handled:true when intent matches and executor returns response', async () => {
    const match = { intentId: 1, captures: {} };
    const intent: Partial<Intent> = {
      id: 1,
      workflow: JSON.stringify({ tools: [{ name: 'get_events', input: {} }], format: 'text' }),
      format: 'text',
    };
    const ctx = makeCtx();

    const layer = callLayer(
      makeMatcher(match),
      makeIntentRepo(intent),
      makeExecutor({ success: true, response: 'Events found' }),
      makeToolExecutor(),
      workflowSessions,
    );

    const result = await layer(ctx, 'покажи события');
    expect(result.handled).toBe(true);
    expect(ctx.send).toHaveBeenCalledWith('Events found');
  });

  test('returns handled:false when intent not found in repo', async () => {
    const match = { intentId: 99, captures: {} };

    const layer = callLayer(
      makeMatcher(match),
      makeIntentRepo(null),
      makeExecutor(),
      makeToolExecutor(),
      workflowSessions,
    );

    const result = await layer(makeCtx(), 'query');
    expect(result.handled).toBe(false);
  });

  test('handles workflow suspension: stores session and returns handled:true', async () => {
    const userId = 42;
    const match = { intentId: 5, captures: { $1: 'tomorrow' } };
    const intent: Partial<Intent> = {
      id: 5,
      workflow: JSON.stringify({ steps: [{ call: 'ask_user' }] }),
      format: 'text',
    };
    const executor = makeExecutor({ success: false, suspended: true, suspendedAt: 0, stepResults: {} });
    const ctx = makeCtx(makeUser({ telegram_id: userId }));

    const layer = callLayer(makeMatcher(match), makeIntentRepo(intent), executor, makeToolExecutor(), workflowSessions);

    const result = await layer(ctx, 'create event tomorrow');
    expect(result.handled).toBe(true);
    expect(workflowSessions.has(userId, userId)).toBe(true);
    const session = workflowSessions.get(userId, userId)!;
    expect(session.intentId).toBe(5);
    expect(session.captures).toEqual({ $1: 'tomorrow' });
  });

  test('resumes workflow session when active session exists', async () => {
    const userId = 7;
    const workflow = { steps: [{ call: 'ask_user', as: 'answer' }] };
    const executor = makeExecutor({ success: true, response: 'Created!' });
    const ctx = makeCtx(makeUser({ telegram_id: userId }));

    // Seed an active session
    workflowSessions.set(userId, userId, {
      intentId: 3,
      ruleFingerprint: RULE,
      stepIndex: 0,
      stepResults: {},
      workflow,
      captures: {},
      createdAt: Date.now(),
    });

    const stored = makeIntentRepo({ id: 3, format: 'text' });
    const layer = callLayer(makeMatcher(null), stored, executor, makeToolExecutor(), workflowSessions);

    const result = await layer(ctx, 'yes');
    expect(result.handled).toBe(true);
    expect(ctx.send).toHaveBeenCalledWith('Created!');
    // Session must be deleted after use
    expect(workflowSessions.has(userId, userId)).toBe(false);
  });

  test('a session whose rule identity no longer matches is dropped without running', async () => {
    const userId = 8;
    const executor = makeExecutor({ success: true, response: 'Created!' });
    const ctx = makeCtx(makeUser({ telegram_id: userId }));
    workflowSessions.set(userId, userId, {
      intentId: 3,
      ruleFingerprint: 'identity-before-the-change',
      stepIndex: 0,
      stepResults: {},
      workflow: { steps: [{ call: 'ask_user', as: 'answer' }] },
      captures: {},
      createdAt: Date.now(),
    });
    const layer = callLayer(makeMatcher(null), makeIntentRepo(null), executor, makeToolExecutor(), workflowSessions);

    expect(await layer(ctx, 'yes')).toEqual({ handled: true });
    expect(executor.run).not.toHaveBeenCalled();
    expect(ctx.send).toHaveBeenCalledWith(t('ru').intentWorkflow.failedUnchanged);
    expect(workflowSessions.has(userId, userId)).toBe(false);
  });

  test('an undelivered prompt of a changed rule is refused, not delivered again', async () => {
    const userId = 9;
    const ctx = makeCtx(makeUser({ telegram_id: userId }));
    workflowSessions.set(userId, userId, {
      intentId: 3,
      ruleFingerprint: 'identity-before-the-change',
      stepIndex: 1,
      stepResults: {},
      workflow: { version: 2, steps: [{ call: 'ask_user', input: { question: 'Apply?' }, as: 'confirm' }] },
      captures: {},
      createdAt: Date.now(),
      pendingPrompt: { text: 'Apply?', delivered: false },
    });
    const layer = callLayer(
      makeMatcher(null),
      makeIntentRepo(null),
      makeExecutor(),
      makeToolExecutor(),
      workflowSessions,
    );

    await layer(ctx, 'anything');
    expect(ctx.send).toHaveBeenCalledTimes(1);
    expect(ctx.send).toHaveBeenCalledWith(t('ru').intentWorkflow.failedUnchanged);
    expect(workflowSessions.has(userId, userId)).toBe(false);
  });

  test('a matched rule that is no longer runnable is not executed', async () => {
    const intent: Partial<Intent> = { id: 4, workflow: JSON.stringify({ steps: [] }), format: 'text' };
    const executor = makeExecutor();
    const layer = callLayer(
      makeMatcher({ intentId: 4, captures: {} }),
      makeIntentRepo(intent, null),
      executor,
      makeToolExecutor(),
      workflowSessions,
    );

    expect(await layer(makeCtx(), 'query')).toEqual({ handled: false });
    expect(executor.run).not.toHaveBeenCalled();
  });

  test('renders the structured events when a resumed workflow ends in get_events', async () => {
    setSystemTime(new Date('2026-06-01T08:00:00Z'));
    const userId = 71;
    const workflow = { steps: [{ call: 'ask_user', as: 'answer' }, { call: 'get_events' }] };
    const executor = makeExecutor({
      success: true,
      response: 'id: 239, title: Английский, start: 2026-06-01T10:30:00.000Z, created_by: @someone',
      answer: {
        tool: 'get_events',
        input: {},
        output: 'id: 239, title: Английский, start: 2026-06-01T10:30:00.000Z, created_by: @someone',
        data: [{ id: 239, title: 'Английский', date: '2026-06-01', time: '12:30', all_day: false }],
      },
    });
    const ctx = makeCtx(makeUser({ telegram_id: userId }));

    workflowSessions.set(userId, userId, {
      intentId: 3,
      ruleFingerprint: RULE,
      stepIndex: 0,
      stepResults: {},
      workflow,
      captures: {},
      createdAt: Date.now(),
    });

    const layer = callLayer(
      makeMatcher(null),
      makeIntentRepo({ id: 3, workflow: JSON.stringify(workflow), format: 'text', canonical_name: 'x' }),
      executor,
      makeToolExecutor(),
      workflowSessions,
    );
    await layer(ctx, 'да');
    setSystemTime();

    expect(ctx.send).toHaveBeenCalledWith('Сегодня, пн 1 июня:\n12:30  Английский');
  });

  test('ignores expired workflow session and falls through to matcher', async () => {
    const userId = 8;
    const matcher = makeMatcher(null);
    const ctx = makeCtx(makeUser({ telegram_id: userId }));

    // Seed an expired session (>5 min old)
    workflowSessions.set(userId, userId, {
      intentId: 1,
      ruleFingerprint: RULE,
      stepIndex: 0,
      stepResults: {},
      workflow: { steps: [] },
      captures: {},
      createdAt: Date.now() - 6 * 60 * 1000, // 6 minutes ago
    });

    const layer = callLayer(matcher, makeIntentRepo(null), makeExecutor(), makeToolExecutor(), workflowSessions);

    const result = await layer(ctx, 'too late');
    expect(result.handled).toBe(false);
    // Session should be removed even though expired
    expect(workflowSessions.has(userId, userId)).toBe(false);
    // Matcher is called (no session short-circuit)
    expect(matcher.match).toHaveBeenCalled();
  });

  test('returns handled:false and calls notifyAdmin when executor fails', async () => {
    const match = { intentId: 3, captures: {} };
    const intent: Partial<Intent> = {
      id: 3,
      canonical_name: 'invite_user',
      workflow: JSON.stringify({ tools: [{ name: 'find_user', input: {} }] }),
      format: 'text',
    };
    const notifyAdmin = mock((_text: string) => Promise.resolve());

    const layer = callLayer(
      makeMatcher(match),
      makeIntentRepo(intent),
      makeExecutor({ success: false, response: 'tool error: user not found' }),
      makeToolExecutor(),
      workflowSessions,
      notifyAdmin,
    );

    const result = await layer(makeCtx(), 'invite @bob');
    expect(result.handled).toBe(false);
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    const msg = notifyAdmin.mock.calls[0]![0];
    expect(msg).toContain('invite_user');
    expect(msg).toContain('id=3');
    expect(msg).toContain('tool error: user not found');
  });

  test('does not send response when executor returns no response', async () => {
    const match = { intentId: 2, captures: {} };
    const intent: Partial<Intent> = {
      id: 2,
      workflow: JSON.stringify({ tools: [{ name: 'noop', input: {} }] }),
      format: 'text',
    };
    const ctx = makeCtx();

    const layer = callLayer(
      makeMatcher(match),
      makeIntentRepo(intent),
      makeExecutor({ success: true }),
      makeToolExecutor(),
      workflowSessions,
    );

    const result = await layer(ctx, 'noop');
    expect(result.handled).toBe(true);
    expect(ctx.send).not.toHaveBeenCalled();
  });

  test('sends ask_user question to user when workflow suspends', async () => {
    const userId = 13;
    const match = { intentId: 5, captures: {} };
    const intent: Partial<Intent> = {
      id: 5,
      workflow: JSON.stringify({ steps: [{ call: 'ask_user', input: { question: 'Date or time?' }, as: 'ans' }] }),
      format: 'text',
    };
    const executor = makeExecutor({
      success: false,
      suspended: true,
      suspendedAt: 0,
      stepResults: {},
      response: 'Date or time?',
    });
    const ctx = makeCtx(makeUser({ telegram_id: userId }));

    const layer = callLayer(makeMatcher(match), makeIntentRepo(intent), executor, makeToolExecutor(), workflowSessions);

    const result = await layer(ctx, 'create event');
    expect(result.handled).toBe(true);
    expect(ctx.send).toHaveBeenCalledWith('Date or time?');
    expect(workflowSessions.has(userId, userId)).toBe(true);
  });

  test('trims whitespace when resuming workflow', async () => {
    const userId = 15;
    const workflow: Workflow = {
      steps: [
        { call: 'ask_user', input: { question: 'дата или время?' }, as: 'choice' },
        { when: 'choice == "время"', call: 'create_event', input: { title: 'Встреча' } },
      ],
    };
    const executor = makeExecutor({ success: true, response: 'created' });
    const ctx = makeCtx(makeUser({ telegram_id: userId }));

    workflowSessions.set(userId, userId, {
      intentId: 7,
      ruleFingerprint: RULE,
      stepIndex: 0,
      stepResults: {},
      workflow,
      captures: {},
      createdAt: Date.now(),
    });

    const stored = makeIntentRepo({ id: 7, format: 'text' });
    const layer = callLayer(makeMatcher(null), stored, executor, makeToolExecutor(), workflowSessions);

    await layer(ctx, '  Время  ');

    const runCallArgs = executor.run.mock.calls[0]!;
    const resumeState = runCallArgs[4] as { userAnswer: string };
    expect(resumeState.userAnswer).toBe('Время');
  });

  test('does not send message when ask_user has no question text', async () => {
    const userId = 14;
    const match = { intentId: 6, captures: {} };
    const intent: Partial<Intent> = {
      id: 6,
      workflow: JSON.stringify({ steps: [{ call: 'ask_user', as: 'ans' }] }),
      format: 'text',
    };
    const executor = makeExecutor({ success: false, suspended: true, suspendedAt: 0, stepResults: {} });
    const ctx = makeCtx(makeUser({ telegram_id: userId }));

    const layer = callLayer(makeMatcher(match), makeIntentRepo(intent), executor, makeToolExecutor(), workflowSessions);

    await layer(ctx, 'create event');
    expect(ctx.send).not.toHaveBeenCalled();
  });

  test('passes groupContext to executor as groupIsGroup and groupChatId', async () => {
    const match = { intentId: 10, captures: {} };
    const intent: Partial<Intent> = {
      id: 10,
      workflow: JSON.stringify({ tools: [{ name: 'create_event', input: { scope: 'group' } }] }),
      format: 'text',
    };
    const executor = makeExecutor({ success: true, response: 'event created' });

    const layer = callLayer(makeMatcher(match), makeIntentRepo(intent), executor, makeToolExecutor(), workflowSessions);

    await layer(makeCtx(), 'сделай пьянку сегодня на 23', {
      groupContext: { isGroup: true, groupChatId: -100555, groupTitle: 'Test group' },
    });

    const runCallArgs = executor.run.mock.calls[0]!;
    const userCtx = runCallArgs[2] as { groupIsGroup: boolean; groupChatId: number };
    expect(userCtx.groupIsGroup).toBe(true);
    expect(userCtx.groupChatId).toBe(-100555);
  });
});

describe('needsSupplement', () => {
  test('successful completed intent returns needsSupplement:true', async () => {
    const matcher = makeMatcher({ intentId: 1, captures: {} });
    const repo = makeIntentRepo({ id: 1, workflow: '{"steps":[]}', format: 'text', canonical_name: 'test' });
    const executor = makeExecutor({ success: true, response: 'done' });

    const layer = callLayer(matcher, repo, executor, makeToolExecutor(), makeWorkflowStore());
    const result = await layer(makeCtx(), 'покажи события');

    expect(result.handled).toBe(true);
    expect('needsSupplement' in result).toBe(true);
  });

  test('hands the sent text to the supplement run', async () => {
    const matcher = makeMatcher({ intentId: 1, captures: {} });
    const repo = makeIntentRepo({ id: 1, workflow: '{"steps":[]}', format: 'text', canonical_name: 'test' });
    const executor = makeExecutor({ success: true, response: 'Готово!' });

    const layer = callLayer(matcher, repo, executor, makeToolExecutor(), makeWorkflowStore());
    const ctx = makeCtx();
    const result = await layer(ctx, 'покажи события');

    // The supplement agent reads the auto-response from here, not from chat history.
    expect(result).toMatchObject({ needsSupplement: true, supplementAutoResponse: 'Готово!' });
    expect(ctx.send).toHaveBeenCalledWith('Готово!');
  });

  describe('a rule answer is rendered for the person and keeps the AI turn', () => {
    // Wednesday 2026-06-03, 10:00 in Belgrade.
    const NOW = new Date('2026-06-03T08:00:00Z');
    const user = makeUser({ timezone: 'Europe/Belgrade', language: 'ru' });
    const agenda = {
      tool: 'get_events',
      input: {},
      output: 'id: 239, title: Английский, start_utc: 2026-06-03T10:30:00.000Z',
      data: [{ id: 239, title: 'Английский', date: '2026-06-04', time: '12:30', all_day: false }],
    };

    beforeEach(() => setSystemTime(NOW));
    afterEach(() => setSystemTime());

    const run = async (result: ExecutorResult) => {
      const ctx = makeCtx(user);
      const layer = callLayer(
        makeMatcher({ intentId: 1, captures: {} }),
        makeIntentRepo({ id: 1, workflow: '{"steps":[]}', format: 'text', canonical_name: 'test' }),
        makeExecutor(result),
        makeToolExecutor(),
        makeWorkflowStore(),
      );
      return { reply: await layer(ctx, 'что завтра'), ctx };
    };

    test('a read is rendered as a headed agenda and the AI turn still follows', async () => {
      const { reply, ctx } = await run({
        success: true,
        response: agenda.output,
        answer: agenda,
        mutationEvidence: 'none',
      });
      expect(ctx.send).toHaveBeenCalledWith('Завтра, чт 4 июня:\n12:30  Английский');
      expect(reply).toEqual({
        handled: true,
        needsSupplement: true,
        supplementAutoResponse: 'Завтра, чт 4 июня:\n12:30  Английский',
      });
    });

    test('a tool-declared complete read ends the exchange', async () => {
      const { reply } = await run({
        success: true,
        response: 'Отменено.',
        completeResponse: true,
        mutationEvidence: 'none',
      });
      expect(reply).toEqual({ handled: true });
    });

    test('a failed read is never answered, let alone as an empty calendar', async () => {
      const { reply, ctx } = await run({ success: false, response: 'Read unavailable', mutationEvidence: 'none' });
      expect(reply).toEqual({ handled: false });
      expect(ctx.send).not.toHaveBeenCalled();
    });

    test('a delete is confirmed with its exact target, not listed as an event row', async () => {
      const deleted = {
        tool: 'delete_event',
        input: {},
        output: 'Событие «Английский» (id: 239) удалено.',
        data: agenda.data[0],
        effect: { kind: 'event_deleted' as const },
      };
      const { ctx } = await run({
        success: true,
        response: deleted.output,
        answer: deleted,
        mutationEvidence: 'applied',
      });
      expect(ctx.send).toHaveBeenCalledWith('Событие удалено: «Английский» — завтра, чт 4 июня, 12:30.');
    });
  });

  test('suspended intent (ask_user) does NOT return needsSupplement', async () => {
    const matcher = makeMatcher({ intentId: 1, captures: {} });
    const repo = makeIntentRepo({ id: 1, workflow: '{"steps":[]}', format: 'text', canonical_name: 'test' });
    const executor = makeExecutor({ success: false, suspended: true, suspendedAt: 0, response: 'Утро или вечер?' });

    const workflowStore = makeWorkflowStore();
    const layer = callLayer(matcher, repo, executor, makeToolExecutor(), workflowStore);
    const result = await layer(makeCtx(), 'добавь встречу в 8');

    expect(result.handled).toBe(true);
    expect('needsSupplement' in result).toBe(false);
  });

  test('session resume does NOT return needsSupplement', async () => {
    const sessionStore = makeWorkflowStore();
    sessionStore.set(1, 1, {
      intentId: 1,
      ruleFingerprint: RULE,
      stepIndex: 1,
      stepResults: {},
      workflow: { steps: [] },
      captures: {},
      createdAt: Date.now(),
    });
    const repo = makeIntentRepo({ id: 1, workflow: '{"steps":[]}', format: 'text', canonical_name: 'test' });
    const executor = makeExecutor({ success: true, response: 'done' });

    const layer = callLayer(makeMatcher(), repo, executor, makeToolExecutor(), sessionStore);
    const result = await layer(makeCtx(), 'утро');

    expect(result.handled).toBe(true);
    expect('needsSupplement' in result).toBe(false);
  });

  describe('unavailable availability remains a private expected outcome', () => {
    const GROUP = -100999;
    const MESSAGE = 'PRIVATE_PIPELINE_MESSAGE dentist tomorrow at 3pm';
    let fixture: EventToolFixture;
    let workflowSessions: ReturnType<typeof makeWorkflowStore>;

    beforeEach(() => {
      workflowSessions = makeWorkflowStore();
      fixture = createEventToolFixture();
      fixture.ctx.user.language = 'en';
    });
    afterEach(() => fixture.db.close());

    function corruptCalendar(scope: 'personal' | 'group') {
      fixture.ctx.isGroup = scope === 'group';
      fixture.ctx.chatId = scope === 'group' ? GROUP : USER_ID;
      fixture.ctx.groupChatId = scope === 'group' ? GROUP : undefined;
      const template = fixture.ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Recurring fixture',
        start_at: '2019-12-02T09:00:00Z',
        timezone: 'UTC',
        recurrence_rule: 'FREQ=WEEKLY;COUNT=1',
        ...(scope === 'group' ? { owner_type: 'group' as const, group_id: GROUP } : {}),
      });
      new EventRepository(fixture.db).createException(template.id, {
        user_id: USER_ID,
        title: 'PRIVATE_ROW_TITLE',
        description: 'PRIVATE_ROW_DESCRIPTION',
        start_at: 'not-a-date',
        original_start_at: 'not-a-date',
        timezone: 'UTC',
      });
      return fixture.ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Write canary',
        start_at: '2020-06-01T15:00:00Z',
        timezone: 'UTC',
      }).id;
    }

    function availabilityWorkflow(
      level: 'L1' | 'L2',
      scope: 'personal' | 'group',
      eventId: number,
      priorWrite = false,
    ): Workflow {
      const read = { name: 'get_free_slots', input: { date: '2020-06-01', scope } };
      const write = { name: 'delete_event', input: { event_id: eventId } };
      const calls = priorWrite ? [write, read, write] : [read, write];
      return level === 'L1'
        ? { version: 2, tools: calls }
        : { version: 2, steps: calls.map(({ name, input }) => ({ call: name, input })) };
    }

    // One boundary between executor input and the concrete handler exercised by this fixture.
    function readAvailability(input: unknown): ToolResult {
      return handleGetFreeSlots(fixture.ctx, input as Parameters<typeof handleGetFreeSlots>[1]);
    }

    function realLayer(workflow: Workflow, executeTool: (name: string, input: unknown) => ToolResult) {
      const notifyAdmin = mock((_text: string) => Promise.resolve());
      const botCtx = makeCtx(fixture.ctx.user);
      Object.assign(botCtx, { chatId: fixture.ctx.chatId });
      const layer = createIntentMatcherLayer(
        makeMatcher({ intentId: 71, captures: {} }) as unknown as Parameters<typeof createIntentMatcherLayer>[0],
        makeIntentRepo({
          id: 71,
          canonical_name: 'fixture.availability',
          workflow: JSON.stringify(workflow),
          format: 'text',
        }) as unknown as Parameters<typeof createIntentMatcherLayer>[1],
        new IntentExecutor(),
        executeTool,
        workflowSessions,
        notifyAdmin,
      );
      return { layer, botCtx, notifyAdmin };
    }

    test.each([
      ['L1', 'personal'],
      ['L1', 'group'],
      ['L2', 'personal'],
      ['L2', 'group'],
    ] as const)('%s %s read falls through without an admin alert or a write', async (level, scope) => {
      const canaryId = corruptCalendar(scope);
      const calls: string[] = [];
      const reads: ToolResult[] = [];
      const executeTool = (name: string, input: unknown): ToolResult => {
        calls.push(name);
        if (name === 'get_free_slots') {
          const result = readAvailability(input);
          reads.push(result);
          return result;
        }
        fixture.ctx.eventService.deleteEvent(canaryId, USER_ID);
        return { success: true, output: 'Deleted canary', mutationState: 'confirmed' };
      };
      const before = fixture.db.prepare('SELECT total_changes() AS changes').get();
      const { layer, botCtx, notifyAdmin } = realLayer(availabilityWorkflow(level, scope, canaryId), executeTool);

      const result = await layer(botCtx, MESSAGE);

      expect(calls).toEqual(['get_free_slots']);
      expect(result).toEqual({ handled: false });
      expect(notifyAdmin).not.toHaveBeenCalled();
      expect(botCtx.send).not.toHaveBeenCalled();
      expect(workflowSessions.has(fixture.ctx.chatId, USER_ID)).toBe(false);
      expect(fixture.db.prepare('SELECT total_changes() AS changes').get()).toEqual(before);
      expect(fixture.ctx.eventService.getEvent(canaryId, USER_ID)).not.toBeNull();
      expect(reads[0]?.errorCode).toBe('AVAILABILITY_UNAVAILABLE');
      expect(reads[0]?.data).toBeUndefined();
      expect(reads[0]?.output).toBeUndefined();
    });

    test.each([
      'applied',
      'unknown',
    ] as const)('a prior %s write stops safely without an admin alert or replay', async (evidence) => {
      const canaryId = corruptCalendar('personal');
      const calls: string[] = [];
      let writes = 0;
      const executeTool = (name: string, input: unknown): ToolResult => {
        calls.push(name);
        if (name === 'get_free_slots') {
          return readAvailability(input);
        }
        writes++;
        fixture.ctx.eventService.deleteEvent(canaryId, USER_ID);
        return {
          success: true,
          output: 'Delete attempted',
          mutationState: evidence === 'applied' ? 'confirmed' : 'uncertain',
        };
      };
      const { layer, botCtx, notifyAdmin } = realLayer(
        availabilityWorkflow('L2', 'personal', canaryId, true),
        executeTool,
      );

      const result = await layer(botCtx, MESSAGE);

      expect(calls).toEqual(['delete_event', 'get_free_slots']);
      expect(writes).toBe(1);
      expect(fixture.ctx.eventService.getEvent(canaryId, USER_ID)).toBeNull();
      expect(result).toEqual({ handled: true });
      expect(notifyAdmin).not.toHaveBeenCalled();
      expect(botCtx.send).toHaveBeenCalledTimes(1);
      expect(botCtx.send).toHaveBeenCalledWith(
        evidence === 'applied' ? t('en').intentWorkflow.appliedIncomplete : t('en').intentWorkflow.outcomeUnknown,
      );
      expect(workflowSessions.has(USER_ID, USER_ID)).toBe(false);
    });

    test.each([
      ['personal', 'en', 'Nothing was changed.'],
      ['group', 'en', 'Nothing was changed.'],
      ['personal', 'ru', 'Ничего не изменилось.'],
      ['group', 'ru', 'Ничего не изменилось.'],
    ] as const)('a resumed %s read preserves its %s explanation without replaying', async (scope, language, nothingChanged) => {
      const canaryId = corruptCalendar(scope);
      fixture.ctx.user.language = language;
      const calls: string[] = [];
      const reads: ToolResult[] = [];
      const executeTool = (name: string, input: unknown): ToolResult => {
        calls.push(name);
        if (name === 'get_free_slots') {
          const result = readAvailability(input);
          reads.push(result);
          return result;
        }
        fixture.ctx.eventService.deleteEvent(canaryId, USER_ID);
        return { success: true, output: 'Deleted canary', mutationState: 'confirmed' };
      };
      const workflow: Workflow = {
        version: 2,
        steps: [
          { call: 'ask_user', input: { question: 'Check this calendar?', options: ['Yes', 'No'] }, as: 'answer' },
          { call: 'get_free_slots', input: { date: '2020-06-01', scope } },
          { call: 'delete_event', input: { event_id: canaryId } },
        ],
      };
      const before = fixture.db.prepare('SELECT total_changes() AS changes').get();
      const { layer, botCtx, notifyAdmin } = realLayer(workflow, executeTool);

      expect(await layer(botCtx, MESSAGE)).toEqual({ handled: true });
      expect(calls).toEqual([]);
      expect(workflowSessions.has(fixture.ctx.chatId, USER_ID)).toBe(true);

      expect(await layer(botCtx, 'Yes')).toEqual({ handled: true });
      expect(calls).toEqual(['get_free_slots']);
      expect(reads[0]?.errorCode).toBe('AVAILABILITY_UNAVAILABLE');
      expect(reads[0]?.error).toBeDefined();
      expect(botCtx.send).toHaveBeenCalledTimes(2);
      expect(botCtx.send).toHaveBeenLastCalledWith(`${reads[0]?.error}\n\n${nothingChanged}`, {
        parse_mode: 'HTML',
        reply_markup: { remove_keyboard: true, selective: true },
      });
      expect(notifyAdmin).not.toHaveBeenCalled();
      expect(workflowSessions.has(fixture.ctx.chatId, USER_ID)).toBe(false);
      expect(fixture.db.prepare('SELECT total_changes() AS changes').get()).toEqual(before);
      expect(fixture.ctx.eventService.getEvent(canaryId, USER_ID)).not.toBeNull();
    });

    test.each([
      'applied',
      'unknown',
      undefined,
    ] as const)('a resumed unavailable read with %s evidence keeps the mutation guard', async (evidence) => {
      const botCtx = makeCtx(makeUser({ language: 'en' }));
      const notifyAdmin = mock((_text: string) => Promise.resolve());
      const executeTool = makeToolExecutor();
      const executor = makeExecutor({
        success: false,
        response: 'SAFE_CONTEXT_MESSAGE',
        errorCode: 'AVAILABILITY_UNAVAILABLE',
        ...(evidence !== undefined ? { mutationEvidence: evidence } : {}),
      });
      workflowSessions.set(1, 1, {
        intentId: 71,
        ruleFingerprint: RULE,
        stepIndex: 0,
        stepResults: {},
        workflow: { version: 2, steps: [{ call: 'ask_user', as: 'answer' }] },
        captures: {},
        pendingPrompt: { text: 'Check this calendar?', options: ['Yes', 'No'], delivered: true },
        createdAt: Date.now(),
      });
      const layer = callLayer(
        makeMatcher(null),
        makeIntentRepo({ id: 71, format: 'text' }),
        executor,
        executeTool,
        workflowSessions,
        notifyAdmin,
      );

      expect(await layer(botCtx, 'Yes')).toEqual({ handled: true });
      expect(executor.run).toHaveBeenCalledTimes(1);
      expect(executeTool).not.toHaveBeenCalled();
      expect(notifyAdmin).not.toHaveBeenCalled();
      expect(botCtx.send).toHaveBeenCalledTimes(1);
      expect(botCtx.send).toHaveBeenCalledWith(
        evidence === 'applied' ? t('en').intentWorkflow.appliedIncomplete : t('en').intentWorkflow.outcomeUnknown,
        { parse_mode: 'HTML', reply_markup: { remove_keyboard: true, selective: true } },
      );
      expect(workflowSessions.has(1, 1)).toBe(false);
    });

    test('missing mutation evidence is a safe stop, never an implicit abstention', async () => {
      const botCtx = makeCtx(makeUser({ language: 'en' }));
      const notifyAdmin = mock((_text: string) => Promise.resolve());
      const layer = callLayer(
        makeMatcher({ intentId: 71, captures: {} }),
        makeIntentRepo({ id: 71, canonical_name: 'fixture.availability', workflow: '{"steps":[]}', format: 'text' }),
        makeExecutor({ success: false, response: 'Availability unavailable', errorCode: 'AVAILABILITY_UNAVAILABLE' }),
        makeToolExecutor(),
        workflowSessions,
        notifyAdmin,
      );

      const result = await layer(botCtx, MESSAGE);

      expect(result).toEqual({ handled: true });
      expect(notifyAdmin).not.toHaveBeenCalled();
      expect(botCtx.send).toHaveBeenCalledWith(t('en').intentWorkflow.outcomeUnknown);
    });
  });
});
