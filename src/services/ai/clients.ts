// src/services/ai/clients.ts
// OpenAI SDK clients for all AI providers (z.ai, HuggingFace Router, Claude, OpenRouter).
// Claude uses the SDK HTTP/SSE primitives for native Messages; other providers use chat completions.
// Keys come from env via loadConfig(); Claude has a fixed public endpoint.

import OpenAI from 'openai';
import { loadConfig } from '../../config/env.ts';
import { createClaudeClient } from './claude-client-pool.ts';
import {
  configuredProviderAccount,
  configuredProviderCredentials,
  registerProviderAccount,
} from './provider-account.ts';

const ZAI_TIMEOUT_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 60_000;

let zai: OpenAI | null = null;
let hf: OpenAI | null = null;
let claude: OpenAI | null = null;
let openrouter: OpenAI | null = null;

export function zaiClient(): OpenAI {
  if (!zai) {
    const cfg = loadConfig();
    zai = new OpenAI({
      apiKey: cfg.ZAI_API_KEY,
      baseURL: cfg.ZAI_BASE_URL,
      timeout: ZAI_TIMEOUT_MS,
      maxRetries: 0,
    });
    const account = configuredProviderAccount(cfg, 'zai');
    if (account) registerProviderAccount(zai, account, configuredProviderCredentials(cfg));
  }
  return zai;
}

export function hfClient(): OpenAI {
  if (!hf) {
    const cfg = loadConfig();
    hf = new OpenAI({
      apiKey: cfg.HF_TOKEN,
      baseURL: cfg.HF_BASE_URL,
      timeout: DEFAULT_TIMEOUT_MS,
      maxRetries: 0,
    });
    const account = configuredProviderAccount(cfg, 'hf');
    if (account) registerProviderAccount(hf, account, configuredProviderCredentials(cfg));
  }
  return hf;
}

export function openrouterClient(): OpenAI {
  if (!openrouter) {
    const cfg = loadConfig();
    openrouter = new OpenAI({
      apiKey: cfg.OPENROUTER_API_KEY!,
      baseURL: cfg.OPENROUTER_BASE_URL,
      timeout: DEFAULT_TIMEOUT_MS,
      maxRetries: 0,
    });
    const account = configuredProviderAccount(cfg, 'openrouter');
    if (account) registerProviderAccount(openrouter, account, configuredProviderCredentials(cfg));
  }
  return openrouter;
}

/**
 * Native Messages use the selected credential through the same SDK and credential pool.
 * `GET /v1/models` (live-model discovery) also requires `anthropic-version`.
 */
export function claudeClient(): OpenAI {
  if (!claude) {
    const cfg = loadConfig();
    claude = createClaudeClient(
      [cfg.CLAUDE_API_TOKEN, cfg.CLAUDE_API_TOKEN2],
      {
        baseURL: 'https://api.anthropic.com/v1/',
        defaultHeaders: { 'anthropic-version': '2023-06-01' },
        timeout: DEFAULT_TIMEOUT_MS,
        maxRetries: 0,
      },
      cfg.AI_CLAUDE_TRANSPORT ?? 'native',
      [cfg.CLAUDE_ACCOUNT_EMAIL, cfg.CLAUDE_ACCOUNT_EMAIL2],
      configuredProviderCredentials(cfg),
    );
  }
  return claude;
}

/** Reset all client singletons. For tests only. */
export function resetClients(): void {
  zai = null;
  hf = null;
  claude = null;
  openrouter = null;
}
