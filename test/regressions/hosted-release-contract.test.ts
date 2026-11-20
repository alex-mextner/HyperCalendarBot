import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';

const WORKFLOWS = resolve(import.meta.dir, '../../.github/workflows');

const stepSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().optional(),
    uses: z.string().optional(),
    run: z.string().optional(),
    with: z
      .object({
        labels: z.string().optional(),
        platforms: z.string().optional(),
        name: z.string().optional(),
        path: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
const workflow = z
  .object({
    permissions: z.record(z.string(), z.string()),
    jobs: z.object({
      build: z.object({
        needs: z.literal('test'),
        'runs-on': z.literal('ubuntu-24.04-arm'),
        permissions: z.record(z.string(), z.string()),
        steps: z.array(stepSchema),
      }),
    }),
  })
  .parse(Bun.YAML.parse(readFileSync(resolve(WORKFLOWS, 'deploy.yml'), 'utf8')));

test('hosted image labels bind the tested source revision and target the arm64 host', () => {
  const build = workflow.jobs.build.steps.find((step) => step.uses?.startsWith('docker/build-push-action@'));
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression in the workflow contract
  expect(build?.with?.labels).toContain('org.opencontainers.image.revision=${{ github.sha }}');
  expect(build?.with?.platforms).toBe('linux/arm64');
});

test('the build uploads the checked release as one artifact named for the commit', () => {
  const prepare = workflow.jobs.build.steps.find((step) => step.name === 'Prepare exact release artifact');
  expect(prepare?.run).toContain('release-artifact.py');
  const upload = workflow.jobs.build.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  expect(upload?.uses).toMatch(/@[0-9a-f]{40}\b/);
  expect(upload?.id).toBe('upload');
  expect(upload?.with?.path).toBe('release');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression in the workflow contract
  expect(upload?.with?.name).toBe('release-${{ github.sha }}');
});

// The hosted build binds the artifact ID and digest for the trusted host controller.
// Production activation itself never receives a repository workflow token.
test('only the GitHub-hosted build job can write the release-artifact status', () => {
  expect(workflow.jobs.build.permissions).toEqual({ contents: 'read', packages: 'write', statuses: 'write' });
  expect(workflow.permissions).toEqual({ contents: 'read' });
});

describe('the build step that records the release artifact', () => {
  const step = workflow.jobs.build.steps.find(
    (candidate) => candidate.name === 'Record the release artifact on the commit',
  );
  const env = {
    GITHUB_REPOSITORY: 'alex-mextner/HyperCalendarBot',
    GITHUB_SHA: 'a'.repeat(40),
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '123456',
    GH_TOKEN: 'FAKE-TOKEN',
  };

  async function runStep(artifactId: string, artifactDigest: string) {
    const script = step?.run;
    if (!script) throw new Error('deploy.yml has no "Record the release artifact on the commit" step');
    const work = mkdtempSync(join(tmpdir(), 'hcb-status-'));
    try {
      const record = join(work, 'gh.json');
      writeFileSync(
        join(work, 'gh'),
        `#!/usr/bin/env python3\nimport json, sys\njson.dump(sys.argv[1:], open(${JSON.stringify(record)}, "w"))\n`,
        { mode: 0o755 },
      );
      const child = Bun.spawn(['bash', '-e', '-c', script], {
        env: {
          ...env,
          PATH: `${work}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          ARTIFACT_ID: artifactId,
          ARTIFACT_DIGEST: artifactDigest,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const exitCode = await child.exited;
      const argv = existsSync(record) ? z.array(z.string()).parse(JSON.parse(readFileSync(record, 'utf8'))) : null;
      return { exitCode, argv };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  test("posts the upload's id and sha256 digest as a success status linking this run", async () => {
    // upload-artifact v4.6.2 outputs the digest as bare hex.
    const { exitCode, argv } = await runStep('4242', 'b'.repeat(64));
    expect(exitCode).toBe(0);
    expect(argv).toEqual([
      'api',
      '--method',
      'POST',
      `repos/alex-mextner/HyperCalendarBot/statuses/${'a'.repeat(40)}`,
      '-f',
      'state=success',
      '-f',
      'context=release-artifact',
      '-f',
      `description=artifact 4242 sha256:${'b'.repeat(64)}`,
      '-f',
      'target_url=https://github.com/alex-mextner/HyperCalendarBot/actions/runs/123456',
      '--silent',
    ]);
  });

  test('posts nothing when the upload produced no usable id or digest', async () => {
    for (const [id, digest] of [
      ['', 'b'.repeat(64)],
      ['4242', ''],
      ['4242', 'not-a-digest'],
      ['42 sha256:x', 'b'.repeat(64)],
    ] as const) {
      const { exitCode, argv } = await runStep(id, digest);
      expect({ id, digest, failed: exitCode !== 0, posted: argv }).toEqual({ id, digest, failed: true, posted: null });
    }
  });
});
