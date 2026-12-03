import { t } from '../../config/constants.ts';
import type { ChatHistoryRepository } from '../../database/repositories/chat-history.repository.ts';
import type { ChatHistoryMessage } from '../../database/types.ts';
import { logger } from '../../utils/logger.ts';
import type { ImageDelivery } from '../image/image-delivery.ts';
import { reportIfDatabaseBusy } from '../incident/database-busy.ts';
import { reportTimeout } from '../incident/timeout-reporter.ts';
import { hasPersistablePayload, withoutSkippedToolCalls } from './agent/assistant-turn.ts';
import {
  buildHistoryMessages,
  relevantHistoryRows,
  withRetryQuestion,
  withSupplementTurn,
} from './agent/conversation.ts';
import { announceFailure } from './agent/failure-announcement.ts';
import { agentGiveUpMessage, aiFailureNotices } from './agent/failure-notices.ts';
import { AssistantMessageCodec, tagSender } from './agent/history-rows.ts';
import { createMeasuredStream, type StreamPurpose } from './agent/measured-stream.ts';
import {
  isToolMessage,
  type MessageParam,
  regroupToolCallBlocks,
  sanitizeMessages,
} from './agent/message-sanitizer.ts';
import { announceExpiredQueueLease, prepareQueuedTurn, showTypingWhileQueued, turnIds } from './agent/queued-turn.ts';
import { settleFinalResponse } from './agent/response-validation.ts';
import { type RetryOutcome, storeRetryAfterFailure } from './agent/retry-store.ts';
import { runRoundLoop } from './agent/round-loop.ts';
import { toolDefinitionsFor } from './agent/round-support.ts';
import type { RunIncidentReporter } from './agent/run-incident.ts';
import {
  AGENT_DRAIN_SETTLE_MS,
  CHAT_RUN_GRACE_MS,
  RETRY_STORE_TIMEOUT_MS,
  TIMEOUT_MS,
  VALIDATION_TIMEOUT_MS,
} from './agent/run-limits.ts';
import type { AgentRunResult, AgentToolCallRecord, AgentToolResultRecord } from './agent/run-types.ts';
import { toolCallKey, toolResultContent } from './agent/tool-call-key.ts';
import type { ToolRunLedger } from './agent/tool-round.ts';
import { finishTurn } from './agent/turn-finish.ts';
import { createTurnState, type RunFailure, type TurnEnv, type TurnState } from './agent/turn-state.ts';
import { createTurnWriter, senderForTurn } from './agent/turn-writer.ts';
import { ChatRunGate, type ChatRunSlot, type ChatTurnReservation } from './chat-run-gate.ts';
import { currentChatTurn } from './chat-turn-context.ts';
import { cacheableSystemMessage } from './claude-cache-prefix.ts';
import { resolveTurnDayReferences } from './day-reference-guard.ts';
import type { AiDebugLogger, AiDebugRunContext } from './debug-logger.ts';
import { cancelDeleteConfirmations } from './delete-confirmation.ts';
import { readDialogueControl } from './dialogue-control.ts';
import type { HistorySummarizer } from './history-summarizer.ts';
import { waitForAbort } from './provider-deadline.ts';
import { cancelRecipientApprovals } from './recipient-confirmation.ts';
import { AgentRequestMetrics } from './request-metrics.ts';
import { aiStreamRound } from './streaming.ts';
import { assembleSystemPrompt, buildSystemPromptParts, type SystemPromptParts } from './system-prompt.ts';
import { WRITE_TOOLS } from './tool-executor.ts';
import { createToolExposure } from './tool-exposure.ts';
import type { ToolSchemaMode } from './tool-schema-mode.ts';
import type { AgentConfig, AgentContext, TelegramSender } from './types.ts';
import { WriteOutcomes } from './write-outcomes.ts';

export type { FailureNotice, FailureNoticeKind, FailureNoticeOptions } from './agent/failure-notices.ts';
export {
  AGENT_DRAIN_SETTLE_MS,
  AssistantMessageCodec,
  agentGiveUpMessage,
  aiFailureNotices,
  tagSender,
  toolCallKey,
  toolResultContent,
};
export type { AgentRunResult, AgentToolCallRecord, AgentToolResultRecord };

const aiLogger = logger.child({ module: 'ai-agent' });

/** A continuation inherits the external operation's cancellation until its own run settles. */
function inheritCancellation(controller: AbortController, parent?: AbortSignal): () => void {
  const abort = () => controller.abort(parent?.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  return () => parent?.removeEventListener('abort', abort);
}

export class CalendarBotAgent {
  private toolSchemaMode: ToolSchemaMode;
  private sender: TelegramSender;
  private debugLogger?: AiDebugLogger;
  private streamImpl: typeof aiStreamRound;
  private summarizer?: HistorySummarizer;
  private requestTimeoutMs: number;
  private readonly retryStoreTimeoutMs: number;
  private readonly validationTimeoutMs: number;
  private readonly runIncidents?: RunIncidentReporter;
  /** Aborts every in-flight and later run once the process starts shutting down. */
  private readonly shutdown = new AbortController();
  /** Runs not yet settled, including their debug-log flush — what a shutdown drain waits for. */
  private readonly inFlight = new Set<Promise<AgentRunResult>>();
  /** One run at a time per chat; queued runs are in `inFlight` too, so a drain waits for them. */
  private readonly chatRuns: ChatRunGate;
  private readonly activeTurns = new Map<string, Set<AbortController>>();
  private readonly latestTurns = new Map<string, AbortController>();
  private readonly questions = new Map<string, { messageId: number; owner: AbortController }>();

  /** Picker delivery uses the same cancellation owner as AI turns, without starting a model. */
  trackExternalRun(userId: number, chatId: number, originChatId = chatId): { signal: AbortSignal; release(): void } {
    const controller = new AbortController();
    const registrations = [...new Set([chatId, originChatId])].map((ownerChatId) => {
      const key = `${ownerChatId}:${userId}`;
      const active = this.activeTurns.get(key) ?? new Set<AbortController>();
      this.activeTurns.set(key, active);
      active.add(controller);
      return { key, active };
    });
    return {
      signal: controller.signal,
      release: () => {
        for (const { key, active } of registrations) {
          active.delete(controller);
          if (active.size === 0 && this.activeTurns.get(key) === active) this.activeTurns.delete(key);
        }
      },
    };
  }

  isQuestionActive(userId: number, chatId: number, messageId: number): boolean {
    const key = `${chatId}:${userId}`;
    const question = this.questions.get(key);
    return (
      question?.messageId === messageId &&
      !question.owner.signal.aborted &&
      this.latestTurns.get(key) === question.owner
    );
  }

  /** Revokes the dialogue synchronously, before any Telegram acknowledgement or queue lookup. */
  cancelConversation(
    userId: number,
    chatId: number,
    history: ChatHistoryRepository,
    resumeRowId?: number,
    imageDelivery?: ImageDelivery,
  ): void {
    const key = `${chatId}:${userId}`;
    const reason = new DOMException('Conversation cancelled by user', 'AbortError');
    for (const controller of this.activeTurns.get(key) ?? []) controller.abort(reason);
    this.questions.get(key)?.owner.abort(reason);
    this.questions.delete(key);
    this.latestTurns.delete(key);
    if (chatId === userId) cancelRecipientApprovals(userId);
    cancelDeleteConfirmations(userId, chatId);
    imageDelivery?.cancelDialogue(userId, chatId);
    const groupChatId = chatId === userId ? undefined : chatId;
    const previous = history.latestCancellation(userId, groupChatId);
    if (resumeRowId === undefined || previous?.resumeRowId !== resumeRowId) {
      history.recordCancellation(userId, groupChatId, resumeRowId);
    }
    aiFailureNotices.clear(userId);
    this.debugLogger?.endSession(chatId);
    aiLogger.info({ userId, chatId }, 'Conversation cancelled by user');
  }

  private async acknowledgeCancellation(ctx: AgentContext): Promise<AgentRunResult> {
    const responseText = t(ctx.user.language).cancelled;
    await (ctx.sender ?? this.sender).sendMessage(ctx.chatId, responseText);
    ctx.conversationLogger.logBotResponse(
      ctx.user.telegram_id,
      responseText,
      ctx.isGroup ? ctx.groupChatId : undefined,
    );
    return { responseText, toolCalls: [], toolResults: [] };
  }

  constructor(
    config: AgentConfig,
    sender: TelegramSender,
    opts?: {
      streamImpl?: typeof aiStreamRound;
      requestTimeoutMs?: number;
      retryStoreTimeoutMs?: number;
      /** Replaces the default gate; tests use it to bound a hung run without real time. */
      chatRunGate?: ChatRunGate;
    },
  ) {
    this.toolSchemaMode = config.toolSchemaMode ?? 'full';
    this.sender = sender;
    this.debugLogger = config.debugLogger;
    this.streamImpl = opts?.streamImpl ?? aiStreamRound;
    this.summarizer = config.summarizer;
    this.runIncidents = config.runIncidents;
    this.validationTimeoutMs = config.validationTimeoutMs ?? VALIDATION_TIMEOUT_MS;
    this.requestTimeoutMs = opts?.requestTimeoutMs ?? TIMEOUT_MS;
    this.retryStoreTimeoutMs = opts?.retryStoreTimeoutMs ?? RETRY_STORE_TIMEOUT_MS;
    this.chatRuns = opts?.chatRunGate ?? new ChatRunGate({ leaseMs: this.requestTimeoutMs + CHAT_RUN_GRACE_MS });
    if (!Number.isSafeInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 1 || this.requestTimeoutMs > TIMEOUT_MS)
      throw new Error(`requestTimeoutMs must be between 1 and ${TIMEOUT_MS}`);
  }

  getSender(): TelegramSender {
    return this.sender;
  }

  async buildMessages(
    ctx: AgentContext,
    history: ChatHistoryMessage[],
    measuredStream?: typeof aiStreamRound,
    signal?: AbortSignal,
    now = new Date(),
  ): Promise<{ systemParts: SystemPromptParts; messages: MessageParam[] }> {
    // IMPORTANT: history must already contain the current user message.
    // The chat-logging middleware (bot/middleware/chat-logging.ts) saves it via ConversationLogger
    // before the pipeline runs, so by the time agent.run() is called, it is present.
    const systemParts = buildSystemPromptParts(ctx, now);
    const rows = relevantHistoryRows(ctx, history, 50);
    const messages = await buildHistoryMessages(ctx, rows, { summarizer: this.summarizer, measuredStream, signal });
    // The retry question is judged against the newest saved row, before regrouping moved anything to the end.
    const ordered = withRetryQuestion(ctx, messages, regroupToolCallBlocks(messages));
    return { systemParts, messages: withSupplementTurn(ctx, sanitizeMessages(ordered)) };
  }

  saveAssistantTurn(ctx: AgentContext, assistantMessage: MessageParam, skipIds?: Set<string>): void {
    const msgToSave = withoutSkippedToolCalls(assistantMessage, skipIds);
    if (!hasPersistablePayload(msgToSave)) return;
    const chatId = ctx.isGroup ? ctx.groupChatId : undefined;
    // The conversation logger stores the full JSON payload under role='assistant'.
    // We stringify manually here so parseHistoryRow can round-trip the value.
    ctx.conversationLogger.logAiTurn(ctx.user.telegram_id, msgToSave, chatId);
  }

  saveToolResults(ctx: AgentContext, toolResults: MessageParam[], skipIds?: Set<string>): void {
    const toSave = skipIds?.size
      ? toolResults.filter((m) => !isToolMessage(m) || !skipIds.has(m.tool_call_id))
      : toolResults;
    if (toSave.length === 0) return;
    const chatId = ctx.isGroup ? ctx.groupChatId : undefined;
    ctx.conversationLogger.logToolResults(ctx.user.telegram_id, toSave, chatId);
  }

  /**
   * Shutdown hook: abort every in-flight run and wait until each has taken its
   * failure path — user notice, durable retry or write evidence, debug log — so
   * nothing is still writing when the caller closes the queues and the database.
   * Runs that start while it waits (a queue job, a handler finishing its download)
   * fail fast and are waited for too. Anything still running after `settleMs` is
   * logged and left behind.
   */
  async drain(settleMs: number): Promise<void> {
    this.shutdown.abort(new Error('Bot is shutting down'));
    if (this.inFlight.size === 0) return;
    const initialInFlight = this.inFlight.size;
    const deadline = Promise.withResolvers<'timeout'>();
    const timer = setTimeout(() => deadline.resolve('timeout'), settleMs);
    try {
      while (this.inFlight.size > 0) {
        const outcome = await Promise.race([Promise.allSettled([...this.inFlight]), deadline.promise]);
        if (outcome === 'timeout') break;
      }
      const stillRunning = this.inFlight.size;
      if (stillRunning > 0) {
        // Runs left behind may still be writing when the database closes: an unrecovered deadline.
        reportTimeout({ kind: 'agent_drain', elapsedMs: settleMs, limitMs: settleMs, recovered: false });
        aiLogger.warn({ initialInFlight, stillRunning }, 'Agent runs abandoned at shutdown deadline');
      } else aiLogger.info({ initialInFlight }, 'Agent runs drained for shutdown');
    } finally {
      clearTimeout(timer);
    }
  }

  /** Reject an old retry or input row before it can cancel or continue a newer dialogue. */
  private isCancelledTurn(ctx: AgentContext): boolean {
    if (ctx.userCancelSignal?.aborted) return true;
    const currentCancellationId =
      ctx.chatHistory.latestCancellation(ctx.user.telegram_id, ctx.isGroup ? ctx.groupChatId : undefined)?.id ?? 0;
    if (ctx.retryCancellationId !== undefined && ctx.retryCancellationId !== currentCancellationId) {
      return true;
    }
    const boundary = ctx.chatHistory.latestCancellation(
      ctx.user.telegram_id,
      ctx.isGroup ? ctx.groupChatId : undefined,
    );
    if (
      !ctx.unprompted &&
      ctx.chatHistoryId !== undefined &&
      boundary &&
      ctx.chatHistoryId < boundary.id &&
      ctx.chatHistoryId !== boundary.resumeRowId
    ) {
      return true;
    }
    return false;
  }

  run(ctx: AgentContext): Promise<AgentRunResult> {
    if (this.isCancelledTurn(ctx)) return Promise.resolve({ responseText: '', toolCalls: [], toolResults: [] });
    const control = ctx.unprompted ? undefined : readDialogueControl(ctx.messageText);
    if (control) {
      this.cancelConversation(
        ctx.user.telegram_id,
        ctx.chatId,
        ctx.chatHistory,
        control.remainder ? ctx.chatHistoryId : undefined,
        ctx.imageDelivery,
      );
      if (!control.remainder) return this.acknowledgeCancellation(ctx);
      ctx.messageText = control.remainder;
    }
    const key = `${ctx.chatId}:${ctx.user.telegram_id}`;
    const controller = new AbortController();
    const unlinkParent = inheritCancellation(controller, ctx.userCancelSignal);
    const active = this.activeTurns.get(key) ?? new Set<AbortController>();
    this.activeTurns.set(key, active);
    active.add(controller);
    this.latestTurns.set(key, controller);
    this.questions.delete(key);
    ctx.userCancelSignal = controller.signal;
    ctx.onQuestionSent = (messageId) => {
      if (!controller.signal.aborted && this.latestTurns.get(key) === controller)
        this.questions.set(key, { messageId, owner: controller });
    };
    // Registers the exact promise the caller holds, synchronously: the drain must wait for every turn.
    let dbg: AiDebugRunContext | null = null;
    try {
      dbg =
        this.debugLogger?.createRunContext(
          ctx.user.telegram_id,
          ctx.chatId,
          ctx.user.username,
          ctx.user.first_name,
          ctx.groupTitle ?? null,
          !!ctx.supplementMode,
          ctx.messageText,
          ctx.supplementAutoResponse,
        ) ?? null;
    } catch (err) {
      // Debug logging is evidence, not a dependency: the turn still runs without it.
      aiLogger.warn({ err, userId: ctx.user.telegram_id }, 'AI debug log unavailable for this turn');
    }
    // One run at a time per chat: a message that arrives while an earlier run is still working waits for it
    // and is then handled on the history that run wrote. The wait ends at shutdown (the run then fails fast).
    const turn = this.chatRuns
      .run(
        ctx.chatId,
        {
          reservation: currentChatTurn(),
          abort: AbortSignal.any([this.shutdown.signal, controller.signal]),
          releaseOnAbort: controller.signal,
          whileWaiting: () => showTypingWhileQueued(ctx, this.sender),
        },
        (slot) => this.runTurn(ctx, dbg, slot),
      )
      .finally(() => {
        this.inFlight.delete(turn);
        unlinkParent();
        active.delete(controller);
        if (active.size === 0) this.activeTurns.delete(key);
        if (this.latestTurns.get(key) === controller && !this.questions.has(key)) this.latestTurns.delete(key);
        // Every exit leaves the turn's evidence, including one that threw after its failure path.
        dbg?.flush();
      });
    this.inFlight.add(turn);
    return turn;
  }

  /**
   * Holds the next place in `chatId`'s line for the user message just saved as `rowId`, before its handler can
   * wait on anything: the run that answers this row takes the place over, and later messages queue behind it
   * whatever order their handlers reach `run`. The caller releases it when the update's handling ends.
   */
  reserveChatTurn(chatId: number, rowId: number): ChatTurnReservation {
    return this.chatRuns.reserve(chatId, rowId);
  }

  /**
   * Loads what the model is asked to continue from: the history with this turn's day references
   * resolved, condensed by the summarizer, behind the system prompt for the request's tool mode.
   */
  private async startConversation(env: TurnEnv, state: TurnState, summaryStream: typeof aiStreamRound): Promise<void> {
    const { ctx, dbg, requestSignal } = env;
    // Turns queued behind this run are left out in the query, before the limit, and resolved
    // now: a message that joined the queue while this run was starting is excluded too.
    const history = ctx.chatHistory.getRecent(ctx.user.telegram_id, 30, ctx.deferredTurnRowIds?.());
    // A bare "Да" answers the ask_user of the conversation it was saved to: the group's own.
    const turnHistory = relevantHistoryRows(ctx, history, 30);
    const now = new Date(env.startTime);
    ctx.dayReferences = resolveTurnDayReferences(ctx.messageText, turnHistory, now, ctx.user.timezone);
    const { systemParts, messages: rawHistoryMessages } = await waitForAbort(
      () => this.buildMessages(ctx, history, summaryStream, requestSignal, now),
      requestSignal,
    );
    const summarizer = this.summarizer;
    const historyMessages = summarizer
      ? await waitForAbort(
          () => summarizer.condenseHistory(rawHistoryMessages, summaryStream, requestSignal),
          requestSignal,
        )
      : rawHistoryMessages;
    const activePrompt = assembleSystemPrompt(systemParts, env.exposure?.prompt);
    dbg?.logSystemPrompt(activePrompt);
    dbg?.logHistory(historyMessages);
    const cachePrefix = assembleSystemPrompt({ ...systemParts, dynamic: '' }, env.exposure?.prompt);
    state.currentMessages = [cacheableSystemMessage(activePrompt, cachePrefix), ...historyMessages];
  }

  private async runTurn(ctx: AgentContext, dbg: AiDebugRunContext | null, slot: ChatRunSlot): Promise<AgentRunResult> {
    if (ctx.userCancelSignal?.aborted) return { responseText: '', toolCalls: [], toolResults: [] };
    // The request budget below counts from the moment this turn is given the chat, not from arrival.
    prepareQueuedTurn(ctx, slot);
    const startTime = Date.now();
    ctx.turnStartedAt = startTime;
    const cancellation = ctx.userCancelSignal;
    const lifecycleSignal = AbortSignal.any([this.shutdown.signal, ...(cancellation ? [cancellation] : [])]);
    const requestSignal = AbortSignal.any([AbortSignal.timeout(this.requestTimeoutMs), lifecycleSignal]);
    ctx.requestSignal = requestSignal;
    const requestMetrics = new AgentRequestMetrics();
    const requestId = requestMetrics.requestId;
    aiLogger.info(
      {
        requestId,
        userId: ctx.user.telegram_id,
        chatId: ctx.chatId,
        ...turnIds(ctx),
        supplementMode: !!ctx.supplementMode,
        msg: ctx.messageText.slice(0, 100),
      },
      'Agent run started',
    );
    dbg?.logRequestId(requestId);

    const streamFor = (purpose: StreamPurpose, signal: AbortSignal = requestSignal) =>
      createMeasuredStream({ streamImpl: this.streamImpl, requestSignal: signal, requestMetrics, requestId }, purpose);
    const summaryStream = streamFor('history');

    const exposure =
      this.toolSchemaMode !== 'full' && ctx.inputMode !== 'live_call'
        ? createToolExposure(toolDefinitionsFor(ctx), this.toolSchemaMode)
        : undefined;

    const effectiveSender = senderForTurn(ctx, this.sender);
    ctx.sender = effectiveSender;
    const writer = createTurnWriter(ctx, effectiveSender);

    const state = createTurnState();
    const ledger: ToolRunLedger = {
      allToolCalls: [],
      allToolResults: [],
      toolEvidence: [],
      seenToolCallKeys: new Set<string>(),
      writeOutcomes: new WriteOutcomes(WRITE_TOOLS),
    };
    const env: TurnEnv = {
      ctx,
      writer,
      dbg,
      requestMetrics,
      requestId,
      exposure,
      ledger,
      saveResults: (messages, skipIds) => this.saveToolResults(ctx, messages, skipIds),
      saveAssistant: (message, skipIds) => {
        if ('tool_calls' in message && message.tool_calls?.length) {
          this.saveAssistantTurn(ctx, { ...message, content: null }, skipIds);
        } else {
          state.pendingHistory.push(message);
        }
      },
      startTime,
      requestTimeoutMs: this.requestTimeoutMs,
      retryStream: streamFor('retry'),
      requestSignal,
      agentStream: streamFor('agent'),
      // The validator runs on its own clock (validationTimeoutMs): shutdown and user cancellation cut it short. The
      // request deadline decides whether it may start (see judge in agent/response-validation.ts).
      validatorStream: streamFor('validator', lifecycleSignal),
      validationTimeoutMs: this.validationTimeoutMs,
    };

    const failure: RunFailure = { failed: false, error: undefined, retry: 'not_stored' };
    try {
      // Inside the try and under the request signal: a stalled notice fails this turn into the normal failure
      // path (stored retry, user notice) instead of outliving the shutdown drain.
      await waitForAbort(() => announceExpiredQueueLease(ctx, slot, this.sender), requestSignal);
      await writer.init();
      await this.startConversation(env, state, summaryStream);
      await runRoundLoop(env, state);
      await settleFinalResponse(env, state);
    } catch (error) {
      if (!cancellation?.aborted) {
        aiLogger.error({ err: error, userId: ctx.user.telegram_id }, 'Agent error');
        // This catch keeps the error from the bot's onError, so a locked database is forwarded here.
        reportIfDatabaseBusy(error);
        // The overall request deadline fired (not a shutdown): no fallback can recover this turn.
        if (requestSignal.aborted && !this.shutdown.signal.aborted) {
          reportTimeout({
            kind: 'agent_request',
            requestId,
            elapsedMs: Date.now() - startTime,
            limitMs: this.requestTimeoutMs,
            recovered: false,
          });
        }
        failure.failed = true;
        failure.error = error;
        state.termination = 'error';
        failure.retry = await storeRetryAfterFailure(
          ctx,
          error,
          { responseUnverified: state.responseUnverified, mayHaveMutated: ledger.writeOutcomes.mayHaveMutated },
          this.retryStoreTimeoutMs,
        );
      }
    }

    return finishTurn(env, state, failure, {
      saveTurn: (message) => this.saveAssistantTurn(ctx, message),
      announceFailure: (error, retry) => this.announceFailure(ctx, error, writer, retry),
      endSession: () => this.debugLogger?.endSession(ctx.chatId),
      reportIncident: (incident) => {
        // A run cut short by this process shutting down is not an incident.
        if (!this.shutdown.signal.aborted) this.runIncidents?.report(incident);
      },
    });
  }

  private announceFailure(ctx: AgentContext, error: unknown, writer: TurnEnv['writer'], retry: RetryOutcome): void {
    announceFailure({
      ctx,
      error,
      writer,
      retry,
      shuttingDown: this.shutdown.signal.aborted,
      saveTurn: (text) => this.saveAssistantTurn(ctx, { role: 'assistant', content: text }),
    });
  }
}
