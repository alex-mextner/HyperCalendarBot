# HyperCalendarBot agent instructions

Read `CLAUDE.md` and the deployment runbook before changing runtime behavior.

## Delivery and priorities

- Keep a checked-in plan ordered by data-integrity/security incidents, reliability, then performance/features. Reuse existing issues and pull requests before creating duplicates; record every deferred finding with its impact and next action.
- Fix incidents systematically: reproduce with anonymized regression tests, fix the production path, run tests, obtain independent review, fix findings, rerun checks, commit atomically, merge through the required hosted-only ship command below, then verify the exact deployed revision.
- Calendar data repair is not proof that the bot is fixed. Check authoritative tool results, database changes, synchronization and actual delivery separately. Never report a created invitation as delivered or a declined attendance as event deletion.
- Never rerun completed writes merely to repair an explanation. Preserve durable execution evidence across provider changes and retries. Unknown completion is not failure and must not trigger blind replay.
- Validate the exact pull-request head with the full test suite in established CI or an authorized RunPod workflow, plus typecheck and `bun run lint`. Preserve disclosed skips. If hosted CI is unavailable, the committed local-test fallback refuses merge without running tests; do not bypass real failures or manufacture successful checks.
- Install dependencies with the system Bun, which matches the CI pin: `bun install --frozen-lockfile`. Its postinstall (`scripts/install-git-hooks.sh`) installs lefthook only into this repository's own hooks directory, never into a global `core.hooksPath`, and lefthook's own dependency postinstall is not trusted. `trustedDependencies` replaces Bun's default allowlist, so a new dependency that needs its install script must be added there. Do not use `bun x bun@<version>`: Bun before 1.3.14 ignores the shared global store and copies about 0.5 GB into every worktree.
- Never symlink `node_modules` to another checkout (Bun writes through the link; it corrupted the main checkout on 2026-09-09) and never clear the Bun cache (`bun pm cache rm`, `~/.bun/install/cache`).
- Verify version/review requirements and the invoking checkout before the hosted-only ship command below. Distinguish implemented, reviewed, merged, deployed and live-tested in reports.
- Currency/FX functionality belongs in ExpenseSyncBot. This bot retains a general calculator and date/time arithmetic, not exchange-rate services.

## Analyzing a problem: read the production logs first

Every analysis of a reported problem (a wrong or silent bot answer, an error, a stuck job) starts from the production logs, before any code reading, hypothesis or fix. The user's account of what the bot did is the symptom; the logs are the evidence of which tool calls ran, what each returned and what was delivered. Commands are in `docs/reference/deploy-runbook.md` (Diagnostics); use these three sources and cite what you found:

1. **Per-chat AI debug logs** (`AI_DEBUG_LOGS=true`): `logs/chats/<chatId>/<UTC timestamp>.log` in the container holds the system prompt, history, every round's tool calls and results, the model text and the FINAL section. Never `cat` a whole log into the conversation (it is calendar data, Telegram ids and a long prompt). Copy the newest file to a private local file outside the repository (`umask 077; f=$(mktemp /tmp/hcb-chat.XXXXXX)`: an absolute template, because a bare `mktemp` honours `TMPDIR`, which may point inside the checkout), read only what you need with `grep -n` and line ranges (the relevant rounds and the FINAL section), and delete the copy when done. Compare the model's last text with FINAL: they differ when a guard replaced the answer.
2. **Docker logs** (pino JSON), around the incident time: levels 40/50/60 (a tool result that says `ERROR` in the chat log usually has its stack here, e.g. `BUTTON_DATA_INVALID` from `sendButtons`) **and** the records that confirm a delivery. FINAL, or a guard-replaced answer, is the reply the bot intended to deliver, recorded before Telegram delivery and cut to 600 characters: it is not proof of delivery. Whether it was delivered is read only from records that exist: `AI request metric` (level 30, one per request) carries `deliveryOutcome` (`delivered`, `fallback` or `discarded`), where `delivered` means the final write did not throw, so a failed final edit or send beside it is logged at level 50 as `Finalize edit failed` or `Finalize send failed` (a throw as `Writer finalize failed`); an invitation shows `Delivered via bot API` or `Delivered via the inviter's own Telegram account` (level 30), `Bot API + inviter session failed — deep-link fallback attempted` (level 30: not delivered to the invitee) or `Delivery chain failed` (level 50). A successful `ask_user` question send logs nothing, so a **missing delivery record is unknown, not failure**: say it is unconfirmed, and do not turn it into a finding or a replay without other evidence (an error record, the user's account of what they saw).
3. **Host logs and evidence**: `/opt/hypercal/logs/` on the production host `root@bananapi-m4` (`failed-<sha>-<stamp>/`, `release-*`, `healthcheck*`, `backup*`); `/opt/hypercal/stage/logs` and `/opt/hypercal/stage/evidence` for the stage bot.

Match the deployed revision (`docker ps` image tag) to the code you read. Raw logs stay out of the repository, issues, pull requests and commit messages; quote short anonymized excerpts only (no names, titles, ids or chat text). The tool result is the truth, not the model's explanation of it: a model text that blames "the system" must be checked against the actual result before it becomes a finding.

## Test placement and heavy work

The owner's 13 November 2026 policy permits full test suites, coverage, adversarial
and mutation testing only in established CI or an authorized RunPod workflow.
This supersedes older manual server/full-suite instructions in `CLAUDE.md`,
`README.md` and the deployment runbook. Do not run these tests manually on a workstation or server, including through
`server-run` or SSH. Setting `CI=1` does not create an isolated CI job. Locally,
run at most one bounded test file.

For every agent release, including from a server, put the PR number first and invoke
`HYPERCAL_HOSTED_ONLY=1 gh ship <PR> --task '#<issue>'`. This preserves all review,
acceptance, CI and Stage QA gates and prevents the post-merge runner from starting
manual verification/build/deploy when the hosted workflow is missing or unavailable.

The pre-merge manual-test refusal is read from the committed `HEAD:.ship-config`
of the checkout where `gh ship` starts, not automatically from the PR head. In
that invoking checkout, inspect `git show HEAD:.ship-config` and require the
reviewed refusal command. This also applies when invoking from canonical `main`: a
check of the PR branch alone is insufficient. Bring a stale invoking checkout up
to date through its normal reviewed path before shipping. Do not restore automatic
test detection or use the test-only `SHIP_LOCAL_TEST_CMD` environment override.

Non-test heavy work must use the owner's server (`ultra@65.21.40.51`, x86_64,
16 cores) through `server-run`: whole-repository typecheck, lint, dependency
installation, non-test benchmarks and compatible Docker/build work. Preserve
platform-specific placement on the documented native or hosted image builder;
that exception does not authorize manual full suites or the local release
fallback. Agent releases still use the required hosted-only route. Pre-commit
static checks must use `server-run`. Never use the production host (`bananapi-m4`)
for heavy work.

```bash
bun test test/services/intent/intent-learner.test.ts  # local: one bounded file
server-run -- bash -c 'bun install --frozen-lockfile && bun run lint && node_modules/.bin/tsc --noEmit'  # static checks only
```

`server-run --status` lists remote checkouts. After verifying that this task's
checkout has no active job, remove only that checkout with `server-run --clean --this`.

## Branch and worktree cleanup

- Closing or merging a pull request includes cleanup, not just changing its status.
- Before removal, inspect unique commits, staged/unstaged/untracked files, child branches and active processes. Never remove another active task's workspace.
- Preserve useful work in the continuing branch/pull request or a verified recovery bundle and patch, with a manifest linking the replacement. Do not publish credentials or private fixtures.
- Inspect symlinks from surviving worktrees before deleting a target workspace; preserve their original dependency target and verify no broken links remain.
- After preservation is verified, remove the obsolete worktree and unused local/remote branch. Never force-delete unknown dirty work or branches still used by a stacked pull request.

## Human-readable progress

Explain what a change does before citing its issue number. Use concrete dates for past incidents. End reports with verified results, remaining work and open problems; do not equate a test count with completed deployment.

## Interrupted-session recovery

- Before any resumed action, read current main, task/PR state, dirty worktrees, recorded process ownership and the live deployment receipt. The last chat summary is a hint, not execution evidence.
- Save a durable checkpoint before long stages: canonical task ID, exact source SHA/tree, worktree, command, owned PID/start time, log/report paths, last verified result and one next action. Keep credentials/private payloads out.
- An interrupted chat/tool call does not prove the child stopped or the write failed. Reconcile the running process and actual result before retrying. Never queue a second release for a known live owner.
- Use canonical task identifiers (for example GH-325) consistently for review and ship. Validate available CLI flags before invocation; review committed changes via an isolated exact diff, not an empty index.
- On quota/auth failure, record the classification once and use another authorized route. On stalled review, inspect bounded progress and stop only the owned process tree after confirming it is idle. Completed work is preserved; partial review is not approval.
- Noninteractive commands use closed stdin and explicit search roots. Put complex quoting in checked-in or temporary scripts; do not weaken permissions or work around security policy.
- Poll bounded log tails and do useful independent work instead of flooding the conversation with empty one-second polls. No guarantee or invented cause for a platform-level Thinking failed message.
- Ship with `HYPERCAL_HOSTED_ONLY=1 gh ship <PR> --task '#<issue>'` and the reviewed committed pre-merge refusal above; unavailable CI must fail closed before or after merge instead of triggering a manual full-suite fallback. If ship removes the PR worktree, continue from the stable canonical repository and exact merged blobs. Preserve useful changes before cleanup.

## Benchmark retention

- Preserve every prior raw measurement and derived score as timestamped, append-only evidence with a source SHA/tree, fixture/prompt/schema version, model settings, scope and checksum. Never overwrite a baseline to make progress look better.
- Separate synthetic payload estimates, small provider probes, controlled live requests and natural traffic distributions. Report sample size, failures, retries, missing usage and delivery boundaries; one sample is not a production percentile target.
- Keep personal conversation/calendar data and credentials out of committed reports. Store private raw records under restricted local logs; checked-in summaries must carry enough methodology to reproduce comparisons safely.

## Local containers (no Colima)

- Colima was removed from the dev Mac on 2026-09-26 (its VM data disk kept growing past 20 GB) and must not be reinstalled — nor Docker Desktop, OrbStack, Lima, a podman machine or any other always-on Linux VM. Use Apple's native `container` stack.
- Local compose and ad-hoc containers: `docker`/`docker compose` on PATH (`/opt/homebrew/bin/docker`) are a wrapper over `mocker` + Apple `container`; `mocker compose` runs this repo's `docker-compose.yml` (redis + bot). Port publishing (`-p`) and bind mounts (`-v`) were verified on 2026-09-22; `healthcheck` and `shm_size` (Playwright/Chromium) were not verified end-to-end.
- Release images: production is the home Banana Pi BPI-M4 (aarch64) since 2026-11-20 (the ODROID-N2+, also aarch64, from 2026-10-09), so every release image is linux/arm64. The existing `scripts/deploy-local-fallback.sh` implementation builds linux/arm64 with `container build` (native on Apple Silicon) and converts the saved OCI layout into the `docker save` artifact with `scripts/oci-to-docker-archive.py`. It requires `container system start`; see `docs/reference/deploy-runbook.md`. This describes the existing fallback implementation, not an authorized agent test route: agent releases use the required hosted-only command above.
- Images live in `~/Library/Application Support/com.apple.container`. Delete what you pull or build for experiments (`container image delete …`); disk on this Mac is tight.

## Prompt/tool contracts and provider budgets

- Every concrete tool-call example in a prompt or schema is an executable contract fixture. Run the generated prompt against real parsers/handlers with synthetic data; a substring assertion is not enough. Cover UTC/IANA zones, DST boundaries and dates, both full/lazy modes and validation retries.
- A prompt-mandated tool must be available immediately or the prompt must explicitly discover it first. Preserve real execution outcomes; schema discovery is never a business operation.
- Keep finish reasons from terminal chunks even without delta. Preserve safe empty-response metadata (token usage/counts/termination/request shape), not raw user prompts, generated reasoning, credentials or private calendar data. Unknown fields remain unknown, not zero.
- Bound connection plus full response stream and the overall round, abort late producers and ignore their callbacks. An expired shared deadline cannot launch another provider. Every HTTP retry consumes quota; failed or uncertain writes are never replayed to fix wording.
- Before restarting a container, retain redacted incident/benchmark evidence with timestamps and source revisions. Never replace older slow or failed results with newer successes.

## Intent answer review

Review user-facing answers for directness, informativeness, friendliness and truthful scope, not only schemas or tool success. Compare the historical AI answer, the actual intent execution and an ideal answer. Reject generic internal wording such as "no events found in this range"; identify the checked day and calendar, show the exact target before writes, and never present a failed read as an empty calendar. Emoji is optional and never a passing criterion. The required rubric is docs/intents/response-quality.md.
