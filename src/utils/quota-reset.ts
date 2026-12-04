/** Only bounded calendar timestamps are safe to retain from an untrusted error body. */
export function boundedQuotaResetHint(hint: string | null): string | null {
  if (!hint || hint.length > 35) return null;
  const fields =
    /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(hint);
  if (!fields?.[1]) return null;
  const day = Date.parse(`${fields[1]}T00:00:00Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== fields[1]) return null;
  if (fields[2] && (Number(fields[2]) > 23 || Number(fields[3]) > 59 || Number(fields[4] ?? 0) > 59)) return null;
  if (fields[6] && !Number.isFinite(Date.parse(hint.replace(' ', 'T')))) return null;
  return hint;
}

/** Extracts only the provider's timestamp, never the surrounding error body. */
export function quotaResetHint(message: string): string | null {
  // Documented Anthropic spend-cap response. UTC is explicit; never infer a zone from another phrase.
  const regain = message.match(/\bregain access on\s+(\d{4}-\d{2}-\d{2})\s+at\s+(\d{2}:\d{2}(?::\d{2})?)\s+UTC\b/i);
  if (regain?.[1] && regain[2]) {
    return boundedQuotaResetHint(`${regain[1]}T${regain[2]}${regain[2].length === 5 ? ':00Z' : 'Z'}`);
  }
  const match = message.match(
    /(?:resets?|restored)(?:\s+\w+){0,4}\s+(?:at|on)\s+(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)/i,
  );
  // Validate the whole matched token: never silently take the prefix of an overprecision timestamp.
  return boundedQuotaResetHint(match?.[1] ?? null);
}

/** A provider time without an explicit zone is a display hint, not a scheduling deadline. */
export function zonedQuotaResetAt(hint: string | null): number | null {
  const bounded = boundedQuotaResetHint(hint);
  if (!bounded || !/[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(bounded)) return null;
  return Date.parse(bounded.replace(' ', 'T'));
}
