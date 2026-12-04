/** Extracts only the provider's timestamp, never the surrounding error body. */
export function quotaResetHint(message: string): string | null {
  const match = message.match(
    /(?:resets?|restored)(?:\s+\w+){0,4}\s+(?:at|on)\s+(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)/i,
  );
  return match?.[1] ?? null;
}

/** A provider time without an explicit zone is a display hint, not a scheduling deadline. */
export function zonedQuotaResetAt(hint: string | null): number | null {
  if (!hint || !/[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(hint)) return null;
  const at = Date.parse(hint.replace(' ', 'T'));
  return Number.isFinite(at) ? at : null;
}
