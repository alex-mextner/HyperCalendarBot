// src/utils/ai-provider-alert.ts
//
// Admin alerting for AI provider failures.
//
// WHY THIS EXISTS. On 2026-09-01 every provider in the fallback chain broke at
// the same time: z.ai hit its weekly/monthly plan cap (HTTP 429, vendor code
// 1310), another provider had deleted both configured models (HTTP 404), and the Hugging
// Face token had been revoked (HTTP 401). The bot answered nobody for hours and
// the admin got zero alerts, because the previous implementation only fired on a
// handful of "balance exhausted" substrings — none of which those three errors
// contain. The owner learned about the outage from a user complaint.
//
// TWO REQUIREMENTS IN TENSION, BOTH MANDATORY: never go silent during a real
// outage, and never flood the admin's phone. The policy below is the compromise.
//
// THROTTLING POLICY (constants in ALERT_POLICY, reasoning here):
//
//  * Transient failures (ordinary 429 back-off, 5xx, timeouts) NEVER alert on
//    their own. The chain is built to absorb them; alerting on them is the noise
//    that trains the admin to ignore alerts.
//  * Deduplication is per provider AND per failure class, not one global window.
//    "z.ai out of quota" and "model id is stale" are different problems with
//    different fixes and must not silence each other. The previous code used one
//    7-day window per provider: one alert, then a week of silence no matter how
//    the outage changed shape.
//  * Hard quota exhaustion is special: the first failure alerts immediately,
//    then stays silent until recovery. A known weekly/monthly cap does not become
//    more actionable when repeated; the reset time, when the provider supplies
//    one, is included in that first alert. Other persistent failures still use
//    the digest/escalation policy below.
//  * Bursts of non-quota failures are coalesced, not dropped. Repeats inside the
//    10-minute digest window are counted and reported as a single follow-up.
//  * An unresolved outage escalates instead of repeating or disappearing:
//    re-notification after 15 min, then 1 h, then 4 h, then every 12 h. The first
//    step confirms "still broken, not a blip" while the operator is likely still
//    looking; the widening steps mean an outage nobody can fix quickly (a monthly
//    quota that resets in two days) stays visible without spamming.
//  * A total chain failure — every provider down, the user got no answer — is the
//    loudest event: its ladder starts at 5 min (5 min / 15 min / 1 h / every 3 h)
//    and it is exempt from the hourly ceiling, so the "bot is dead" message can
//    never be the one that gets dropped.
//  * Recovery is announced once per outage, otherwise the admin cannot tell
//    whether it is still broken. To stop a flapping provider from alternating
//    alert/recovery messages, a failure returning within 15 minutes of a recovery
//    resumes the previous outage (escalation ladder intact) instead of alerting
//    as brand new.
//  * The chain-down flag the readiness endpoint reads is the same open/closed
//    record this file escalates on — never a second, separately-expiring copy.
//    The cron watchdog that polls readiness has none of the throttling below,
//    so any flag that could flip back without a provider answering would turn
//    into an unthrottled stream of contradictory admin messages.
//  * Hard ceiling of 6 admin messages per rolling hour. The message that fills
//    the budget says so; anything held back afterwards is counted and reported in
//    the next message that gets through, so nothing is dropped silently. A first
//    alert the ceiling held back does not count as announced, so it is retried on
//    the next failure or when the digest window closes — an outage cannot end up
//    silent just because the ceiling happened to be full at that second.
//
// STATE IS IN MEMORY. The bot is a single process, so a plain Map is enough; the
// state is deliberately not persisted. A restart therefore clears every window,
// which is why the first minute of process life (startupGraceMs) sends nothing:
// a crash-looping process cannot turn each restart into a fresh burst of provider
// alerts. Process crashes have their own alert path in src/index.ts.
//
// The digest uses a single-shot setTimeout on purpose. The repo rule against
// setTimeout covers periodic scheduled work, which must survive restarts as a
// BullMQ repeating job; this timer only coalesces in-memory counters that a
// restart discards anyway.

import OpenAI from 'openai';
import { z } from 'zod';
import { type Lang, t } from '../config/constants/messages/index.ts';
import type { ProviderAccountNotice, ProviderNoticeDelivery } from '../services/ai/provider-incident-types.ts';
import { reportTimeout } from '../services/incident/timeout-reporter.ts';
import { logger } from './logger.ts';
import { renderProviderAccountNotice } from './provider-account-notice.ts';
import { boundedQuotaResetHint, quotaResetHint, zonedQuotaResetAt } from './quota-reset.ts';

const alertLogger = logger.child({ module: 'ai-provider-alert' });

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const ALERT_POLICY = {
  digestWindowMs: 10 * MINUTE_MS,
  providerEscalationMs: [15 * MINUTE_MS, HOUR_MS, 4 * HOUR_MS, 12 * HOUR_MS],
  chainEscalationMs: [5 * MINUTE_MS, 15 * MINUTE_MS, HOUR_MS, 3 * HOUR_MS],
  flapGuardMs: 15 * MINUTE_MS,
  maxMessagesPerHour: 6,
  startupGraceMs: MINUTE_MS,
} as const;

// ── Failure classification ─────────────────────────────────────────────────

export type ProviderFailureClass = 'quota_exhausted' | 'auth_failed' | 'model_gone' | 'transient';

export interface ProviderFailure {
  /** Chain slot name as used by streaming.ts, e.g. "Claude (claude-sonnet-5-5)". */
  provider: string;
  /** HTTP status when the provider returned one. */
  status?: number;
  message: string;
}

/** Hard caps: the account is out of budget until a human tops up or a period resets. */
const QUOTA_PATTERNS = [
  'limit exhausted',
  'weekly limit',
  'monthly limit',
  'insufficient balance',
  'no resource package',
  'quota exceeded',
  'exceeded your current quota',
  'credit balance is too low',
  'payment required',
  'account is not active',
  'out of credits',
  '"1310"',
];

/** The configured model id is gone or was never visible to this account. */
const MODEL_GONE_PATTERNS = [
  'model_not_found',
  'does not exist or you do not have access',
  'model does not exist',
  'no such model',
  'unknown model',
  'is not a valid model',
  'model not found',
];

/** The key or token is rejected — rotate it. */
const AUTH_PATTERNS = [
  'invalid username or password',
  'invalid api key',
  'incorrect api key',
  'invalid token',
  'api key expired',
  'has been revoked',
  'unauthorized',
  'authentication failed',
  'permission denied',
];

function matchesAny(lowerMessage: string, patterns: string[]): boolean {
  return patterns.some((pattern) => lowerMessage.includes(pattern));
}

/**
 * Classify a provider failure. The HTTP status is the primary signal — message
 * text is only consulted when the status is missing or ambiguous (a 429 can be
 * either an ordinary back-off or a hard monthly cap, and those are opposites).
 */
export function classifyProviderFailure(failure: ProviderFailure): ProviderFailureClass {
  const lower = failure.message.toLowerCase();
  const byStatus = classifyByStatus(failure.status, lower);
  if (byStatus) return byStatus;
  if (matchesAny(lower, QUOTA_PATTERNS)) return 'quota_exhausted';
  if (matchesAny(lower, MODEL_GONE_PATTERNS)) return 'model_gone';
  if (matchesAny(lower, AUTH_PATTERNS)) return 'auth_failed';
  return 'transient';
}

function classifyByStatus(status: number | undefined, lowerMessage: string): ProviderFailureClass | null {
  if (status === undefined) return null;
  if (status === 402) return 'quota_exhausted';
  if (status === 401 || status === 403) {
    if (status === 403 && /requires moderation|input was flagged/.test(lowerMessage)) return 'transient';
    return matchesAny(lowerMessage, QUOTA_PATTERNS) ? 'quota_exhausted' : 'auth_failed';
  }
  if (status === 404) return 'model_gone';
  if (status === 429) return matchesAny(lowerMessage, QUOTA_PATTERNS) ? 'quota_exhausted' : 'transient';
  // 413 is a per-minute token limit (TPM) with, often, a link to the provider's
  // billing page. That is a back-off, not an exhausted budget — the link used to
  // make it look like one.
  if (status === 413 || status >= 500) return 'transient';
  return null;
}

/** Classify a thrown error. Non-Error values carry no trustworthy signal — transient. */
export function classifyProviderError(error: unknown, provider = 'unknown'): ProviderFailureClass {
  if (!(error instanceof Error)) return 'transient';
  const status = error instanceof OpenAI.APIError && typeof error.status === 'number' ? error.status : undefined;
  return classifyProviderFailure({ provider, status, message: error.message });
}

/** True when the provider is out of budget (plan cap, balance, credits). */
export function isBalanceExhausted(error: unknown): boolean {
  return classifyProviderError(error) === 'quota_exhausted';
}

// ── Dependencies ───────────────────────────────────────────────────────────

export interface AlertDeps {
  botToken: string;
  /**
   * Absent when no admin is configured. The outage record is still kept — the
   * readiness endpoint depends on it, and whether anyone is listening on
   * Telegram is a separate question from whether the bot can serve people.
   */
  adminId?: number;
  /** Read the configured administrator's stored language; old private circuit notices default to Russian. */
  adminLanguage?: () => Lang;
  /** Overridden in tests. Fire-and-forget: must not throw. */
  send?: (html: string) => void;
  /** Overridden in tests. */
  now?: () => number;
  /** Single-shot timer for digest flushes. Overridden in tests. */
  schedule?: (fn: () => void, delayMs: number) => void;
}

interface ResolvedDeps {
  send: (html: string) => void;
  now: () => number;
  schedule: (fn: () => void, delayMs: number) => void;
}

let deps: ResolvedDeps | null = null;
let initializedAt = 0;
let incidentSender: ((html: string) => ProviderNoticeDelivery | Promise<ProviderNoticeDelivery>) | null = null;
let adminLanguage: () => Lang = () => 'ru';
export function isPrivateAdminId(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

/**
 * The transport, or a log-only sink when no admin is configured. Alerts have
 * nowhere to go then, but the state they are derived from must still be kept:
 * readiness reads it, and a bot without an admin chat can still be unable to
 * answer anyone.
 */
function adminSender(botToken: string, adminId: number | undefined): (html: string) => void {
  if (!isPrivateAdminId(adminId)) {
    // The body is deliberately not logged: it is rendered from provider error
    // messages, which are attacker- and vendor-controlled text on a path CodeQL
    // traces back to the API keys. What went wrong is already logged at the
    // failure site with the provider and status; this line only records that
    // there was nobody to tell.
    return () => {
      alertLogger.warn('Provider alert not sent — no admin chat is configured');
    };
  }
  return telegramSender(botToken, adminId);
}

function telegramSender(botToken: string, adminId: number): (html: string) => void {
  return (html) => {
    fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: adminId, text: html, parse_mode: 'HTML' }),
    }).catch((err) => {
      alertLogger.warn({ err }, 'Failed to send AI provider alert to admin');
    });
  };
}

const ADMIN_PING_TIMEOUT_MS = 10_000;

const telegramSentAcknowledgementSchema = z.object({
  ok: z.literal(true),
  result: z.object({ message_id: z.number().int().positive() }),
});
const telegramRejectedAcknowledgementSchema = z.object({ ok: z.literal(false) });
const telegramRetryParametersSchema = z.object({
  parameters: z.object({ retry_after: z.number().int().positive() }),
});

function telegramRetryAfterMs(status: number, body: unknown): number | undefined {
  if (status !== 429) return undefined;
  const parsed = telegramRetryParametersSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const retryAfterMs = parsed.data.parameters.retry_after * 1000;
  return Number.isSafeInteger(Date.now() + retryAfterMs) ? retryAfterMs : undefined;
}

function decodeTelegramAcknowledgement(
  response: Pick<Response, 'ok' | 'status'>,
  body: unknown,
): ProviderNoticeDelivery {
  if (response.ok && telegramSentAcknowledgementSchema.safeParse(body).success) return { kind: 'sent' };
  if (
    response.status >= 400 &&
    response.status < 500 &&
    telegramRejectedAcknowledgementSchema.safeParse(body).success
  ) {
    const retryAfterMs = telegramRetryAfterMs(response.status, body);
    return { kind: 'rejected', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  }
  return { kind: 'unknown' };
}

async function sendIncidentNotice(config: AlertDeps, html: string): Promise<ProviderNoticeDelivery> {
  const startedAt = Date.now();
  try {
    const response = await fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(ADMIN_PING_TIMEOUT_MS),
      body: JSON.stringify({ chat_id: config.adminId, text: html, parse_mode: 'HTML' }),
    });
    const body: unknown = await response.json();
    return decodeTelegramAcknowledgement(response, body);
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      reportTimeout({
        kind: 'http',
        elapsedMs: Date.now() - startedAt,
        limitMs: ADMIN_PING_TIMEOUT_MS,
        recovered: false,
      });
    }
    return { kind: 'unknown' };
  }
}

/** Call once at startup. Without it every report is a no-op (dev/test without an admin). */
export function initProviderAlerts(config: AlertDeps): void {
  incidentSender = !isPrivateAdminId(config.adminId)
    ? null
    : config.send
      ? (html) => {
          try {
            const result: unknown = config.send!(html);
            return result instanceof Promise
              ? result.then(
                  () => ({ kind: 'sent' }) as const,
                  () => ({ kind: 'rejected' }) as const,
                )
              : { kind: 'sent' };
          } catch {
            return { kind: 'rejected' };
          }
        }
      : (html) => sendIncidentNotice(config, html);
  adminLanguage = config.adminLanguage ?? (() => 'ru');
  deps = {
    send: isPrivateAdminId(config.adminId)
      ? (config.send ?? adminSender(config.botToken, config.adminId))
      : adminSender(config.botToken, config.adminId),
    now: config.now ?? Date.now,
    schedule:
      config.schedule ??
      ((fn, delayMs) => {
        setTimeout(fn, delayMs).unref();
      }),
  };
  initializedAt = deps.now();
  outages.clear();
  sentAtMs.length = 0;
  heldBackCount = 0;
  chainAnswered = false;
  uninitializedReadWarned = false;
}

/** Test helper: drop all throttling state and the configured transport. */
export function resetProviderAlertState(): void {
  incidentSender = null;
  adminLanguage = () => 'ru';
  deps = null;
  initializedAt = 0;
  outages.clear();
  sentAtMs.length = 0;
  heldBackCount = 0;
  chainAnswered = false;
  uninitializedReadWarned = false;
}

// ── Outage state ───────────────────────────────────────────────────────────

type OutageKind = 'provider' | 'chain';

interface OutageState {
  noticeManaged: boolean;
  kind: OutageKind;
  provider: string;
  failureClass: ProviderFailureClass;
  failures: ProviderFailure[];
  firstSeenAt: number;
  occurrences: number;
  lastAlertAt: number;
  alertsSent: number;
  suppressedSinceAlert: number;
  digestPending: boolean;
  resolvedAt: number | null;
}

const outages = new Map<string, OutageState>();
const sentAtMs: number[] = [];
let heldBackCount = 0;

/**
 * The bot runs two provider chains. The smart one answers people; the fast one
 * does auxiliary work — resolving a city, translating for speech, summarising
 * history, validating a response. They are configured with different models and
 * fail independently, so they get separate outage records: a dead fast chain
 * must not report the bot unable to serve anyone, and a fast answer must not
 * clear an outage on the chain that actually talks to people.
 */
export type ProviderChainKind = 'smart' | 'fast';

const CHAIN_KEYS: Record<ProviderChainKind, string> = {
  smart: 'chain:all-providers:smart',
  fast: 'chain:all-providers:fast',
};
const SERVING_CHAIN: ProviderChainKind = 'smart';

// Set the first time any provider answers in this process. The outage map dies
// with the process, so a fresh one cannot tell a working chain from one it has
// simply never tried — see hasChainAnswered below.
let chainAnswered = false;
let uninitializedReadWarned = false;

/** "Claude (claude-sonnet-5-5)" → "claude" — the model id must not split the dedup key. */
function providerFamily(provider: string): string {
  return providerLabel(provider).toLowerCase();
}

/**
 * The chain belongs in the key for the same reason it belongs in the chain key:
 * the two chains run different models from the same providers, so a stale model
 * on the smart chain and a healthy one on the fast chain are different problems
 * — and an answer from one must not announce the other as working again.
 */
function providerKey(chain: ProviderChainKind, provider: string, failureClass: ProviderFailureClass): string {
  return `provider:${chain}:${providerFamily(provider)}:${failureClass}`;
}

function newOutage(kind: OutageKind, provider: string, failureClass: ProviderFailureClass, now: number): OutageState {
  return {
    kind,
    noticeManaged: false,
    provider,
    failureClass,
    failures: [],
    firstSeenAt: now,
    occurrences: 0,
    lastAlertAt: 0,
    alertsSent: 0,
    suppressedSinceAlert: 0,
    digestPending: false,
    resolvedAt: null,
  };
}

function restartOutage(state: OutageState, now: number): void {
  state.firstSeenAt = now;
  state.occurrences = 0;
  state.lastAlertAt = 0;
  state.alertsSent = 0;
  state.suppressedSinceAlert = 0;
}

// ── Reporting API ──────────────────────────────────────────────────────────

/**
 * Report one provider slot failing. Transient failures are absorbed silently —
 * the chain handles them. Quota, auth and stale-model failures need a human, so
 * they alert under the throttling policy documented at the top of this file.
 *
 * Returns true when the admin has been told about this outage — by this call or
 * by an earlier one — and false when nothing reached them: a transient failure,
 * no transport, the startup grace window or the hourly ceiling. A caller that
 * keeps its own once-per-incident record uses it to tell "announced" from
 * "held back, try again later".
 */
export interface ProviderIncidentNotice {
  provider: string;
  failureClass: 'quota_exhausted' | 'auth_failed' | 'unavailable';
  status: number | null;
  resetHint: string | null;
  retryAtMs: number;
}
export function canSendProviderIncident(): boolean {
  return incidentSender !== null;
}
/** The durable circuit owns deduplication; do not create a second digest/outage record. */
export function sendProviderAccountNotice(
  notice: ProviderAccountNotice,
): ProviderNoticeDelivery | Promise<ProviderNoticeDelivery> {
  if (!incidentSender) return { kind: 'rejected' };
  let lang: Lang = 'ru';
  try {
    lang = adminLanguage();
  } catch {
    alertLogger.warn('Could not read administrator language; using the existing default');
  }
  let html: string;
  try {
    html = renderProviderAccountNotice(notice, lang);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    alertLogger.error('Provider account notice exceeds the supported message bound; transport was not attempted');
    return { kind: 'rejected' };
  }
  return incidentSender(html);
}

export function sendProviderIncident(
  notice: ProviderIncidentNotice,
): boolean | 'unknown' | Promise<boolean | 'unknown'> {
  if (!incidentSender) return false;
  const reasons = {
    quota_exhausted: 'исчерпан лимит или бюджет',
    auth_failed: 'недоступна авторизация',
    unavailable: 'повторяются ошибки соединения или сервера',
  };
  let language: Lang = 'ru';
  try {
    language = adminLanguage();
  } catch {
    /* Keep the existing language when profile storage is unavailable. */
  }
  const resetHint = boundedQuotaResetHint(notice.resetHint);
  const lines = [
    `⚠️ <b>${escapeHtml(providerLabel(notice.provider))}: ${reasons[notice.failureClass]}</b>`,
    notice.failureClass === 'unavailable' ? '' : t(language).provider_notice.legacyAccountUnknown,
    `Провайдер временно исключён. Ответ резервного провайдера ещё не подтверждён.`,
    `Статус: ${notice.status ?? 'соединение'}. Повторных сообщений по этому инциденту не будет.`,
    resetHint
      ? `Указанный провайдером сброс: <code>${escapeHtml(resetHint)}</code>${zonedQuotaResetAt(resetHint) === null ? ' (часовой пояс не указан)' : ''}.`
      : notice.failureClass === 'quota_exhausted'
        ? 'Время обновления лимита провайдер не сообщил.'
        : '',
    `Следующая проверка — не раньше <code>${new Date(notice.retryAtMs).toISOString()}</code> (UTC).`,
    'Флаг снимается только после успешной проверки ответа.',
  ].filter(Boolean);
  const convert = (result: ProviderNoticeDelivery): boolean | 'unknown' =>
    result.kind === 'sent' ? true : result.kind === 'rejected' ? false : 'unknown';
  const result = incidentSender(lines.join('\n'));
  return result instanceof Promise ? result.then(convert) : convert(result);
}

export function reportProviderFailure(failure: ProviderFailure, chain: ProviderChainKind): boolean {
  const failureClass = classifyProviderFailure(failure);
  if (failureClass === 'transient') return false;
  const key = providerKey(chain, failure.provider, failureClass);
  return noteFailure(key, 'provider', failure.provider, failureClass, [failure]);
}

/**
 * Report that the whole fallback chain failed and the user got no answer.
 * This is the alert that matters most, so it escalates fastest and is never
 * dropped by the hourly ceiling.
 */
export function reportAllProvidersFailed(
  failures: ProviderFailure[],
  chain: ProviderChainKind,
  options: { noticeManaged?: boolean } = {},
): void {
  noteFailure(
    CHAIN_KEYS[chain],
    'chain',
    `all ${chain} providers`,
    'transient',
    failures,
    options.noticeManaged === true,
  );
}

/**
 * True while the whole provider chain is failing and no provider has answered
 * since. Read by the `/ready` endpoint, which the cron watchdog polls.
 *
 * On 2026-09-01 every provider was dead for hours. The process was running and
 * Redis answered its ping, which is all the only endpoint of the day checked,
 * so it reported "ok", the two-minute cron watchdog stayed quiet, and nothing
 * was raised — while no user could get an answer. Liveness of the process is
 * not health of the bot.
 *
 * This reads state the alerting layer already keeps, so the check costs nothing
 * and never calls a provider: a watchdog polling every two minutes must not
 * spend quota to discover that quota is the problem.
 *
 * It answers from the same record the alerting layer escalates on, so the two
 * can never disagree about whether the outage is open. That coherence is the
 * whole design: an earlier version expired the flag after fifteen quiet
 * minutes, reasoning that an idle bot has no evidence either way. Under
 * sporadic traffic — a message every twenty minutes, an ordinary overnight
 * pattern — that made readiness flip back and forth between messages, and the
 * cron watchdog, which has none of the throttling documented at the top of this
 * file, sent the admin alternating "down" and "recovered" messages all night.
 *
 * So the flag stays armed until a provider actually answers. During a long
 * silence that answer may be stale, and that is the accepted cost: it produces
 * at most one late alert, which the watchdog's own state file keeps from
 * repeating, instead of a stream of contradictory ones.
 */
export function isAiChainDown(): boolean {
  if (!deps) {
    if (!uninitializedReadWarned) {
      uninitializedReadWarned = true;
      alertLogger.warn('Chain-down state read before initProviderAlerts — readiness cannot see provider outages');
    }
    return false;
  }
  const chain = outages.get(CHAIN_KEYS[SERVING_CHAIN]);
  return chain !== undefined && chain.resolvedAt === null;
}

/**
 * True once some provider has answered in this process — the only proof a
 * working chain leaves behind.
 *
 * The outage record lives in memory and dies with the process, and the likeliest
 * reaction to a "bot is down" alert is restarting the container. A restarted
 * process therefore has an empty record, which is not the same as evidence that
 * the chain is fine: without this distinction the readiness endpoint would
 * answer a plain "ok" and the cron watchdog would announce a recovery nobody
 * verified, while every provider was still dead.
 *
 * Failures are not the missing proof — the chain flag already carries those.
 * What a restart loses is a success.
 */
export function hasChainAnswered(): boolean {
  return chainAnswered;
}

/**
 * Report that a provider answered successfully. Called on EVERY success, not
 * only after a failure — the readiness signal depends on it, because a success
 * is the only proof a working chain leaves behind. Closes that provider's
 * outages and its own chain's outage.
 */
export function reportProviderAnswered(provider: string, chain: ProviderChainKind): void {
  if (!deps) return;
  if (chain === SERVING_CHAIN) chainAnswered = true;
  const now = deps.now();
  const providerPrefix = `provider:${chain}:${providerFamily(provider)}:`;
  const chainKey = CHAIN_KEYS[chain];
  for (const [key, state] of outages) {
    if (state.resolvedAt !== null) continue;
    const isThisProvider = state.kind === 'provider' && key.startsWith(providerPrefix);
    const isThisChain = state.kind === 'chain' && key === chainKey;
    if (!isThisProvider && !isThisChain) continue;
    resolveOutage(state, now);
  }
}

function noteFailure(
  key: string,
  kind: OutageKind,
  provider: string,
  failureClass: ProviderFailureClass,
  failures: ProviderFailure[],
  noticeManaged = false,
): boolean {
  if (!deps) return false;
  const now = deps.now();
  const withinStartupGrace = now - initializedAt < ALERT_POLICY.startupGraceMs;

  // The outage is recorded even inside the grace window. The grace exists to
  // stop a crash loop turning every restart into an alert burst — it must not
  // also erase the state, or a process that restarts into an already-broken
  // chain looks healthy for its first minute. That is not hypothetical: on
  // 2026-09-01 the container was recreated while every provider was dead.
  const state = outages.get(key) ?? newOutage(kind, provider, failureClass, now);
  outages.set(key, state);
  applyFlapGuard(state, now);
  state.provider = provider;
  state.failures = failures;
  state.occurrences += 1;
  state.noticeManaged = noticeManaged;
  if (noticeManaged) {
    state.suppressedSinceAlert = 0;
    return false;
  }

  if (withinStartupGrace) {
    alertLogger.warn(
      { provider, failureClass },
      'Provider failure inside startup grace window — recorded, not alerting',
    );
    return false;
  }

  // An alert the ceiling held back must not count as announced, otherwise the
  // outage would silently move on to the escalation ladder having said nothing.
  // A hard quota has exactly one operator action: wait for the stated reset
  // (or top up). Repeating the same warning every few hours adds noise without
  // new information. Recovery is still announced by resolveOutage().
  if (state.failureClass === 'quota_exhausted' && state.alertsSent > 0) return true;

  if (shouldAlertNow(state, now) && sendOutageAlert(state, now)) return true;
  state.suppressedSinceAlert += 1;
  // If the first quota alert was held back by the hourly ceiling, keep a digest
  // timer so the incident is eventually announced. Once announced, quota
  // failures never schedule follow-ups.
  if (state.failureClass !== 'quota_exhausted' || state.alertsSent === 0) {
    scheduleDigest(key, state);
  }
  return state.alertsSent > 0;
}

/**
 * A failure arriving long after a recovery is a brand-new outage (alerts at
 * once); one arriving right after a recovery is the same flapping outage
 * resuming, and keeps the escalation ladder so it cannot ping-pong.
 */
function applyFlapGuard(state: OutageState, now: number): void {
  if (state.resolvedAt === null) return;
  const sinceRecovery = now - state.resolvedAt;
  state.resolvedAt = null;
  if (sinceRecovery >= ALERT_POLICY.flapGuardMs) restartOutage(state, now);
}

function shouldAlertNow(state: OutageState, now: number): boolean {
  if (state.alertsSent === 0) return true;
  const ladder = state.kind === 'chain' ? ALERT_POLICY.chainEscalationMs : ALERT_POLICY.providerEscalationMs;
  const step = Math.min(state.alertsSent - 1, ladder.length - 1);
  const waitMs = ladder[step] ?? ALERT_POLICY.providerEscalationMs[0];
  return now - state.lastAlertAt >= waitMs;
}

/** Returns false when the hourly ceiling held the message back. */
function sendOutageAlert(state: OutageState, now: number): boolean {
  const text = state.kind === 'chain' ? renderChainAlert(state, now) : renderProviderAlert(state, now);
  if (!sendAdminMessage(text, state.kind === 'chain' ? 'critical' : 'normal')) return false;
  state.lastAlertAt = now;
  state.alertsSent += 1;
  state.suppressedSinceAlert = 0;
  return true;
}

function scheduleDigest(key: string, state: OutageState): void {
  if (state.digestPending || !deps) return;
  state.digestPending = true;
  deps.schedule(() => flushDigest(key), ALERT_POLICY.digestWindowMs);
}

function flushDigest(key: string): void {
  const state = outages.get(key);
  if (!deps || !state) return;
  state.digestPending = false;
  if (state.noticeManaged || state.suppressedSinceAlert === 0) return;
  // An outage that never got its first alert out (the ceiling held it back) is
  // announced in full here — a "+N more" digest of something the admin was
  // never told about would be meaningless.
  const sent =
    state.alertsSent === 0 ? sendOutageAlert(state, deps.now()) : sendAdminMessage(renderDigest(state), 'normal');
  // Keep counting when the send was held back, so nothing is lost silently.
  if (sent) state.suppressedSinceAlert = 0;
}

function resolveOutage(state: OutageState, now: number): void {
  const announced = state.alertsSent > 0;
  state.resolvedAt = now;
  state.suppressedSinceAlert = 0;
  if (announced) sendAdminMessage(renderRecovery(state, now), 'normal');
}

// ── Sending, with the hourly ceiling ───────────────────────────────────────

/** Returns true when the message actually went out. */
function sendAdminMessage(html: string, priority: 'normal' | 'critical'): boolean {
  if (!deps) return false;
  const now = deps.now();
  pruneSendLog(now);

  if (sentAtMs.length >= ALERT_POLICY.maxMessagesPerHour && priority === 'normal') {
    heldBackCount += 1;
    alertLogger.warn({ heldBackCount }, 'Admin alert held back by the hourly ceiling');
    return false;
  }

  let body = html;
  if (heldBackCount > 0) {
    body += `\n\n<i>${countOf(heldBackCount, 'earlier alert')} held back while the hourly ceiling was full.</i>`;
    heldBackCount = 0;
  }
  sentAtMs.push(now);
  if (sentAtMs.length === ALERT_POLICY.maxMessagesPerHour) {
    body +=
      `\n\n<i>Alert ceiling reached — ${ALERT_POLICY.maxMessagesPerHour} messages this hour. ` +
      'Further provider alerts are held back and counted; a total outage still gets through.</i>';
  }
  deps.send(body);
  return true;
}

function pruneSendLog(now: number): void {
  while (sentAtMs.length > 0 && now - (sentAtMs[0] ?? 0) >= HOUR_MS) sentAtMs.shift();
}

// ── Rendering ──────────────────────────────────────────────────────────────
// Front-loaded headlines: phone notification previews cut off after a few
// words, so the provider name and the problem come first, never a generic
// "Alert:" label.

const CLASS_HEADLINE: Record<ProviderFailureClass, string> = {
  quota_exhausted: 'quota exhausted',
  auth_failed: 'key rejected',
  model_gone: 'model missing',
  transient: 'temporary failure',
};

const CLASS_EMOJI: Record<ProviderFailureClass, string> = {
  quota_exhausted: '💸',
  auth_failed: '🔑',
  model_gone: '🗑',
  transient: '⚠️',
};

interface ProviderEnvNames {
  /** Name of the environment variable holding the provider credential. */
  keyVar: string;
  model: string;
}

function envNames(provider: string): ProviderEnvNames {
  const family = providerFamily(provider);
  if (family.startsWith('z.ai')) return { keyVar: 'ZAI_API_KEY', model: 'ZAI_MODEL / ZAI_FAST_MODEL' };
  if (family.startsWith('claude')) return { keyVar: 'CLAUDE_API_TOKEN', model: 'CLAUDE_MODEL / CLAUDE_FAST_MODEL' };
  if (family.startsWith('hf')) return { keyVar: 'HF_TOKEN', model: 'HF_MODEL / HF_FAST_MODEL' };
  if (family.startsWith('openrouter')) {
    return { keyVar: 'OPENROUTER_API_KEY', model: 'OPENROUTER_MODEL / OPENROUTER_FAST_MODEL' };
  }
  return { keyVar: 'the provider API key', model: 'the configured model id' };
}

function actionHint(provider: string, failureClass: ProviderFailureClass): string {
  const env = envNames(provider);
  switch (failureClass) {
    case 'quota_exhausted':
      return `The plan budget is spent — top it up or wait for the quota window to reset. Until then this provider stays down.`;
    case 'auth_failed':
      return `Issue a new key and update ${env.keyVar} in the .env file on the server, then redeploy.`;
    case 'model_gone':
      return `The configured model id no longer exists — pick a current one and update ${env.model} in the .env file.`;
    case 'transient':
      return 'Temporary provider failure, no action needed unless it keeps repeating.';
  }
}

function renderProviderAlert(state: OutageState, now: number): string {
  const failure = state.failures[0];
  const headline = `${CLASS_EMOJI[state.failureClass]} <b>${escapeHtml(providerLabel(state.provider))} ${CLASS_HEADLINE[state.failureClass]}</b>`;
  const repeat =
    state.alertsSent > 0
      ? `\nStill broken after ${formatDuration(now - state.firstSeenAt)} — ${countOf(state.occurrences, 'failure')} so far.`
      : '';
  const reset = state.failureClass === 'quota_exhausted' ? quotaResetHint(failure?.message ?? '') : null;
  return [
    headline,
    '',
    `Provider: <code>${escapeHtml(state.provider)}</code>`,
    failure?.status ? `HTTP status: ${failure.status}` : 'HTTP status: none (network or client-side failure)',
    ...(reset
      ? [
          `Quota reset: <code>${escapeHtml(reset)}</code> <i>(provider-reported${zonedQuotaResetAt(reset) === null ? '; timezone not supplied' : ''})</i>`,
        ]
      : []),
    `Do this: ${escapeHtml(actionHint(state.provider, state.failureClass))}`,
    `A fallback response has not been confirmed by this notice.${repeat}`,
  ].join('\n');
}

function renderChainAlert(state: OutageState, now: number): string {
  const lines = state.failures.map((failure) => {
    const failureClass = classifyProviderFailure(failure);
    const status = failure.status ? `HTTP ${failure.status}` : 'no HTTP status';
    const reset = failureClass === 'quota_exhausted' ? quotaResetHint(failure.message) : null;
    const resetSuffix = reset
      ? `; reset <code>${escapeHtml(reset)}</code>${zonedQuotaResetAt(reset) === null ? ' (timezone not supplied)' : ''}`
      : '';
    return `• <code>${escapeHtml(failure.provider)}</code> — ${CLASS_HEADLINE[failureClass]} (${status})${resetSuffix}`;
  });
  const actions = chainActions(state.failures);
  const repeat =
    state.alertsSent > 0
      ? `\n\nStill down after ${formatDuration(now - state.firstSeenAt)} — ${countOf(state.occurrences, 'user request')} failed.`
      : '';
  return [
    '🚨 <b>All AI providers failed — users get no answer</b>',
    '',
    ...lines,
    '',
    'Do this:',
    ...actions.map((action) => `• ${escapeHtml(action)}`),
    repeat,
  ]
    .join('\n')
    .trimEnd();
}

function chainActions(failures: ProviderFailure[]): string[] {
  const actions: string[] = [];
  const seen = new Set<string>();
  for (const failure of failures) {
    const failureClass = classifyProviderFailure(failure);
    if (failureClass === 'transient') continue;
    const family = providerFamily(failure.provider);
    if (seen.has(family)) continue;
    seen.add(family);
    actions.push(`${providerLabel(failure.provider)}: ${actionHint(failure.provider, failureClass)}`);
  }
  if (actions.length === 0) actions.push('Every provider failed temporarily — check the provider status pages.');
  return actions;
}

function renderDigest(state: OutageState): string {
  const what = state.kind === 'chain' ? 'Every provider' : providerLabel(state.provider);
  const reason = state.kind === 'chain' ? 'complete chain failure' : CLASS_HEADLINE[state.failureClass];
  return (
    `📉 <b>${escapeHtml(what)} still failing — ${countOf(state.suppressedSinceAlert, 'more failure')}</b>\n\n` +
    `The same problem (${reason}) repeated ${countOf(state.suppressedSinceAlert, 'time')} in the last ` +
    `${formatDuration(ALERT_POLICY.digestWindowMs)}. The next full alert comes only if it is still broken later.`
  );
}

function renderRecovery(state: OutageState, now: number): string {
  const what = state.kind === 'chain' ? 'AI chain' : providerLabel(state.provider);
  const reason = state.kind === 'chain' ? 'complete chain failure' : CLASS_HEADLINE[state.failureClass];
  return (
    `✅ <b>${escapeHtml(what)} working again</b>\n\n` +
    `Was failing for ${formatDuration(now - state.firstSeenAt)} (${reason}), ` +
    `${countOf(state.occurrences, 'failure')}. No action needed unless it comes back.`
  );
}

/** Display name without the model suffix, original casing: "HF (Qwen/...)" → "HF". */
function providerLabel(provider: string): string {
  return (provider.split('(')[0] ?? provider).trim();
}

function countOf(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function formatDuration(ms: number): string {
  const minutes = Math.round(ms / MINUTE_MS);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} sec`;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
