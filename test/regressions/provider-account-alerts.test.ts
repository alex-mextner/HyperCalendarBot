import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import OpenAI from 'openai';
import { createClaudeClient } from '../../src/services/ai/claude-client-pool.ts';
import { resetModelRegistry } from '../../src/services/ai/model-registry.ts';
import {
  configureProviderCircuit,
  flushProviderCircuitNotices,
  resetProviderCircuit,
} from '../../src/services/ai/provider-circuit.ts';
import { resetEligibility } from '../../src/services/ai/provider-eligibility.ts';
import { aiStreamRound, providerClients } from '../../src/services/ai/streaming.ts';
import { initProviderAlerts, resetProviderAlertState } from '../../src/utils/ai-provider-alert.ts';

const savedEnv = { ...process.env };
const realClients = { ...providerClients };
const messages: string[] = [];
let directory: string;

function completion(text = 'answer from backup'): Response {
  const chunk = {
    id: 'synthetic',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'claude-alert-test',
    choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
}

beforeEach(() => {
  Object.assign(process.env, {
    BOT_TOKEN: 'synthetic-bot',
    REDIS_URL: 'redis://localhost:6379',
    ZAI_API_KEY: 'synthetic-zai',
    ZAI_BASE_URL: 'https://api.z.ai/api/coding/paas/v4',
    ZAI_MODEL: 'glm-alert-test',
    ZAI_FAST_MODEL: 'glm-alert-fast',
    HF_TOKEN: 'synthetic-hf',
    HF_BASE_URL: 'https://router.huggingface.co/v1',
    HF_MODEL: 'hf-alert-test',
    HF_FAST_MODEL: 'hf-alert-fast',
    CLAUDE_API_TOKEN: 'synthetic-primary',
    CLAUDE_API_TOKEN2: 'synthetic-secondary',
    CLAUDE_MODEL: 'claude-alert-test',
    CLAUDE_FAST_MODEL: 'claude-alert-fast',
    AI_CLAUDE_TRANSPORT: 'openai',
    AI_SMART_CHAIN: 'claude,hf',
    AI_FAST_CHAIN: 'claude,hf',
    AI_ROUTING: 'legacy',
  });
  delete process.env.OPENROUTER_API_KEY;
  messages.length = 0;
  directory = mkdtempSync(join(tmpdir(), 'provider-account-alert-'));
  resetEligibility();
  resetModelRegistry();
  configureProviderCircuit(join(directory, 'provider.sqlite'));
  initProviderAlerts({
    botToken: 'synthetic-bot',
    adminId: 1,
    send: (html) => {
      messages.push(html);
    },
  });
  providerClients.hf = () =>
    new OpenAI({ apiKey: 'synthetic-hf', maxRetries: 0, fetch: async () => completion('HF answer') });
});

afterEach(async () => {
  await flushProviderCircuitNotices();
  resetProviderCircuit();
  resetProviderAlertState();
  resetEligibility();
  resetModelRegistry();
  Object.assign(providerClients, realClients);
  process.env = { ...savedEnv };
  rmSync(directory, { recursive: true, force: true });
});

test('one notice identifies exhausted Claude key #1 and the key #2 that actually answered', async () => {
  const attempted: number[] = [];
  const client = createClaudeClient(
    ['synthetic-primary', 'synthetic-secondary'],
    {
      baseURL: 'https://api.anthropic.com/v1/',
      fetch: async (_url, init) => {
        const primary = new Headers(init?.headers).get('authorization') === 'Bearer synthetic-primary';
        attempted.push(primary ? 1 : 2);
        return primary
          ? Response.json({ error: { message: 'credit balance is too low', type: 'billing_error' } }, { status: 402 })
          : completion();
      },
    },
    'openai',
  );
  providerClients.claude = () => client;
  const result = await aiStreamRound({ messages: [{ role: 'user', content: 'synthetic request' }], maxTokens: 100 });
  await flushProviderCircuitNotices();
  expect(result.text).toBe('answer from backup');
  expect(attempted).toEqual([1, 2]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('Claude');
  expect(messages[0]).toContain('Anthropic API');
  expect(messages[0]).toContain('claude-alert-test');
  expect(messages[0]).toContain('#1');
  expect(messages[0]).toContain('#2');
  expect(messages[0]).toContain('ответ получен');
  expect(messages[0]).not.toContain('synthetic-primary');
  expect(messages[0]).not.toContain('synthetic-secondary');
});
