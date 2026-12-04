// Safe account metadata travels with the SDK client that actually made the request.
// The private digest is a durable identity, never an administrator-facing key fragment.
import { createHash } from 'node:crypto';
import type OpenAI from 'openai';
import { z } from 'zod';
import type { EnvConfig } from '../../config/env.ts';
import { PROVIDER_IDS, type ProviderId } from './provider-ids.ts';

export const providerAccountSchema = z.object({
  key: z.string(),
  provider: z.enum(PROVIDER_IDS),
  route: z.enum([
    'anthropic_native',
    'anthropic_compatible',
    'zai_coding',
    'zai_compatible',
    'hf_router',
    'openrouter',
  ]),
  endpointHost: z.string().nullable(),
  credentialSlot: z.number().int().positive(),
  email: z.string().nullable(),
});
export type ProviderAccountRef = z.infer<typeof providerAccountSchema>;
export interface ProviderAccountAttempt {
  account: ProviderAccountRef;
  model: string;
  startedAtMs: number;
}
export interface ProviderAccountFailure extends ProviderAccountAttempt {
  error: unknown;
  /** Exact eligibility time set by an inner credential pool, when there is one. */
  retryAtMs?: number;
}

let lastAttemptAtMs = 0;
/** Order same-millisecond attempts in this process; persisted comparisons reject older completed requests. */
export function providerAccountAttemptAtMs(): number {
  lastAttemptAtMs = Math.max(Date.now(), lastAttemptAtMs + 0.001);
  return lastAttemptAtMs;
}

const clientAccounts = new WeakMap<OpenAI, ProviderAccountRef>();
const clientRedactions = new WeakMap<OpenAI, readonly (string | undefined)[]>();
export function registerProviderAccount(
  client: OpenAI,
  account: ProviderAccountRef,
  credentials: readonly (string | undefined)[] = [],
): void {
  clientAccounts.set(client, account);
  clientRedactions.set(client, [client.apiKey, ...credentials]);
}
export function diagnosticClientModel(client: OpenAI, model: string): string {
  return diagnosticModel(model, clientRedactions.get(client) ?? [client.apiKey]);
}
export function configuredProviderCredentials(cfg: EnvConfig): readonly (string | undefined)[] {
  return [cfg.ZAI_API_KEY, cfg.HF_TOKEN, cfg.CLAUDE_API_TOKEN, cfg.CLAUDE_API_TOKEN2, cfg.OPENROUTER_API_KEY];
}
export function providerAccountOf(client: OpenAI): ProviderAccountRef | undefined {
  return clientAccounts.get(client);
}

function containsCredential(value: string, credentials: readonly (string | undefined)[]): boolean {
  return credentials.some((key) => !!key?.trim() && value.toLowerCase().includes(key.trim().toLowerCase()));
}
/** Metadata is explicitly configured; no email or account identity is inferred from a token. */
function accountEmail(value: string | undefined, credentials: readonly (string | undefined)[]): string | null {
  const email = value?.trim();
  if (!email || email.length > 254 || containsCredential(email, credentials)) return null;
  if (/sk[-_]|hf_|bearer|api[ _-]?key/i.test(email)) return null;
  return z.email().safeParse(email).success ? email : null;
}
function endpointHost(baseUrl: string, credentials: readonly (string | undefined)[]): string | null {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host.length <= 253 && /^[a-z0-9.-]+$/.test(host) && !containsCredential(host, credentials) ? host : null;
  } catch {
    return null;
  }
}
/** Model ids are constrained metadata, not arbitrary configuration labels or provider error bodies. */
export function diagnosticModel(model: string, credentials: readonly (string | undefined)[] = []): string {
  return /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,159}$/.test(model) &&
    !/^(?:sk[-_]|hf_)/i.test(model) &&
    !containsCredential(model, credentials)
    ? model
    : 'unknown';
}
export function createProviderAccount(
  provider: ProviderId,
  apiKey: string,
  baseUrl: string,
  credentialSlot: number,
  email?: string,
  transport: 'native' | 'openai' = 'openai',
  otherCredentials: readonly (string | undefined)[] = [],
): ProviderAccountRef {
  const credentials = [apiKey, ...otherCredentials];
  // codeql[js/insufficient-password-hash] The random API credential is a high-entropy identity, not a password.
  const key = createHash('sha256').update([provider, apiKey.trim()].join('\0')).digest('hex');
  const route =
    provider === 'claude'
      ? transport === 'native'
        ? 'anthropic_native'
        : 'anthropic_compatible'
      : provider === 'zai'
        ? baseUrl.includes('/coding/')
          ? 'zai_coding'
          : 'zai_compatible'
        : provider === 'hf'
          ? 'hf_router'
          : 'openrouter';
  return {
    key: `${provider}:${key}`,
    provider,
    route,
    endpointHost: endpointHost(baseUrl, credentials),
    credentialSlot,
    email: accountEmail(email, credentials),
  };
}

/** Also supports the existing injected-client seam. Real clients override it with their own attached metadata. */
export function configuredProviderAccount(cfg: EnvConfig, provider: ProviderId): ProviderAccountRef | undefined {
  const credentials = configuredProviderCredentials(cfg);
  switch (provider) {
    case 'zai':
      return createProviderAccount(
        provider,
        cfg.ZAI_API_KEY,
        cfg.ZAI_BASE_URL,
        1,
        cfg.ZAI_ACCOUNT_EMAIL,
        'openai',
        credentials,
      );
    case 'hf':
      return createProviderAccount(
        provider,
        cfg.HF_TOKEN,
        cfg.HF_BASE_URL,
        1,
        cfg.HF_ACCOUNT_EMAIL,
        'openai',
        credentials,
      );
    case 'openrouter':
      return cfg.OPENROUTER_API_KEY
        ? createProviderAccount(
            provider,
            cfg.OPENROUTER_API_KEY,
            cfg.OPENROUTER_BASE_URL,
            1,
            cfg.OPENROUTER_ACCOUNT_EMAIL,
            'openai',
            credentials,
          )
        : undefined;
    case 'claude': {
      const primary = cfg.CLAUDE_API_TOKEN?.trim();
      const token = primary || cfg.CLAUDE_API_TOKEN2?.trim();
      return token
        ? createProviderAccount(
            provider,
            token,
            'https://api.anthropic.com/v1/',
            primary ? 1 : 2,
            primary ? cfg.CLAUDE_ACCOUNT_EMAIL : cfg.CLAUDE_ACCOUNT_EMAIL2,
            cfg.AI_CLAUDE_TRANSPORT ?? 'native',
            credentials,
          )
        : undefined;
    }
  }
}

/** Dependencies include cooled credentials that the pool can skip, without claiming they were attempted. */
export function configuredProviderAccounts(cfg: EnvConfig, provider: ProviderId): ProviderAccountRef[] {
  const first = configuredProviderAccount(cfg, provider);
  const accounts = first ? [first] : [];
  const secondary = provider === 'claude' ? cfg.CLAUDE_API_TOKEN2?.trim() : undefined;
  if (secondary) {
    const account = createProviderAccount(
      'claude',
      secondary,
      'https://api.anthropic.com/v1/',
      2,
      cfg.CLAUDE_ACCOUNT_EMAIL2,
      cfg.AI_CLAUDE_TRANSPORT ?? 'native',
      configuredProviderCredentials(cfg),
    );
    if (!accounts.some((entry) => entry.key === account.key)) accounts.push(account);
  }
  return accounts;
}
