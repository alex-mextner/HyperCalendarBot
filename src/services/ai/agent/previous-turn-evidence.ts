// Receipts the user could have seen before answering the immediately preceding ask_user.
// This is historical context for the prose validator, never evidence of a write in the new run.
import type { ChatHistoryMessage } from '../../../database/types.ts';
import type { AgentContext } from '../types.ts';
import { parseHistoryRow } from './history-rows.ts';
import { regroupToolCallBlocks, sanitizeMessages } from './message-sanitizer.ts';

export interface PreviousToolEvidence {
  name: string;
  input: string;
  success: boolean;
  output: string;
}

export interface PreviousTurnEvidence {
  tools: readonly PreviousToolEvidence[];
}

type ContinuationContext = Pick<AgentContext, 'user' | 'chatHistoryId' | 'messageText' | 'isGroup' | 'groupChatId'>;

/**
 * Read original persisted call/result pairs before summaries can replace them with model prose.
 * Do not cross a user turn, chat, actor, or arrival boundary. A queued "No" sent before a question
 * existed cannot answer that question even when turn_order later places it after the question.
 */
export function previousTurnEvidence(
  ctx: ContinuationContext,
  history: readonly ChatHistoryMessage[],
): PreviousTurnEvidence | undefined {
  const rows = visiblePrecedingTurn(ctx, history);
  if (!rows) return undefined;
  const tools = pairedToolReceipts(rows, ctx.user.timezone);
  const last = tools.at(-1);
  return last?.name === 'ask_user' && last.success ? { tools } : undefined;
}

function visiblePrecedingTurn(
  ctx: ContinuationContext,
  history: readonly ChatHistoryMessage[],
): ChatHistoryMessage[] | undefined {
  const chatId = ctx.isGroup ? ctx.groupChatId : null;
  if (chatId === undefined) return undefined;
  const currentIndex = history.findLastIndex(
    (row) =>
      row.role === 'user' &&
      row.user_id === ctx.user.telegram_id &&
      row.chat_id === chatId &&
      (ctx.chatHistoryId === undefined ? row.content.trim() === ctx.messageText.trim() : row.id === ctx.chatHistoryId),
  );
  const current = history[currentIndex];
  if (!current) return undefined;
  const visible = history.slice(0, currentIndex).filter((row) => row.id < current.id);
  const previousIndex = visible.findLastIndex((row) => row.role === 'user');
  if (previousIndex < 0) return undefined;
  const rows = visible.slice(previousIndex);
  if (rows.some((row) => row.user_id !== ctx.user.telegram_id || row.chat_id !== chatId)) return undefined;
  return rows;
}

function pairedToolReceipts(rows: readonly ChatHistoryMessage[], timezone: string): PreviousToolEvidence[] {
  // Reuse the same pairing checks as the agent's history; orphaned calls/results prove nothing.
  const messages = sanitizeMessages(regroupToolCallBlocks(rows.flatMap((row) => parseHistoryRow(row, timezone))));
  let calls = new Map<string, { name: string; arguments: string }>();
  const tools: PreviousToolEvidence[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      calls = new Map(
        (message.tool_calls ?? [])
          .filter((call) => call.type === 'function')
          .map((call) => [call.id, call.function] as const),
      );
      continue;
    }
    if (message.role !== 'tool' || typeof message.content !== 'string') continue;
    const call = calls.get(message.tool_call_id);
    if (!call) continue;
    tools.push({
      name: call.name,
      input: call.arguments,
      // toolResultContent persists failed calls with this prefix; do not promote them to successes.
      success: !message.content.startsWith('Error: '),
      output: message.content,
    });
    calls.delete(message.tool_call_id);
  }
  return tools;
}
