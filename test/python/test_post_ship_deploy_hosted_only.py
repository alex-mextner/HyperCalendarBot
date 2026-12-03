"""Hosted-only releases preserve verification and never start the local fallback."""

import contextlib
import functools
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from post_ship_deploy_support import (
    IMAGE,
    ROOT,
    SHA,
    FakeCommands,
    Scripted,
    completed,
    in_order,
    module,
    snapshot,
)


class HostedOnlyDeployTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / ".git").mkdir()
        self.sleeps = []
        environment = {k: v for k, v in os.environ.items() if not k.startswith("HYPERCAL_DEPLOY_")}
        patcher = mock.patch.dict(os.environ, environment, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def invoke(self, call, *, hosted_only=True):
        argv = ["post-ship-deploy", "--repo", str(self.root), "--pr", "42", "--sha", SHA]
        if hosted_only:
            argv.append("--hosted-deploy-only")
        stdout, stderr = io.StringIO(), io.StringIO()
        real_deploy = functools.partial(module.deploy, call=call, sleep=self.sleeps.append)
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.object(module, "deploy", real_deploy),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            try:
                code = module.main()
            except SystemExit as error:
                code = error.code
        return code, stdout.getvalue(), stderr.getvalue()

    def recorded(self):
        return json.loads((self.root / ".git/post-ship-release.json").read_text())

    def forbid_local(self, fake):
        return (
            Scripted(fake)
            .on(("git", "show"), AssertionError("local fallback source was extracted"))
            .on(("bash",), AssertionError("local fallback was launched"))
        )

    def test_absent_hosted_run_requires_hosted_release_after_bounded_discovery_without_local_work(self):
        fake = self.forbid_local(FakeCommands(self.root))
        code, stdout, stderr = self.invoke(fake)
        self.assertEqual(code, 75, stderr)
        outcome = json.loads(stdout)
        self.assertEqual((outcome["state"], outcome["target"]), ("hosted_required", SHA))
        self.assertEqual(
            outcome["reason"],
            "Hosted deployment required; inspect CI/CD status and availability; local fallback disabled",
        )
        self.assertEqual(outcome, self.recorded())
        self.assertEqual(self.sleeps, [5, 5])
        queries = [a for a, _ in fake.calls if a[:3] == ["gh", "run", "list"]]
        self.assertEqual(len(queries), 3)
        for query in queries:
            self.assertEqual(query[query.index("--commit") + 1], SHA)

    def test_proven_runner_unavailability_requires_hosted_release_without_local_work(self):
        for mode in ("unavailable", "unavailable-with-skipped"):
            with self.subTest(mode=mode):
                fake = self.forbid_local(FakeCommands(self.root, mode))
                code, stdout, stderr = self.invoke(fake)
                self.assertEqual(code, 75, stderr)
                outcome = json.loads(stdout)
                self.assertEqual(outcome["state"], "hosted_required")
                self.assertIn("local fallback disabled", outcome["reason"].lower())
                self.assertEqual(self.recorded(), outcome)

    def test_default_still_uses_exact_merged_fallback_when_hosted_is_unavailable(self):
        for mode in ("none", "unavailable", "unavailable-with-skipped"):
            with self.subTest(mode=mode):
                fake = FakeCommands(self.root, mode)
                code, stdout, stderr = self.invoke(fake, hosted_only=False)
                self.assertEqual(code, 0, stderr)
                outcome = json.loads(stdout)
                self.assertEqual((outcome["state"], outcome["image"]), ("verified", IMAGE))
                self.assertTrue(fake.deployed)
                self.assertEqual([a[0] for a, _ in fake.calls].count("bash"), 1)
                extracted = [a[2] for a, _ in fake.calls if a[:2] == ["git", "show"]]
                self.assertEqual(extracted, [SHA + ":scripts/deploy-local-fallback.sh"])

    def test_active_hosted_run_keeps_native_pending_outcome(self):
        fake = self.forbid_local(FakeCommands(self.root, "active"))
        code, stdout, stderr = self.invoke(fake)
        self.assertEqual(code, 75, stderr)
        self.assertEqual(json.loads(stdout)["state"], "hosted_pending")
        self.assertEqual([a[0] for a, _ in fake.calls].count("ssh"), 1)

    def test_hosted_success_still_requires_matching_live_image_and_readiness(self):
        fake = self.forbid_local(FakeCommands(self.root, "success")).on(
            ("ssh",),
            in_order(json.dumps(snapshot("c" * 40)), json.dumps(snapshot(ready="ok (unverified)"))),
        )
        code, stdout, stderr = self.invoke(fake)
        self.assertEqual(code, 0, stderr)
        outcome = json.loads(stdout)
        self.assertEqual(
            (outcome["state"], outcome["image"], outcome["ready"], outcome["ai_verified"]),
            ("verified", IMAGE, "ok (unverified)", False),
        )
        self.assertEqual(outcome, self.recorded())

    def test_real_failures_cancellation_api_errors_and_live_mismatch_still_fail(self):
        cases = {
            "executed failure": Scripted(FakeCommands(self.root, "failed")).on(
                ("gh", "api"),
                json.dumps({"total_count": 1, "jobs": [{
                    "name": "test", "status": "completed", "conclusion": "failure",
                    "runner_id": 1, "runner_name": "hosted-test-runner",
                    "steps": [{"name": "test", "status": "completed", "conclusion": "failure"}],
                }]}),
            ),
            "cancelled": Scripted(FakeCommands(self.root)).on(
                ("gh", "run", "list"), json.dumps([completed("cancelled")])
            ),
            "metadata error": FakeCommands(self.root, "metadata-error"),
            "wrong run sha": Scripted(FakeCommands(self.root)).on(
                ("gh", "run", "list"), json.dumps([completed("success", headSha="f" * 40)])
            ),
            "success without live evidence": FakeCommands(self.root, "success"),
        }
        for label, call in cases.items():
            with self.subTest(case=label):
                code, stdout, stderr = self.invoke(self.forbid_local(call))
                self.assertEqual(code, 1, stderr)
                self.assertEqual(stdout, "")
                outcome = json.loads(stderr)
                self.assertEqual((outcome["state"], outcome["target"]), ("failed", SHA))
                self.assertTrue(outcome["reason"])
                if label == "executed failure":
                    self.assertIn("hosted executable steps ran", outcome["reason"])
                self.assertEqual(self.recorded()["reason"], outcome["reason"])

    def test_already_deployed_remains_a_verified_noop(self):
        fake = self.forbid_local(FakeCommands(self.root, "metadata-error", already=True))
        code, stdout, stderr = self.invoke(fake)
        self.assertEqual(code, 0, stderr)
        self.assertEqual(json.loads(stdout)["state"], "already_deployed")
        self.assertFalse(any(a[:3] == ["gh", "run", "list"] for a, _ in fake.calls))

    def test_superseded_target_and_busy_release_are_not_deployed(self):
        fake = self.forbid_local(FakeCommands(self.root)).on(
            ("git", "rev-parse", "origin/main^{commit}"), "f" * 40
        )
        code, stdout, stderr = self.invoke(fake)
        self.assertEqual(code, 75, stderr)
        self.assertEqual(json.loads(stdout)["state"], "superseded")
        self.assertFalse(any(a[0] == "ssh" for a, _ in fake.calls))
        with module.release_lock(self.root / ".git"):
            code, stdout, stderr = self.invoke(self.forbid_local(FakeCommands(self.root)))
        self.assertEqual(code, 75, stderr)
        self.assertEqual(json.loads(stdout), {"state": "busy", "target": SHA})

    def test_cli_help_exposes_the_opt_in_option(self):
        output = io.StringIO()
        with (
            mock.patch.object(sys, "argv", ["post-ship-deploy", "--help"]),
            contextlib.redirect_stdout(output),
            self.assertRaises(SystemExit) as stopped,
        ):
            module.main()
        self.assertEqual(stopped.exception.code, 0)
        self.assertIn("--hosted-deploy-only", output.getvalue())


# Only process boundaries are substituted: execute the real repo wrapper against
# a trusted Stage QA blob and an exact merged post-deploy blob, with no network.
TOOLS = r"""#!/usr/bin/env python3
import json, os, shutil, sys
from pathlib import Path
args = sys.argv[1:]
tool = Path(sys.argv[0]).name

def record(phase, **fields):
    with open(os.environ['EVENTS'], 'a') as out:
        out.write(json.dumps({'phase': phase, **fields}) + '\n')

if tool == 'ship.sh':
    record('shared', args=args)
    if os.environ['MODE'] == 'shared-failed':
        sys.exit(7)
    if '--dry-run' not in args:
        shutil.rmtree(os.environ['WORK'])
    sys.exit(0)
if tool == 'gh':
    if args[:2] == ['repo', 'view']:
        print('test/repo')
    elif args[:2] == ['pr', 'view']:
        print(os.environ['SHA'])
    else:
        raise AssertionError(args)
    sys.exit(0)
if args[:2] == ['-C', os.environ['CANONICAL']]:
    args = args[2:]
if args == ['rev-parse', '--path-format=absolute', '--git-common-dir']:
    print(os.environ['CANONICAL'] + '/.git')
elif args == ['rev-parse', '--show-toplevel']:
    print(os.environ['WORK'])
elif args in (['fetch', '-q', 'origin', 'main'], ['fetch', 'origin', 'main']):
    pass
elif args == ['show', 'origin/main:scripts/stage-qa-gate.py']:
    record('gate-source', ref=args[1])
    print(Path(os.environ['GATE']).read_text())
elif args == ['show', os.environ['SHA'] + ':scripts/post-ship-deploy.py']:
    record('post-source', ref=args[1])
    print(Path(os.environ['BLOB']).read_text())
else:
    raise AssertionError(args)
"""

GATE = r"""import json, os, sys
assert sys.argv[1:] == ['--repo', 'test/repo', '--pr', '42']
with open(os.environ['EVENTS'], 'a') as out:
    out.write(json.dumps({'phase': 'stage', 'args': sys.argv[1:]}) + '\n')
sys.exit(6 if os.environ['MODE'] == 'stage-failed' else 0)
"""

BLOB = r"""import json, os, sys
record = {'phase': 'post', 'args': sys.argv[1:], 'cwd': os.getcwd()}
with open(os.environ['EVENTS'], 'a') as out:
    out.write(json.dumps(record) + '\n')
print(json.dumps(record))
sys.exit(75 if os.environ['MODE'] == 'pending' else 0)
"""


class HostedOnlyWrapperTests(unittest.TestCase):
    def run_wrapper(self, arguments, mode="normal"):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        d = Path(temporary.name)
        root, work, tools, bin = d / "repo", d / "work", d / "tools/ci/ship", d / "bin"
        for directory in (root / ".git", root / "scripts", work, tools, bin, d / "config"):
            directory.mkdir(parents=True, exist_ok=True)
        (work / "pr-ship.sh").write_text((ROOT / ".claude/scripts/pr-ship.sh").read_text())
        (root / "scripts/post-ship-deploy.py").write_text("raise AssertionError('dirty code ran')")
        for path in (tools / "ship.sh", bin / "git", bin / "gh"):
            path.write_text(TOOLS)
            path.chmod(0o755)
        (d / "gate.py").write_text(GATE)
        (d / "blob.py").write_text(BLOB)
        env = {
            **os.environ,
            "PATH": str(bin) + os.pathsep + os.environ["PATH"],
            "AGENT_TOOLS_ROOT": str(d / "tools"),
            "XDG_CONFIG_HOME": str(d / "config"),
            "CANONICAL": str(root),
            "WORK": str(work),
            "EVENTS": str(d / "events.jsonl"),
            "GATE": str(d / "gate.py"),
            "BLOB": str(d / "blob.py"),
            "SHA": SHA,
            "MODE": mode,
        }
        outcome = subprocess.run(
            ["bash", str(work / "pr-ship.sh"), *arguments],
            cwd=work, env=env, text=True, capture_output=True, timeout=10, check=False,
        )
        events_path = d / "events.jsonl"
        events = [json.loads(line) for line in events_path.read_text().splitlines()] if events_path.exists() else []
        return outcome, events, root, work

    def test_flag_reaches_only_exact_merged_deployer_after_all_native_gates(self):
        expected = ["42", "--task", "GH-1026", "--repo", "test/repo"]
        for arguments in (
            [*expected, "--hosted-deploy-only"],
            ["--hosted-deploy-only", *expected],
            [*expected, "--hosted-deploy-only", "--hosted-deploy-only"],
        ):
            with self.subTest(arguments=arguments):
                outcome, events, root, work = self.run_wrapper(arguments)
                self.assertEqual(outcome.returncode, 0, outcome.stderr)
                self.assertEqual(
                    [e["phase"] for e in events],
                    ["gate-source", "stage", "shared", "post-source", "post"],
                )
                self.assertEqual(events[0]["ref"], "origin/main:scripts/stage-qa-gate.py")
                self.assertEqual(events[2]["args"], expected)
                self.assertEqual(events[3]["ref"], SHA + ":scripts/post-ship-deploy.py")
                self.assertEqual(events[4]["args"], [
                    "--repo", str(root), "--pr", "42", "--sha", SHA, "--hosted-deploy-only",
                ])
                self.assertEqual(json.loads(outcome.stdout)["cwd"], str(root))
                self.assertFalse(work.exists(), "exact merged code survives worktree cleanup")

    def test_default_wrapper_does_not_enable_hosted_only(self):
        outcome, events, root, _ = self.run_wrapper(["42"])
        self.assertEqual(outcome.returncode, 0, outcome.stderr)
        self.assertEqual(events[2]["args"], ["42"])
        self.assertEqual(events[-1]["args"], ["--repo", str(root), "--pr", "42", "--sha", SHA])

    def test_empty_and_help_invocations_delegate_exact_arguments_without_post_deploy(self):
        for arguments, expected in (
            ([], []),
            (["--help"], ["--help"]),
            (["--help", "argument with spaces", ""], ["--help", "argument with spaces", ""]),
        ):
            with self.subTest(arguments=arguments):
                outcome, events, _, _ = self.run_wrapper(arguments)
                self.assertEqual(outcome.returncode, 0, outcome.stderr)
                self.assertEqual(events, [{"phase": "shared", "args": expected}])

    def test_hosted_only_requires_numeric_pr_before_shared_options(self):
        for arguments in (
            ["--hosted-deploy-only"],
            ["--task", "GH-1026", "42", "--hosted-deploy-only"],
            ["--help", "--hosted-deploy-only"],
        ):
            with self.subTest(arguments=arguments):
                outcome, events, _, work = self.run_wrapper(arguments)
                self.assertEqual(outcome.returncode, 2, outcome.stderr)
                self.assertEqual(events, [])
                self.assertTrue(work.exists(), "invalid invocation cannot start shared shipping")
                self.assertIn("--hosted-deploy-only requires a PR number", outcome.stderr)

    def test_stage_or_shared_refusal_prevents_post_deploy(self):
        for mode, code, phases in (
            ("stage-failed", 6, ["gate-source", "stage"]),
            ("shared-failed", 7, ["gate-source", "stage", "shared"]),
        ):
            with self.subTest(mode=mode):
                outcome, events, _, _ = self.run_wrapper(["42", "--hosted-deploy-only"], mode)
                self.assertEqual(outcome.returncode, code, outcome.stderr)
                self.assertEqual([e["phase"] for e in events], phases)

    def test_dry_run_only_delegates_cleaned_arguments(self):
        outcome, events, _, work = self.run_wrapper(["42", "--hosted-deploy-only", "--dry-run"])
        self.assertEqual(outcome.returncode, 0, outcome.stderr)
        self.assertEqual(events, [{"phase": "shared", "args": ["42", "--dry-run"]}])
        self.assertTrue(work.exists())

    def test_post_deploy_pending_exit_is_not_reported_as_ship_success(self):
        outcome, events, _, _ = self.run_wrapper(["42", "--hosted-deploy-only"], "pending")
        self.assertEqual(outcome.returncode, 75, outcome.stderr)
        self.assertEqual(events[-1]["phase"], "post")
        self.assertIn("--hosted-deploy-only", events[-1]["args"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
