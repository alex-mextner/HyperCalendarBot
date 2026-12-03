import { expect, test } from 'bun:test';
import { resolve } from 'node:path';

test('personal-session command logs retain bounded private diagnostics', () => {
  const result = Bun.spawnSync(
    ['python3', '-B', '-m', 'unittest', 'discover', '-s', 'test/python', '-p', 'test_connect_session_log_retention.py'],
    { cwd: resolve(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'pipe' },
  );
  const output = new TextDecoder().decode(result.stderr);
  if (result.exitCode !== 0) throw new Error(output);
  expect(output).toMatch(/Ran [1-9]\d* tests/);
  expect(output).toContain('OK');
  expect(new TextDecoder().decode(result.stdout)).toBe('');
});
