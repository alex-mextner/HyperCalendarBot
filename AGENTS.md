# HyperCalendarBot agent instructions

Read `CLAUDE.md` and the deployment runbook before changing runtime behavior.

## Delivery and priorities

- Keep a checked-in plan ordered by data-integrity/security incidents, reliability, then performance/features. Reuse existing issues and pull requests before creating duplicates; record every deferred finding with its impact and next action.
- Fix incidents systematically: reproduce with anonymized regression tests, fix the production path, run tests, obtain independent review, fix findings, rerun checks, commit atomically, merge through normal `gh ship`, then verify the exact deployed revision.
- Calendar data repair is not proof that the bot is fixed. Check authoritative tool results, database changes, synchronization and actual delivery separately. Never report a created invitation as delivered or a declined attendance as event deletion.
- Never rerun completed writes merely to repair an explanation. Preserve durable execution evidence across provider changes and retries. Unknown completion is not failure and must not trigger blind replay.
- Validate the exact pull-request head with `bun test` (on hosted CI or RunPod — § Heavy work runs on CI or RunPod), typecheck and `bun run lint`. Preserve disclosed skips. Use normal local CI fallback when hosted CI is unavailable; do not bypass real failures or manufacture successful checks.
- Install dependencies with the system Bun, which matches the CI pin: `bun install --frozen-lockfile`. Its postinstall (`scripts/install-git-hooks.sh`) installs lefthook only into this repository's own hooks directory, never into a global `core.hooksPath`, and lefthook's own dependency postinstall is not trusted. `trustedDependencies` replaces Bun's default allowlist, so a new dependency that needs its install script must be added there. Do not use `bun x bun@<version>`: Bun before 1.3.14 ignores the shared global store and copies about 0.5 GB into every worktree.
- Never symlink `node_modules` to another checkout (Bun writes through the link; it corrupted the main checkout on 2026-09-09) and never clear the Bun cache (`bun pm cache rm`, `~/.bun/install/cache`).
- Verify version/review requirements and the selected worktree before `gh ship`. Distinguish implemented, reviewed, merged, deployed and live-tested in reports.
- Currency/FX functionality belongs in ExpenseSyncBot. This bot retains a general calculator and date/time arithmetic, not exchange-rate services.

## Analyzing a problem: read the production logs first

Every analysis of a reported problem (a wrong or silent bot answer, an error, a stuck job) starts from the production logs, before any code reading, hypothesis or fix. The user's account of what the bot did is the symptom; the logs are the evidence of which tool calls ran, what each returned and what was delivered. Commands are in `docs/reference/deploy-runbook.md` (Diagnostics); use these three sources and cite what you found:

1. **Per-chat AI debug logs** (`AI_DEBUG_LOGS=true`): `logs/chats/<chatId>/<UTC timestamp>.log` in the container holds the system prompt, history, every round's tool calls and results, the model text and the FINAL section. Never `cat` a whole log into the conversation (it is calendar data, Telegram ids and a long prompt). Copy the newest file to a private local file outside the repository (`umask 077; f=$(mktemp /tmp/hcb-chat.XXXXXX)`: an absolute template, because a bare `mktemp` honours `TMPDIR`, which may point inside the checkout), read only what you need with `grep -n` and line ranges (the relevant rounds and the FINAL section), and delete the copy when done. Compare the model's last text with FINAL: they differ when a guard replaced the answer.
2. **Docker logs** (pino JSON), around the incident time: levels 40/50/60 (a tool result that says `ERROR` in the chat log usually has its stack here, e.g. `BUTTON_DATA_INVALID` from `sendButtons`) **and** the records that confirm a delivery. FINAL, or a guard-replaced answer, is the reply the bot intended to deliver, recorded before Telegram delivery and cut to 600 characters: it is not proof of delivery. Whether it was delivered is read only from records that exist: `AI request metric` (level 30, one per request) carries `deliveryOutcome` (`delivered`, `fallback` or `discarded`), where `delivered` means the final write did not throw, so a failed final edit or send beside it is logged at level 50 as `Finalize edit failed` or `Finalize send failed` (a throw as `Writer finalize failed`); an invitation shows `Delivered via bot API` or `Delivered via the inviter's own Telegram account` (level 30), `Bot API + inviter session failed — deep-link fallback attempted` (level 30: not delivered to the invitee) or `Delivery chain failed` (level 50). A successful `ask_user` question send logs nothing, so a **missing delivery record is unknown, not failure**: say it is unconfirmed, and do not turn it into a finding or a replay without other evidence (an error record, the user's account of what they saw).
3. **Host logs and evidence**: `/opt/hypercal/logs/` on the production host `root@bananapi-m4` (`failed-<sha>-<stamp>/`, `release-*`, `healthcheck*`, `backup*`); `/opt/hypercal/stage/logs` and `/opt/hypercal/stage/evidence` for the stage bot.

Match the deployed revision (`docker ps` image tag) to the code you read. Raw logs stay out of the repository, issues, pull requests and commit messages; quote short anonymized excerpts only (no names, titles, ids or chat text). The tool result is the truth, not the model's explanation of it: a model text that blames "the system" must be checked against the actual result before it becomes a finding.

## Heavy work runs on CI or RunPod

This workstation is shared by agent sessions, the review queue and the owner's desktop.
**Rule: full suites, coverage, whole-repository typecheck, benchmarks and adversarial
filesystem/CLI checks run on hosted CI or an owned `runpod-run` pod.** Keep them off the
workstation, the shared QA/review server (`65.21.40.51`) and production (`bananapi-m4`).
Local checks are limited to one bounded non-adversarial test file or changed-file lint.

Release images keep their normal linux/arm64 GitHub-hosted build or the approved Apple
Silicon fallback described in the deployment runbook; this does not authorize ad hoc
heavy work on a shared host.

Run from the exact candidate checkout, retain its source tree and command with the
result, and keep the committed coverage settings. The installed `runpod-run` syncs
tracked and non-ignored untracked files, runs the command as the pod's `runner` user,
streams output and returns the remote exit code. This reproduces the current Bun 1.4.2
CI setup without installing the optional Python dependency tree:

```bash
HCB_BOOTSTRAP='curl -fsSL https://bun.sh/install | BUN_INSTALL=/opt/bun bash -s -- bun-v1.4.2 && chmod -R a+rX /opt/bun && /opt/bun/bin/bun install --frozen-lockfile && /opt/bun/bin/bunx playwright install-deps chromium-headless-shell && chown -R runner:runner node_modules'
runpod-run --no-python --apt nodejs,ffmpeg --timeout 1800 --bootstrap "$HCB_BOOTSTRAP" -- bash -c '
  set -eu
  export PATH="/opt/bun/bin:$PATH"
  test "$(bun --version)" = 1.4.2
  bun install --frozen-lockfile
  bunx playwright install chromium-headless-shell
  ./node_modules/.bin/tsc --noEmit
  bun run lint
  bun test
'
```

Install the browser as `runner`, so its cache is visible to the tests. `bun test` uses
the committed `bunfig.toml` coverage settings; do not disable coverage for a full gate.
For a single adversarial test file, keep its supported bootstrap and add a truthful
`--remote-reason`; the runner otherwise refuses a small local-suitable job. Resource,
budget, queue and timeout guards remain enabled.

By default the runner terminates its pod when the command finishes. `runpod-run --status`
shows pods and slots; after reconciling an interrupted run, `runpod-run --stop POD_ID`
terminates only the recorded pod owned by that task (replace `POD_ID` with its actual id).
Use `--ttl 2` only for imminent reuse, and stop that owned pod when finished. Preserve
the actual exit code, log and termination receipt, including failures. Check
`runpod-run --help` before using changed options. Remote pre-commit validation does not
replace exact-head hosted CI, native review, Stage QA or the normal `gh ship` gates.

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
- Ship through the normal shared gates and local CI fallback. If ship removes the PR worktree, continue from the stable canonical repository and exact merged blobs. Preserve useful changes before cleanup.

## Benchmark retention

- Preserve every prior raw measurement and derived score as timestamped, append-only evidence with a source SHA/tree, fixture/prompt/schema version, model settings, scope and checksum. Never overwrite a baseline to make progress look better.
- Separate synthetic payload estimates, small provider probes, controlled live requests and natural traffic distributions. Report sample size, failures, retries, missing usage and delivery boundaries; one sample is not a production percentile target.
- Keep personal conversation/calendar data and credentials out of committed reports. Store private raw records under restricted local logs; checked-in summaries must carry enough methodology to reproduce comparisons safely.

## Local containers (no Colima)

- Colima was removed from the dev Mac on 2026-09-26 (its VM data disk kept growing past 20 GB) and must not be reinstalled — nor Docker Desktop, OrbStack, Lima, a podman machine or any other always-on Linux VM. Use Apple's native `container` stack.
- Local compose and ad-hoc containers: `docker`/`docker compose` on PATH (`/opt/homebrew/bin/docker`) are a wrapper over `mocker` + Apple `container`; `mocker compose` runs this repo's `docker-compose.yml` (redis + bot). Port publishing (`-p`) and bind mounts (`-v`) were verified on 2026-09-22; `healthcheck` and `shm_size` (Playwright/Chromium) were not verified end-to-end.
- Release images: production is the home Banana Pi BPI-M4 (aarch64) since 2026-11-20 (the ODROID-N2+, also aarch64, from 2026-10-09), so every release image is linux/arm64. `scripts/deploy-local-fallback.sh` (also run by `gh ship`'s post-merge deploy when hosted CI is down) builds linux/arm64 with `container build` (native on Apple Silicon) and converts the saved OCI layout into the `docker save` artifact with `scripts/oci-to-docker-archive.py`. It only needs `container system start`; see `docs/reference/deploy-runbook.md`.
- Images live in `~/Library/Application Support/com.apple.container`. Delete what you pull or build for experiments (`container image delete …`); disk on this Mac is tight.

## Prompt/tool contracts and provider budgets

- Every concrete tool-call example in a prompt or schema is an executable contract fixture. Run the generated prompt against real parsers/handlers with synthetic data; a substring assertion is not enough. Cover UTC/IANA zones, DST boundaries and dates, both full/lazy modes and validation retries.
- A prompt-mandated tool must be available immediately or the prompt must explicitly discover it first. Preserve real execution outcomes; schema discovery is never a business operation.
- Keep finish reasons from terminal chunks even without delta. Preserve safe empty-response metadata (token usage/counts/termination/request shape), not raw user prompts, generated reasoning, credentials or private calendar data. Unknown fields remain unknown, not zero.
- Bound connection plus full response stream and the overall round, abort late producers and ignore their callbacks. An expired shared deadline cannot launch another provider. Every HTTP retry consumes quota; failed or uncertain writes are never replayed to fix wording.
- Before restarting a container, retain redacted incident/benchmark evidence with timestamps and source revisions. Never replace older slow or failed results with newer successes.

## Intent answer review

Review user-facing answers for directness, informativeness, friendliness and truthful scope, not only schemas or tool success. Compare the historical AI answer, the actual intent execution and an ideal answer. Reject generic internal wording such as "no events found in this range"; identify the checked day and calendar, show the exact target before writes, and never present a failed read as an empty calendar. Emoji is optional and never a passing criterion. The required rubric is docs/intents/response-quality.md.
