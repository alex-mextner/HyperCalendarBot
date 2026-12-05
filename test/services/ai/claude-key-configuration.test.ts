import { afterEach, beforeEach, expect, test } from 'bun:test';
import OpenAI from 'openai';
import { loadConfig } from '../../../src/config/env.ts';
import { withClaudeCredentials } from '../../../src/services/ai/claude-client-pool.ts';
import { claudeClient, resetClients } from '../../../src/services/ai/clients.ts';
import { buildFastChain, buildRoleChain, buildSmartChain } from '../../../src/services/ai/streaming/chains.ts';

const originalEnv = { ...process.env };
beforeEach(() => {
  resetClients();
  process.env = {
    BOT_TOKEN: 'synthetic',
    REDIS_URL: 'redis://localhost:6379',
    ZAI_API_KEY: 'synthetic',
    ZAI_BASE_URL: 'https://zai.example/v1',
    ZAI_MODEL: 'glm-test',
    ZAI_FAST_MODEL: 'glm-fast-test',
    HF_TOKEN: 'synthetic',
    HF_BASE_URL: 'https://hf.example/v1',
    HF_MODEL: 'hf-main',
    HF_FAST_MODEL: 'hf-fast',
    CLAUDE_API_TOKEN2: ' backup ',
    CLAUDE_MODEL: 'claude-synthetic',
    CLAUDE_FAST_MODEL: 'claude-fast-synthetic',
    AI_SMART_CHAIN: 'claude',
    AI_FAST_CHAIN: 'claude',
  };
});
afterEach(() => {
  process.env = { ...originalEnv };
  resetClients();
});

test('a configured backup alone enables the same Claude models in smart, fast and role chains', () => {
  const cfg = loadConfig();
  expect(claudeClient().apiKey).toBe('backup');
  expect(buildSmartChain(cfg).map((slot) => [slot.provider, slot.configuredModel])).toEqual([
    ['claude', 'claude-synthetic'],
  ]);
  expect(buildFastChain(cfg).map((slot) => [slot.provider, slot.configuredModel])).toEqual([
    ['claude', 'claude-fast-synthetic'],
  ]);
  cfg.AI_ROLE_CHAINS.planner = [{ provider: 'claude' }];
  expect(buildRoleChain('planner', cfg).map((slot) => [slot.provider, slot.configuredModel])).toEqual([
    ['claude', 'claude-synthetic'],
  ]);
});

test('rotating or adding the backup invalidates a previously exhausted durable circuit', () => {
  process.env.CLAUDE_API_TOKEN = 'primary';
  delete process.env.CLAUDE_API_TOKEN2;
  const before = buildSmartChain(loadConfig())[0]?.circuitKey;
  process.env.CLAUDE_API_TOKEN2 = 'backup';
  const added = buildSmartChain(loadConfig())[0]?.circuitKey;
  process.env.CLAUDE_API_TOKEN2 = 'replacement';
  const rotated = buildSmartChain(loadConfig())[0]?.circuitKey;
  expect(before).toBeTruthy();
  expect(added).not.toBe(before);
  expect(rotated).not.toBe(added);
});

test('fallback 2 alone enables Claude and changes durable circuit identity when added', () => {
  delete process.env.CLAUDE_API_TOKEN;
  delete process.env.CLAUDE_API_TOKEN2;
  process.env.CLAUDE_API_TOKEN3 = ' third ';
  expect(claudeClient().apiKey).toBe('third');
  const cfg = loadConfig();
  expect(cfg.CLAUDE_API_TOKEN3).toBe(' third ');
  expect(buildSmartChain(cfg)[0]?.provider).toBe('claude');
  expect(buildFastChain(cfg)[0]?.provider).toBe('claude');
  cfg.AI_ROLE_CHAINS.executor = [{ provider: 'claude' }];
  expect(buildRoleChain('executor', cfg)[0]?.provider).toBe('claude');
  process.env.CLAUDE_API_TOKEN = 'primary';
  process.env.CLAUDE_API_TOKEN2 = 'backup';
  const withThird = buildSmartChain(loadConfig())[0]?.circuitKey;
  process.env.CLAUDE_API_TOKEN3 = 'replacement-third';
  expect(buildSmartChain(loadConfig())[0]?.circuitKey).not.toBe(withThird);
  delete process.env.CLAUDE_API_TOKEN3;
  expect(buildSmartChain(loadConfig())[0]?.circuitKey).not.toBe(withThird);
});

test('rotates to fallback 2 after both preceding credentials are rejected', async () => {
  process.env.CLAUDE_API_TOKEN = 'primary';
  process.env.CLAUDE_API_TOKEN2 = 'secondary';
  process.env.CLAUDE_API_TOKEN3 = 'third';
  const attempts: (string | null)[] = [];
  const result = await withClaudeCredentials(
    claudeClient(),
    async (client) => {
      attempts.push(client.apiKey);
      if (attempts.length < 3) {
        throw OpenAI.APIError.generate(401, { error: { message: 'synthetic rejection' } }, undefined, new Headers());
      }
      return 'ok';
    },
    { timeoutMs: 1000 },
  );
  expect(result).toBe('ok');
  expect(attempts).toEqual(['primary', 'secondary', 'third']);
});

test('adding fallback 2 preserves the primary header budget and availability', async () => {
  process.env.CLAUDE_API_TOKEN = 'primary';
  process.env.CLAUDE_API_TOKEN2 = 'secondary';
  process.env.CLAUDE_API_TOKEN3 = 'third';
  const client = claudeClient();
  const attempts: (string | null)[] = [];
  const result = await withClaudeCredentials(
    client,
    async (credential) => {
      attempts.push(credential.apiKey);
      if (credential.apiKey === 'primary') await Bun.sleep(1600);
      return credential.apiKey;
    },
    { timeoutMs: 4000 },
  );
  expect(result).toBe('primary');
  expect(attempts).toEqual(['primary']);
  expect(await withClaudeCredentials(client, async (credential) => credential.apiKey, { timeoutMs: 1000 })).toBe(
    'primary',
  );
});
