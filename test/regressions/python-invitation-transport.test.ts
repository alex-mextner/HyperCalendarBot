import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../..');
const suites = readdirSync(resolve(root, 'test/python'))
  .filter((file) => /^test_[a-zA-Z0-9_]+\.py$/.test(file))
  .sort();

test('Python regression suite discovery is nonempty', () => {
  expect(suites.length).toBeGreaterThan(0);
});

// Each independent module retains the same 30-second limit. Release/OCI suites
// do not spend the invitation-transport suite's deadline or share its Python mocks.
// The deploy harness runs the real remote shell against a fake docker for every case,
// which takes over a minute on a loaded machine.
// The stage QA suites run the real root scripts, the odroid driver, the browser half and a fake ssh, docker or qa per case.
const TIMEOUT_MS: Record<string, number> = {
  'test_prebuilt_deploy.py': 180_000,
  'test_odroid_stage_qa.py': 180_000,
  'test_stage_fetch_artifact.py': 180_000,
  'test_stage_qa_driver.py': 180_000,
  'test_stage_qa_browser.py': 180_000,
  'test_stage_qa_browser_installer.py': 180_000,
  'test_stage_smoke.py': 180_000,
};
test('every TIMEOUT_MS key names a discovered suite', () => {
  for (const suite of Object.keys(TIMEOUT_MS)) expect(suites).toContain(suite);
});

for (const suite of suites) {
  const timeout = TIMEOUT_MS[suite] ?? 30_000;
  test(
    `Python regression suite: ${suite}`,
    () => {
      const result = Bun.spawnSync(['python3', '-m', 'unittest', 'discover', '-s', 'test/python', '-p', suite, '-v'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
      expect(output).toMatch(/Ran [1-9]\d* tests?\b/);
      expect(output).toContain('OK');
      expect(result.exitCode).toBe(0);
    },
    timeout,
  );
}
