# Stage UI onboarding and trusted helper updates

Implementation task: [#1067](https://github.com/alex-mextner/HyperCalendarBot/issues/1067).
Related work: [application PR #1054](https://github.com/alex-mextner/HyperCalendarBot/pull/1054),
[architecture programme #1062](https://github.com/alex-mextner/HyperCalendarBot/issues/1062),
and [Stage provisioning #1057](https://github.com/alex-mextner/HyperCalendarBot/issues/1057).

## Why this prerequisite exists

The trusted Stage wrapper clears its isolated database before each run. A new
account has incomplete onboarding and defaults to UTC. Language, timezone
confirmation, country and agenda choices require buttons. Text-only continuation
cases cannot reach the application scenario until those choices are completed.
This was established by reading the installed helpers and application source;
no Stage message or failed live scenario was used to establish the finding.

The installed `qa-cli` 0.7.3 supports guarded Telegram button clicks. Use that
existing capability through a fixed trusted setup phase. The browser installer
currently has only a full provisioning route, which also replaces the launcher
and pins a tool version. Add a normal helpers-only route for an already
provisioned target; retain the reviewed-main ancestry requirement.

## Scope and trust boundary

The new `stage_onboarding.py` module lives with the trusted browser helpers.
`stage-qa-browser.py` supplies a fixed `--prepare-onboarding` flag to the smoke
engine. The module is imported only by that run path, so the root-host case
validation path does not require the browser-only module.

Pull-request artifacts remain data-only. They cannot supply setup actions,
selectors, callback data, account identities or an alternate peer. The existing
Stage peer, bot-name, production deny-list and verified browser-owner checks
remain responsible for the destination and account. No application database
rows are written directly by setup, and no Telegram or Google account is linked.
The normal Stage environment allow-list excludes Google and service-session
credentials; this source property is separate from a runtime account observation.

The fixed sequence is:

1. Send `/start`, observe its confirmed outgoing message and a newer incoming
   language prompt, then choose the unique `English` button on that exact card.
2. Observe the new city prompt, send `Europe/Belgrade`, and confirm the new
   timezone card with `Yes ✓`.
3. Observe the country prompt and choose `Skip`; observe the agenda prompt and
   choose `No thanks`.
4. Observe a new `All set!` reply. Send a new `/start` and require a newer
   `Welcome back` reply before admitting any application cases.

A language-card edit, an older onboarding reply or an outgoing message cannot
stand in for a new application response. The timezone uses the application's
direct IANA-name path; setup does not depend on an AI city lookup or a fixed
seasonal UTC offset.

## Acknowledgements, deadlines and evidence

Each setup send and click is attempted once. The outgoing watermark advances
only on the installed CLI's `succeeded` or `read` message status. These statuses
confirm transport, not completion of the requested bot action.

Before a click, reread the exact observed incoming card and require one exact
normalized label. Check the returned message identifier and label after the
click. The installed CLI can choose a unique substring if the label changes
between the reread and activation. This is not an atomic remote selection
promise: a mismatched or uncertain result stops with unknown activation and no
reclick. The next fresh prompt independently confirms each bot transition.

Use one absolute setup deadline of at most 300 seconds, including the existing
CLI subprocess grace. The outer smoke deadline stays 1,500 seconds. The six base
cases and five replay cases on PR #1054 retain their exact bytes, deadlines and
source labels. Their configured 870 seconds plus setup's 300 seconds fit inside
the existing outer bound; this arithmetic is not a measured runtime guarantee.
Image loading and health checks precede the browser smoke deadline.

Write a separate atomic `.setup.json` progress and final receipt. Record an
unconfirmed write before dispatch and never promote a lost acknowledgement to
success. A guard refusal records a fixed safe terminal reason and preserves the
refusal exit classification. If setup fails, report zero executed application
cases; do not manufacture case executions. The normal run receipt also carries
the final setup result when the run reaches its verdict path.

## Installation

The helpers-only installer must retain the normal-user, clean-source,
reviewed-main ancestry and browser-lock checks. It must refuse an unprovisioned
target, preserve the existing entry, private configuration, signed-in browser
profile, authentication and installed toolchain, and perform a backed-up
replacement of the trusted library. The library gains the new onboarding module;
this route must not perform the full install's tool-version pin or launcher
rewrite. Record source and installed hashes and the protected-file preservation
receipt during the actual installation.

No helper from an unmerged pull request is installed beside the signed-in
browser. The new route becomes usable only after normal review, CI and merge to
main. Existing launcher and IPC acceptance criteria in #1057 remain independent.

## Verification and release order

- [ ] Run the actual setup state machine through the real `QaCliTransport`
  argument builder in established CI, replacing only the external CLI process.
  Cover complete setup, stale and outgoing replies, ambiguous or changed
  buttons, unconfirmed outgoing status, lost send/click acknowledgement, guard
  refusal, the absolute deadline, and progress written before dispatch.
- [ ] Exercise the real smoke entry point's zero-case failed-setup receipt,
  successful admission of unchanged cases, production-target refusal and the
  browser's exact trusted-flag argument contract. Add installer refusal and
  protected-file preservation fixtures.
- [ ] Complete normal source reviews, applicable static gates and hosted CI for
  the separate prerequisite PR based on actual main. Run its existing six-case
  Stage check as baseline infrastructure acceptance only. The old installed
  helper does not execute the new onboarding phase; report that limit plainly.
- [ ] Merge the prerequisite normally, then install the exact reviewed main
  helpers through the guarded helpers-only route and retain the installation
  receipt. Keep the task open until its later installation and application
  evidence exists; merging source is not completion of these steps.
- [ ] Merge current main into PR #1054 normally. Require full hosted CI and all
  eleven genuine Stage cases on the resulting exact application head, with the
  setup and teardown receipts, before the application release.

Tests, lifecycle scenarios and adversarial fixtures run only in established CI
or an authorized RunPod workflow. Source inspection and authored fixtures are
not execution evidence. Production changes, real account connection and manual
Telegram probes are outside this prerequisite.
