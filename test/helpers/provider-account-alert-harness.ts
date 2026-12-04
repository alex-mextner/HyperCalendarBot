// Shared lifecycle fixture setup; tests register its hooks in their own file scope.
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import OpenAI from 'openai';
import { z } from 'zod';
import { createMeasuredStream } from '../../src/services/ai/agent/measured-stream.ts';
import { runModelRound } from '../../src/services/ai/agent/round-support.ts';
import { createClaudeClient } from '../../src/services/ai/claude-client-pool.ts';
import { resetModelRegistry } from '../../src/services/ai/model-registry.ts';
import {
  configureProviderCircuit,
  flushProviderCircuitNotices,
  providerCircuitClock,
  resetProviderCircuit,
} from '../../src/services/ai/provider-circuit.ts';
import { resetEligibility } from '../../src/services/ai/provider-eligibility.ts';
import { incidentFactSchema, type ProviderIncidentFact } from '../../src/services/ai/provider-incident-types.ts';
import { AgentRequestMetrics } from '../../src/services/ai/request-metrics.ts';
import { aiStreamRound, providerClients } from '../../src/services/ai/streaming.ts';
import { createToolExposure } from '../../src/services/ai/tool-exposure.ts';
import { getToolDefinitions } from '../../src/services/ai/tools.ts';
import { initProviderAlerts, resetProviderAlertState } from '../../src/utils/ai-provider-alert.ts';
import { jsonCodec } from '../../src/utils/json-codec.ts';
import { agentContext } from '../services/ai/context-fixtures.ts';

export function completion(text = 'answer from backup'): Response {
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

export function apiFailure(status = 402, message = 'credit balance is too low'): Response {
  return Response.json({ error: { message, type: 'billing_error' } }, { status });
}
export function sdkFailure(status = 402, message = 'credit balance is too low') {
  return new OpenAI.APIError(status, { error: { message } }, message, new Headers());
}
export function ask(signal?: AbortSignal, fast = false) {
  return aiStreamRound({
    messages: [{ role: 'user', content: 'synthetic request' }],
    maxTokens: 100,
    signal,
    fast,
    userId: 42,
  });
}
export function claude(
  strategy: (slot: number, init?: RequestInit) => Response | Promise<Response>,
  transport: 'openai' | 'native' = 'openai',
  tokens: readonly (string | undefined)[] = ['synthetic-primary', 'synthetic-secondary'],
): void {
  process.env.AI_CLAUDE_TRANSPORT = transport;
  const client = createClaudeClient(
    tokens,
    {
      baseURL: 'https://api.anthropic.com/v1/',
      fetch: async (_url, init) => {
        const headers = new Headers(init?.headers);
        const first =
          headers.get('authorization') === 'Bearer synthetic-primary' ||
          headers.get('x-api-key') === 'synthetic-primary';
        return strategy(first ? 1 : 2, init);
      },
    },
    transport,
    [process.env.CLAUDE_ACCOUNT_EMAIL, process.env.CLAUDE_ACCOUNT_EMAIL2],
  );
  providerClients.claude = () => client;
}
const schemaContentPart = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('refusal'), refusal: z.string() }),
  z.object({
    type: z.literal('image_url'),
    image_url: z.object({ url: z.string(), detail: z.enum(['auto', 'low', 'high']).optional() }),
  }),
  z.object({
    type: z.literal('input_audio'),
    input_audio: z.object({ data: z.string(), format: z.enum(['wav', 'mp3']) }),
  }),
  z.object({
    type: z.literal('file'),
    file: z.object({
      file_data: z.string().optional(),
      file_id: z.string().optional(),
      filename: z.string().optional(),
    }),
  }),
]);
const schemaRequestCodec = jsonCodec(
  z.object({
    messages: z.array(
      z.object({
        content: z
          .union([z.string(), z.array(schemaContentPart)])
          .nullable()
          .optional(),
      }),
    ),
    tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
  }),
);
export function schemaRequest(init?: RequestInit) {
  const request = schemaRequestCodec.parse(String(init?.body));
  return {
    recovered: request.tools?.some((tool) => tool.function.name === 'search_events') === true,
    otherRequest: request.messages.some((message) => message.content === 'other request'),
  };
}
export function runMeasuredSchemaRecovery(
  controller = new AbortController(),
  exposure = createToolExposure(getToolDefinitions('text')),
) {
  const metrics = new AgentRequestMetrics();
  return runModelRound({
    ctx: agentContext(),
    stream: createMeasuredStream(
      {
        streamImpl: aiStreamRound,
        requestSignal: controller.signal,
        requestMetrics: metrics,
        requestId: metrics.requestId,
      },
      'agent',
    ),
    messages: [{ role: 'user', content: 'owned request' }],
    callbacks: {},
    exposure,
    signal: () => controller.signal,
  });
}

const noticeFactsCodec = jsonCodec(z.array(incidentFactSchema));

interface ProviderNoticeState {
  delivery_state: string;
  facts_json: string;
  outcome_json: string | null;
  attempts: number;
  retry_after: number;
}

export function createProviderAccountAlertHarness() {
  const savedEnv = { ...process.env };
  const realClients = { ...providerClients };
  const messages: string[] = [];
  let directory: string;
  let clock: number;
  const savedFetch = globalThis.fetch;
  const statePath = () => join(directory, 'provider.sqlite');

  function beforeTest(): void {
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
    for (const key of [
      'CLAUDE_ACCOUNT_EMAIL',
      'CLAUDE_ACCOUNT_EMAIL2',
      'ZAI_ACCOUNT_EMAIL',
      'HF_ACCOUNT_EMAIL',
      'OPENROUTER_ACCOUNT_EMAIL',
    ])
      delete process.env[key];
    messages.length = 0;
    clock = Date.now();
    providerCircuitClock.now = () => clock;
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
  }

  async function afterTest(): Promise<void> {
    await flushProviderCircuitNotices();
    resetProviderCircuit();
    providerCircuitClock.now = () => Date.now();
    globalThis.fetch = savedFetch;
    resetProviderAlertState();
    resetEligibility();
    resetModelRegistry();
    Object.assign(providerClients, realClients);
    process.env = { ...savedEnv };
    rmSync(directory, { recursive: true, force: true });
  }

  function noticeStates(): ProviderNoticeState[] {
    const db = new Database(statePath(), { readonly: true });
    try {
      return db
        .query<ProviderNoticeState, []>(
          'SELECT delivery_state, facts_json, outcome_json, attempts, retry_after FROM provider_incident_notice ORDER BY started_at',
        )
        .all();
    } finally {
      db.close();
    }
  }

  function noticeFacts(): ProviderIncidentFact[] {
    return noticeFactsCodec.parse(noticeStates()[0]?.facts_json ?? '[]');
  }
  function firstNoticeFact(): ProviderIncidentFact {
    const fact = noticeFacts()[0];
    if (!fact) throw new Error('fixture notice fact missing');
    return fact;
  }

  function telegramTransport(handler: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>): void {
    globalThis.fetch = Object.assign(handler, { preconnect: savedFetch.preconnect });
  }

  return {
    beforeTest,
    afterTest,
    messages,
    statePath,
    noticeStates,
    noticeFacts,
    firstNoticeFact,
    telegramTransport,
    get clock(): number {
      return clock;
    },
    set clock(value: number) {
      clock = value;
    },
  };
}

export function nativeReply(): Response {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'synthetic',
        type: 'message',
        role: 'assistant',
        model: 'claude-alert-test',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'native answer' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
