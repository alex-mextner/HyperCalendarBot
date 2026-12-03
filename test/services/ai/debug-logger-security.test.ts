import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const credential = 'Z9CredentialSecretOnlyForSyntheticTests';

function writeTrace(directory: string, loosenExisting = false): void {
  const script = [
    "import { chmodSync } from 'node:fs';",
    "import { AiDebugLogger } from './src/services/ai/debug-logger.ts';",
    'process.umask(0o022);',
    'const secret = process.env.OPENAI_API_KEY;',
    `const logger = new AiDebugLogger(true, ${JSON.stringify(directory)});`,
    'const ctx = logger.createRunContext(1, 2, "tester", "Test", null, false, "kept diagnostic context " + secret);',
    'ctx.logRequestId("safe-request-id");',
    'ctx.logSystemPrompt("provider credential=" + secret);',
    'ctx.logHistory([{ role: "user", content: "a".repeat(495) + secret }]);',
    'ctx.logRound(0);',
    'ctx.logToolCall("get_events", { access_token: "unknown-provider-token", count: 3, note: "kept tool context" });',
    'ctx.logToolResult("get_events", false, undefined, "b".repeat(395) + secret);',
    'ctx.logAiText("c".repeat(595) + secret);',
    'ctx.logFinal("d".repeat(595) + secret, 1);',
    'ctx.flush();',
    loosenExisting
      ? 'for (const file of new Bun.Glob("**/*.log").scanSync({ cwd: ' +
        JSON.stringify(directory) +
        ', absolute: true })) chmodSync(file, 0o644); ctx.flush();'
      : '',
  ].join('\n');
  const result = Bun.spawnSync({
    cmd: [process.execPath, '--no-env-file', '-e', script],
    cwd: new URL('../../..', import.meta.url).pathname,
    env: { ...process.env, NODE_ENV: 'production', OPENAI_API_KEY: credential },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.exitCode).toBe(0);
}

function withTrace(check: (directory: string, file: string) => void, loosenExisting = false): void {
  const directory = mkdtempSync(path.join(tmpdir(), 'hcb-safe-trace-'));
  try {
    writeTrace(directory, loosenExisting);
    const chatDir = path.join(directory, 'chats', '2');
    const file = path.join(chatDir, readdirSync(chatDir)[0] ?? 'missing');
    check(directory, file);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

describe('private AI trace security', () => {
  test('redacts before truncation while preserving request and tool evidence', () => {
    withTrace((directory, file) => {
      const text = readFileSync(file, 'utf8');
      expect(text.includes(credential.slice(0, 5))).toBe(false);
      expect(text.includes('unknown-provider-token')).toBe(false);
      expect(text).toContain('[REDACTED]');
      expect(text).toContain('kept diagnostic context');
      expect(text).toContain('kept tool context');
      expect(text).toContain('REQUEST ID: safe-request-id');
      expect(text).toContain('TOOL RESULT: get_events → ERROR');
      expect(text).toContain('Tools called: 1');
      expect(directory).toContain('hcb-safe-trace-');
    });
  });

  test('creates private directories and private files', () => {
    withTrace((directory, file) => {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(directory, 'chats')).mode & 0o777).toBe(0o700);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    });
  });

  test('restricts an existing trace before appending further evidence', () => {
    withTrace((directory, file) => {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, 'utf8')).toContain('safe-request-id');
      expect(directory).toContain('hcb-safe-trace-');
    }, true);
  });
});
