/** Actor/event/recipient-bound approval; restarts and expiry fail closed. */
interface Approval {
  actorId: number;
  eventId: number;
  recipientId: number;
  /** The calendar owner a secretary's invitation is for; absent for the user's own. */
  ownerId?: number;
  expiresAt: number;
  confirmed: boolean;
}
const approvals = new Map<string, Approval>();
const TTL = 5 * 60_000;
export function issueRecipientApproval(
  actorId: number,
  eventId: number,
  recipientId: number,
  { now = Date.now(), ownerId }: { now?: number; ownerId?: number } = {},
): string {
  for (const [token, item] of approvals) if (item.expiresAt <= now) approvals.delete(token);
  if (approvals.size >= 1000) {
    const first = approvals.keys().next().value;
    if (first) approvals.delete(first);
  }
  const token = crypto.randomUUID();
  approvals.set(token, {
    actorId,
    eventId,
    recipientId,
    ...(ownerId !== undefined && { ownerId }),
    expiresAt: now + TTL,
    confirmed: false,
  });
  return token;
}
export function confirmRecipientApproval(
  token: string,
  actorId: number,
  chatId: number,
  now = Date.now(),
): Approval | null {
  const item = approvals.get(token);
  if (!item || item.confirmed || item.actorId !== actorId || chatId !== actorId || item.expiresAt <= now) return null;
  item.confirmed = true;
  return { ...item };
}
export function consumeRecipientApproval(
  actorId: number,
  eventId: number,
  recipientId: number,
  now = Date.now(),
): boolean {
  for (const [token, item] of approvals) {
    if (item.expiresAt <= now) {
      approvals.delete(token);
      continue;
    }
    if (item.confirmed && item.actorId === actorId && item.eventId === eventId && item.recipientId === recipientId) {
      approvals.delete(token);
      return true;
    }
  }
  return false;
}

/** A consumed approval is absent and can never be restored by continuation recovery. */
export function finishRecipientApproval(token: string, retry: boolean): void {
  const item = approvals.get(token);
  if (!item) return;
  if (retry && item.expiresAt > Date.now()) item.confirmed = false;
  else approvals.delete(token);
}

/** User cancellation revokes pending and confirmed-but-unconsumed approvals. */
export function cancelRecipientApprovals(actorId: number): void {
  for (const [token, item] of approvals) if (item.actorId === actorId) approvals.delete(token);
}

export function isRecipientApprovalActive(token: string): boolean {
  const item = approvals.get(token);
  return item !== undefined && item.expiresAt > Date.now();
}
