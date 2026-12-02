import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { migrations } from '../../src/database/migrations.ts';
import { type AiUsageEvent, AiUsageRepository } from '../../src/database/repositories/ai-usage.repository.ts';
import { runMigrations } from '../../src/database/schema.ts';
import { jsonCodec } from '../../src/utils/json-codec.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function event(overrides: Partial<AiUsageEvent> = {}): AiUsageEvent {
  return {
    at: Date.now() - DAY_MS,
    provider: 'zai',
    model: 'glm-5.1',
    chain: 'smart',
    purpose: 'agent',
    outcome: 'ok',
    errorClass: null,
    httpStatus: null,
    skipReason: null,
    durationMs: 400,
    promptTokens: 100,
    completionTokens: 10,
    reasoningTokens: null,
    cachedTokens: null,
    requestId: null,
    role: null,
    preset: null,
    costMicroUsd: null,
    firstTokenMs: null,
    generationMs: null,
    systemPromptTokens: null,
    toolCatalogTokens: null,
    historyTokens: null,
    userTokens: null,
    toolCount: null,
    messageCount: null,
    ...overrides,
  };
}

function databaseWith(events: AiUsageEvent[], migrated = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'hcb-ai-usage-'));
  dirs.push(dir);
  const path = join(dir, 'calendar.db');
  const db = new Database(path);
  db.exec('PRAGMA journal_mode = WAL');
  if (migrated) {
    runMigrations(db, migrations);
    new AiUsageRepository(db).insertMany(events);
  }
  db.close();
  return path;
}

function run(...args: string[]) {
  const run = Bun.spawnSync(
    [process.execPath, '--no-env-file', join(import.meta.dir, '../../scripts/report-ai-usage.ts'), ...args],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  return {
    exitCode: run.exitCode,
    stdout: new TextDecoder().decode(run.stdout),
    stderr: new TextDecoder().decode(run.stderr),
  };
}

const jsonReport = jsonCodec(
  z.object({
    days: z.number(),
    totalAttempts: z.number(),
    providers: z.array(z.object({ provider: z.string(), verdict: z.string() })),
    models: z.array(z.object({ provider: z.string(), model: z.string(), ok: z.number() })),
  }),
);

describe('scripts/report-ai-usage.ts', () => {
  test('prints the per provider:model report and says a provider with no rows had no traffic', () => {
    const database = databaseWith([event(), event()]);

    const result = run('--database', database);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('AI usage, last 7 d · attempts: 2');
    expect(result.stdout).toContain('zai:glm-5.1');
    expect(result.stdout).toContain('claude: no traffic in window');
  });

  test('--json prints the same data as machine-readable JSON', () => {
    const database = databaseWith([event(), event({ provider: 'hf', model: 'g' })]);

    const result = run('--database', database, '--json', '--days', '30');

    expect(result.exitCode).toBe(0);
    const report = jsonReport.parse(result.stdout);
    expect(report.days).toBe(30);
    expect(report.totalAttempts).toBe(2);
    expect(report.models.map((m) => `${m.provider}:${m.model}`)).toEqual(['zai:glm-5.1', 'hf:g']);
    expect(report.providers.find((p) => p.provider === 'claude')?.verdict).toBe('no_traffic');
  });

  test('--days limits the window: older rows do not count', () => {
    const database = databaseWith([event({ at: Date.now() - 10 * DAY_MS }), event()]);

    expect(jsonReport.parse(run('--database', database, '--json', '--days', '3').stdout).totalAttempts).toBe(1);
    expect(jsonReport.parse(run('--database', database, '--json', '--days', '30').stdout).totalAttempts).toBe(2);
  });

  test('reads the database read-only: a database it could not write still reports', () => {
    const database = databaseWith([event()]);
    chmodSync(database, 0o444);

    const result = run('--database', database);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('attempts: 1');
  });

  test.each(['0', '181', '2.5', 'abc', '-1'])('refuses --days %s with a usage error', (days) => {
    const result = run('--database', databaseWith([]), '--days', days);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('--days');
  });

  test('a database that has not run the migration yet is reported as such, not as an empty report', () => {
    const result = run('--database', databaseWith([], false));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('ai_usage_events');
  });

  test('--json carries the cost and the per-role view', () => {
    const database = databaseWith([
      event({ role: 'executor', preset: 'glm53-flash-low', chain: 'role:executor', costMicroUsd: 1200 }),
      event(),
    ]);
    const report = jsonCodec(
      z.object({
        models: z.array(z.object({ cost: z.object({ sumMicroUsd: z.number().nullable() }) })),
        roles: z.array(z.object({ role: z.string(), provider: z.string() })),
      }),
    ).parse(run('--database', database, '--json').stdout);

    expect(report.models[0]?.cost.sumMicroUsd).toBe(1200);
    expect(report.roles.map((r) => `${r.role}/${r.provider}`)).toEqual(['executor/zai', 'legacy/zai']);
    expect(run('--database', database).stdout).toContain('executor · zai');
  });

  test('--json and the text report carry first-token, generation speed and prompt-size statistics with their n', () => {
    const database = databaseWith([
      event({
        provider: 'claude',
        model: 'claude-haiku-5-5',
        firstTokenMs: 640,
        generationMs: 1000,
        completionTokens: 120,
        systemPromptTokens: 500,
        toolCatalogTokens: 8500,
        historyTokens: 900,
        userTokens: 100,
      }),
      event({ provider: 'claude', model: 'claude-haiku-5-5' }),
    ]);

    const json = JSON.parse(run('--database', database, '--json').stdout) as {
      models: {
        model: string;
        durationRows: number;
        firstToken: unknown;
        generationSpeed: unknown;
        promptSize: unknown;
      }[];
    };
    const haiku = json.models.find((m) => m.model === 'claude-haiku-5-5');

    expect(haiku?.durationRows).toBe(2);
    expect(haiku?.firstToken).toEqual({ rows: 1, p50Ms: 640, p95Ms: 640 });
    expect(haiku?.generationSpeed).toEqual({ rows: 1, p50TokensPerS: 120, p95TokensPerS: 120 });
    expect(haiku?.promptSize).toEqual({
      rows: 1,
      p50Tokens: 10000,
      p95Tokens: 10000,
      toolCatalogShare: 0.85,
      p50: { system: 500, toolCatalog: 8500, history: 900, user: 100 },
    });
    const text = run('--database', database).stdout;
    expect(text).toContain('first token (n=1): p50 640 ms');
    expect(text).toContain('generation (n=1): p50 120 tok/s');
    expect(text).toContain('tool catalog 85%');
  });

  test('a database that has the ledger but not migration 067 is reported as such', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hcb-ai-usage-'));
    dirs.push(dir);
    const path = join(dir, 'calendar.db');
    const db = new Database(path);
    runMigrations(db, migrations.slice(0, -2));
    db.close();

    const result = run('--database', path);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('067_ai_usage_role_preset_cost');
  });

  test('a database that has migration 067 but not 068 is reported as such', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hcb-ai-usage-'));
    dirs.push(dir);
    const path = join(dir, 'calendar.db');
    const db = new Database(path);
    runMigrations(db, migrations.slice(0, -1));
    db.close();

    const result = run('--database', path);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('068_ai_usage_speed_prompt_size');
  });

  test('a missing database file is an error and is not created', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hcb-ai-usage-'));
    dirs.push(dir);

    const result = run('--database', join(dir, 'absent.db'));

    expect(result.exitCode).toBe(1);
    expect(existsSync(join(dir, 'absent.db'))).toBe(false);
  });
});
