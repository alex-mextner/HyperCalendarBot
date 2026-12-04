import { type Lang, t } from '../config/constants/messages/index.ts';
import type { ProviderAccountRef } from '../services/ai/provider-account.ts';
import type {
  ProviderAccountNotice,
  ProviderIncidentAttempt,
  ProviderIncidentFact,
} from '../services/ai/provider-incident-types.ts';
import { boundedQuotaResetHint, zonedQuotaResetAt } from './quota-reset.ts';
import { escapeHtml } from './telegram.ts';

const PROVIDERS = { claude: 'Claude', zai: 'z.ai', hf: 'Hugging Face', openrouter: 'OpenRouter' } as const;
const at = (value: number): string => new Date(value).toISOString();
type NoticeLayout = 'full' | 'compact' | 'minimal';
interface NoticeContext {
  m: ReturnType<typeof t>['provider_notice'];
  compact: boolean;
  minimal: boolean;
}
type FactGroups = Map<string, ProviderIncidentFact[]>;

function accountIdentity(ref: ProviderAccountRef, { m, compact }: NoticeContext): string {
  return (
    PROVIDERS[ref.provider] +
    ' · ' +
    m.account +
    ' #' +
    ref.credentialSlot +
    (!compact && ref.email ? ` (${escapeHtml(ref.email)})` : '')
  );
}

function routeIdentity(ref: ProviderAccountRef, { m, compact, minimal }: NoticeContext): string {
  const maxHost = minimal ? 32 : 80;
  const hostname =
    compact && ref.endpointHost && ref.endpointHost.length > maxHost
      ? `…${ref.endpointHost.slice(-(maxHost - 1))}`
      : ref.endpointHost;
  const endpoint =
    ref.endpointHost === 'api.anthropic.com' ? 'Anthropic API' : hostname ? escapeHtml(hostname) : m.configuredEndpoint;
  const protocol = ref.route === 'anthropic_native' ? m.native : minimal ? m.compatibleCompact : m.compatible;
  const endpointKind = ref.route === 'zai_coding' ? ' · Coding API' : '';
  return `${endpoint} · ${protocol}${minimal ? '' : ` · ${m.apiKey}`}${endpointKind}`;
}

function fullIdentity(ref: ProviderAccountRef, model: string, chain: string, context: NoticeContext): string {
  const { m } = context;
  return (
    accountIdentity(ref, context) +
    '; ' +
    m.model +
    ': <code>' +
    escapeHtml(model) +
    '</code>; ' +
    m.route +
    ': ' +
    routeIdentity(ref, context) +
    '; ' +
    m.chain +
    ': ' +
    escapeHtml(chain)
  );
}

function minimalIdentity(
  ref: ProviderAccountRef,
  model: string,
  notice: ProviderAccountNotice,
  context: NoticeContext,
): string {
  const routeShown = notice.facts.some(
    (fact) =>
      fact.account.provider === ref.provider &&
      fact.account.route === ref.route &&
      fact.account.endpointHost === ref.endpointHost,
  );
  return `${accountIdentity(ref, context)}; ${escapeHtml(model)}${routeShown ? '' : `; ${routeIdentity(ref, context)}`}`;
}

function outcomeIdentity(
  ref: ProviderAccountRef,
  model: string,
  chain: string,
  notice: ProviderAccountNotice,
  context: NoticeContext,
): string {
  return context.minimal ? minimalIdentity(ref, model, notice, context) : fullIdentity(ref, model, chain, context);
}

function factHeadline(fact: ProviderIncidentFact, { m, minimal }: NoticeContext): string {
  const reason =
    fact.failureClass === 'quota_exhausted' ? (minimal ? m.quotaCompact : m.quota) : minimal ? m.authCompact : m.auth;
  return minimal
    ? `${escapeHtml(fact.model)} — ${reason}.`
    : m.model +
        ': <code>' +
        escapeHtml(fact.model) +
        '</code> — ' +
        reason +
        '; HTTP ' +
        (fact.status ?? 'unknown') +
        '; ' +
        m.chain +
        ': ' +
        escapeHtml(fact.chain) +
        '.';
}

function quotaResetLine(fact: ProviderIncidentFact, { m, compact, minimal }: NoticeContext): string {
  const resetHint = boundedQuotaResetHint(fact.resetHint);
  if (!resetHint) return compact ? m.resetUnknownCompact : m.resetUnknown;
  const label = minimal ? m.resetTiny : compact ? m.resetCompact : m.reset;
  const zone = minimal ? m.zoneUnknownTiny : compact ? m.zoneUnknownCompact : m.zoneUnknown;
  return (
    label +
    ': ' +
    (minimal ? escapeHtml(resetHint) : `<code>${escapeHtml(resetHint)}</code>`) +
    (zonedQuotaResetAt(resetHint) === null ? ` (${zone})` : '') +
    '.'
  );
}

function appendFactLines(lines: string[], fact: ProviderIncidentFact, context: NoticeContext): void {
  const { m, compact, minimal } = context;
  lines.push(factHeadline(fact, context));
  if (fact.failureClass === 'quota_exhausted') lines.push(quotaResetLine(fact, context));
  if (!minimal)
    lines.push(
      fact.retryAtMs === null
        ? m.retryUnknown
        : `${compact ? m.retryCompact : m.retry}: <code>${at(fact.retryAtMs)}</code> (UTC).`,
    );
}

function groupFactsByRoute(facts: ProviderIncidentFact[]): Map<string, FactGroups> {
  const routes = new Map<string, FactGroups>();
  for (const fact of facts) {
    const key = [fact.account.provider, fact.account.route, fact.account.endpointHost].join('|');
    const accounts = routes.get(key) ?? new Map<string, ProviderIncidentFact[]>();
    const group = accounts.get(fact.account.key) ?? [];
    group.push(fact);
    accounts.set(fact.account.key, group);
    routes.set(key, accounts);
  }
  return routes;
}

function groupFactsByAccountRoute(facts: ProviderIncidentFact[]): FactGroups {
  const groups: FactGroups = new Map();
  for (const fact of facts) {
    const key = [fact.account.key, fact.account.route, fact.account.endpointHost].join('|');
    const group = groups.get(key) ?? [];
    group.push(fact);
    groups.set(key, group);
  }
  return groups;
}

function appendMinimalRoute(lines: string[], accounts: FactGroups, context: NoticeContext): void {
  let firstRoute = true;
  for (const facts of accounts.values()) {
    const first = facts[0];
    if (!first) continue;
    if (firstRoute)
      lines.push('', `<b>${PROVIDERS[first.account.provider]}</b> · ${routeIdentity(first.account, context)}`);
    firstRoute = false;
    lines.push(`${context.m.account} #${first.account.credentialSlot}`);
    for (const fact of facts) appendFactLines(lines, fact, context);
  }
}

function appendCompactFacts(lines: string[], groups: FactGroups, context: NoticeContext): void {
  for (const facts of groups.values()) {
    const first = facts[0];
    if (!first) continue;
    lines.push('', `<b>${accountIdentity(first.account, context)}</b> · ${routeIdentity(first.account, context)}`);
    for (const fact of facts) appendFactLines(lines, fact, context);
  }
}

function appendNoticeFacts(lines: string[], facts: ProviderIncidentFact[], context: NoticeContext): void {
  if (context.minimal) {
    for (const accounts of groupFactsByRoute(facts).values()) appendMinimalRoute(lines, accounts, context);
  } else if (context.compact) {
    appendCompactFacts(lines, groupFactsByAccountRoute(facts), context);
  } else {
    for (const fact of facts) {
      lines.push(
        '',
        `<b>${accountIdentity(fact.account, context)}</b>; ${context.m.route}: ${routeIdentity(fact.account, context)}`,
      );
      appendFactLines(lines, fact, context);
    }
  }
}

function outcomeSummary(notice: ProviderAccountNotice, context: NoticeContext): string {
  const { m, minimal } = context;
  const { outcome } = notice;
  if (outcome.kind === 'answered')
    return `${m.answered} ${outcomeIdentity(outcome.account, outcome.model, outcome.chain, notice, context)}.`;
  if (outcome.kind === 'exhausted') return minimal ? m.exhaustedCompact : m.exhausted;
  return m[outcome.reason];
}

function lastAttemptLine(last: ProviderIncidentAttempt, notice: ProviderAccountNotice, context: NoticeContext): string {
  const { m, minimal } = context;
  const state =
    last.state === 'blocked' ? m.attemptBlocked : last.state === 'failed' ? m.attemptFailed : m.attemptUnconfirmed;
  return (
    (minimal ? m.lastAttemptCompact : m.lastAttempt) +
    ': ' +
    outcomeIdentity(last.account, last.model, last.chain, notice, context) +
    (minimal && last.state === 'failed' ? '' : ` — ${state}`) +
    (minimal || last.status === null ? '' : ` (HTTP ${last.status})`) +
    '.'
  );
}

function appendOutcomeLines(lines: string[], notice: ProviderAccountNotice, context: NoticeContext): void {
  const { m, compact, minimal } = context;
  const { outcome } = notice;
  lines.push('', outcomeSummary(notice, context));
  if (outcome.kind !== 'answered' && outcome.lastAttempt) {
    lines.push(lastAttemptLine(outcome.lastAttempt, notice, context));
  }
  lines.push(
    minimal
      ? `${m.observed}: ${at(outcome.observedAtMs)} · ${escapeHtml(outcome.chain)}`
      : `${m.observed}: <code>${at(outcome.observedAtMs)}</code> (UTC); ${m.chain}: ${escapeHtml(outcome.chain)}.`,
  );
  if (minimal) lines.push(m.scopeMinimal);
  else
    lines.push(compact ? m.scopeShort : m.scope, notice.facts.length ? (compact ? m.onceShort : m.once) : m.chainOnce);
}

function renderNotice(notice: ProviderAccountNotice, lang: Lang, layout: NoticeLayout): string {
  const context: NoticeContext = {
    m: t(lang).provider_notice,
    compact: layout !== 'full',
    minimal: layout === 'minimal',
  };
  const lines: string[] = [notice.facts.length ? context.m.title : context.m.chainTitle];
  appendNoticeFacts(lines, notice.facts, context);
  appendOutcomeLines(lines, notice, context);
  return lines.join('\n');
}

/** Grouping preserves multiple restrictions on one credential. Mandatory identities/outcome survive compacting. */
export function renderProviderAccountNotice(notice: ProviderAccountNotice, lang: Lang): string {
  const full = renderNotice(notice, lang, 'full');
  if (full.length <= 3900) return full;
  const compact = renderNotice(notice, lang, 'compact');
  if (compact.length <= 4096) return compact;
  // Local retry timing and repeated per-fact chain labels yield to identities, provider resets and the actual outcome.
  const minimal = renderNotice(notice, lang, 'minimal');
  if (minimal.length > 4096) throw new RangeError('Provider notice exceeds the Telegram text limit');
  return minimal;
}
