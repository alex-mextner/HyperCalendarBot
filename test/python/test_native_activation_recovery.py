"""Bounded benign processes exercise the native supervisor and real recovery trap.

No Docker, credentials, network, archives, or production signals are used here.
"""
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUTER = ROOT / "scripts/odroid-activate-release.sh"
INNER = ROOT / "scripts/deploy-prebuilt-image.sh"
SHA = "a" * 40


class NativeRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.stage = self.root / (".incoming-" + SHA + "-123-1")
        (self.stage / "scripts").mkdir(parents=True)
        self.events = self.root / "events"
        self.ready = self.root / "ready"
        self.child = None

    def protocol(self):
        source = INNER.read_text()
        self.assertTrue("# BEGIN ACTIVATION_RECOVERY" in source, "native recovery protocol missing")
        return source.split("# BEGIN ACTIVATION_RECOVERY\n", 1)[1].split(
            "# END ACTIVATION_RECOVERY", 1
        )[0]

    def inner(self, body, recovery="success"):
        protocol = self.protocol()
        (self.stage / "scripts/deploy-evidence.py").write_text("pass\n")
        restore = "return 0" if recovery == "success" else "return 1"
        allowed = "return 1" if recovery == "skipped" else "return 0"
        header = INNER.read_text().split("DEPLOY_PATH=", 1)[0]
        source = header + """DEPLOY_PATH="$1"; REMOTE_SRC="$2"; IMAGE="$3"; SHA="$4"
ARCHIVE_SUM="$5"; CONFIG_ID="$6"
SCRIPT_DIR="$REMOTE_SRC/scripts"
""" + protocol + f"""
old_image_may_run() {{ {allowed}; }}
restore_host_files() {{ printf 'host-files\\n' >> '{self.events}'; return 0; }}
restore_image() {{
    printf 'rollback-start\\n' >> '{self.events}'
    sleep 0.2
    printf 'rollback-complete\\n' >> '{self.events}'
    {restore}
}}
""" + body
        (self.stage / "scripts/deploy-prebuilt-image.sh").write_text(source)
        return self.stage / "scripts/deploy-prebuilt-image.sh"

    def runner(self, forward=2.0, recovery=2.0, elapsed=0):
        source = OUTER.read_text().split("3<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
        self.assertIn("def supervise_activation(", source)
        runner = self.root / "runner.py"
        # Execute the actual checked-in Python program, then call only its native
        # supervisor with a benign inner. The production constants have no env override.
        args = ["fixture", "repo", "workflow", "image", SHA, str(self.stage), "0"]
        runner.write_text(
            "import sys, time, signal\n"
            f"sys.argv = ['fixture', *{args!r}]\n"
            "scope = {'__name__': 'native_fixture'}\n"
            f"exec(compile({source!r}, 'native-wrapper', 'exec'), scope)\n"
            f"scope.update(FORWARD_BUDGET={forward!r}, RECOVERY_GRACE={recovery!r}, "
            f"STARTED=time.monotonic()-{elapsed!r})\n"
            "signal.signal(signal.SIGTERM, scope['request_stop'])\n"
            "signal.signal(signal.SIGINT, scope['request_stop'])\n"
            "signal.signal(signal.SIGHUP, scope['request_stop'])\n"
            "scope['require_activation_protocol']()\n"
            "raise SystemExit(scope['supervise_activation']('b'*64, 'sha256:'+'c'*64))\n"
        )
        self.child = subprocess.Popen(
            [sys.executable, str(runner)], stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, start_new_session=True,
        )
        self.addCleanup(self.stop_child)
        return self.child

    def stop_child(self):
        if self.child and self.child.poll() is None:
            os.killpg(self.child.pid, signal.SIGKILL)
            self.child.communicate(timeout=3)

    def result(self):
        out, err = self.child.communicate(timeout=5)
        return self.child.returncode, out + err

    def wait_ready(self):
        until = time.monotonic() + 3
        while time.monotonic() < until:
            if self.ready.exists():
                return
            if self.child.poll() is not None:
                self.fail(self.result()[1])
            time.sleep(0.01)
        self.fail("benign inner did not start")

    def state(self):
        controls = list(self.root.glob(".activation-*"))
        self.assertEqual(len(controls), 1)
        proof = controls[0] / "supervisor.json"
        return json.loads((proof if proof.exists() else controls[0] / "state.json").read_text())

    def test_completed_rollback_is_required_before_stage_cleanup(self):
        self.inner("switched=1\nexit 17\n")
        self.runner(forward=2)
        rc, output = self.result()
        self.assertEqual(rc, 17, output)
        self.assertFalse(self.stage.exists(), output)
        self.assertEqual(self.events.read_text().splitlines(),
                         ["host-files", "rollback-start", "rollback-complete"])
        self.assertIn("outcome=rolled_back", output)

    def test_skipped_rollback_retains_stage_and_private_control(self):
        self.inner("switched=1\nexit 17\n", recovery="skipped")
        self.runner()
        rc, output = self.result()
        self.assertEqual(rc, 17, output)
        self.assertTrue(self.stage.is_dir())
        self.assertEqual(self.state()["outcome"], "recovery_required")
        self.assertFalse(self.events.exists())

    def test_failed_rollback_retains_stage(self):
        self.inner("switched=1\nexit 17\n", recovery="failed")
        self.runner()
        rc, output = self.result()
        self.assertNotEqual(rc, 0, output)
        self.assertTrue(self.stage.is_dir())
        self.assertEqual(self.state()["outcome"], "recovery_required")

    def test_timeout_allows_rollback_and_does_not_signal_unrelated_process(self):
        sentinel = subprocess.Popen(["sleep", "10"], start_new_session=True)
        def stop_sentinel():
            if sentinel.poll() is None:
                sentinel.kill()
            sentinel.wait(timeout=2)
        self.addCleanup(stop_sentinel)
        self.inner(f"switched=1\ntouch '{self.ready}'\nsleep 10\n")
        self.runner()
        rc, output = self.result()
        self.assertEqual(rc, 124, output)
        self.assertIsNone(sentinel.poll())
        self.assertFalse(self.stage.exists(), output)
        self.assertIn("rollback-complete", self.events.read_text())

    def test_repeated_outer_cancellation_does_not_interrupt_recovery(self):
        self.inner(f"switched=1\ntouch '{self.ready}'\nsleep 10\n")
        self.runner(forward=2)
        self.wait_ready()
        self.child.send_signal(signal.SIGTERM)
        until = time.monotonic() + 2
        while not self.events.exists() and time.monotonic() < until:
            time.sleep(0.01)
        self.child.send_signal(signal.SIGTERM)
        rc, output = self.result()
        self.assertEqual(rc, 143, output)
        self.assertFalse(self.stage.exists(), output)
        self.assertIn("rollback-complete", self.events.read_text())

    def test_grace_expiry_records_unknown_before_forced_exit_and_retains_stage(self):
        path = self.inner("switched=1\nexit 17\n")
        path.write_text(path.read_text().replace("sleep 0.2", "sleep 10"))
        self.runner(recovery=0.2)
        rc, output = self.result()
        self.assertEqual(rc, 124, output)
        self.assertTrue(self.stage.is_dir())
        self.assertEqual(self.state()["outcome"], "unknown")
        self.assertNotIn("rollback-complete", self.events.read_text())

    def test_expired_forward_budget_does_not_start_inner(self):
        self.inner(f"touch '{self.ready}'\n")
        self.runner(forward=0.2, elapsed=1)
        rc, output = self.result()
        self.assertEqual(rc, 124, output)
        self.assertFalse(self.ready.exists())

    def test_missing_terminal_proof_retains_stage_even_after_zero_exit(self):
        path = self.inner("exit 0\n")
        header = INNER.read_text().split("DEPLOY_PATH=", 1)[0]
        path.write_text(header + "exit 0\n")
        self.runner()
        rc, output = self.result()
        self.assertEqual(rc, 1, output)
        self.assertTrue(self.stage.is_dir())
        self.assertEqual(self.state()["reason"], "missing_terminal_proof")

    def test_busy_phase_lock_cannot_disable_the_hard_deadline(self):
        path = self.inner("exit 0\n")
        header = INNER.read_text().split("DEPLOY_PATH=", 1)[0]
        path.write_text(header + """python3 - "$7" <<'LOCK'
import fcntl, pathlib, sys, time
with (pathlib.Path(sys.argv[1]) / 'lock').open('r+') as stream:
    fcntl.flock(stream, fcntl.LOCK_EX)
    time.sleep(10)
LOCK
""")
        self.runner(forward=1, recovery=0.2)
        rc, output = self.result()
        self.assertEqual(rc, 124, output)
        self.assertTrue(self.stage.is_dir())
        self.assertEqual(self.state()["reason"], "recovery_deadline")

    def test_live_descendant_prevents_cleanup_after_leader_exit(self):
        path = self.inner("exit 0\n")
        header = INNER.read_text().split("DEPLOY_PATH=", 1)[0]
        path.write_text(header + "sleep 10 &\nexit 0\n")
        self.runner()
        rc, output = self.result()
        self.assertNotEqual(rc, 0, output)
        self.assertTrue(self.stage.is_dir())
        self.assertEqual(self.state()["reason"], "unfinished_child_group")

    def test_forward_deadline_does_not_interrupt_already_started_rollback(self):
        path = self.inner("switched=1\nexit 17\n")
        path.write_text(path.read_text().replace("sleep 0.2", "sleep 1.2"))
        self.runner(forward=1)
        rc, output = self.result()
        self.assertEqual(rc, 124, output)
        self.assertFalse(self.stage.exists(), output)
        self.assertIn("rollback-complete", self.events.read_text())

    def test_legacy_helper_is_refused_before_activation(self):
        path = self.inner("exit 0\n")
        path.write_text(
            "#!/bin/bash\nset -euo pipefail\n"
            'root="${1:?}"; stage="${2:?}"\n'
            f"touch '{self.ready}'\n"
        )
        self.runner()
        rc, output = self.result()
        self.assertEqual(rc, 2, output)
        self.assertFalse(self.ready.exists())
        self.assertIn("no activation started", output)

    def test_disconnected_log_reader_does_not_cancel_the_hard_deadline(self):
        path = self.inner("switched=1\nexit 17\n")
        path.write_text(path.read_text().replace("sleep 0.2", "sleep 10"))
        self.runner(recovery=0.2)
        self.child.stderr.close()
        rc = self.child.wait(timeout=5)
        self.assertNotEqual(rc, 0)
        self.assertTrue(self.stage.is_dir())
        self.assertEqual(self.state()["reason"], "recovery_deadline")
        self.child.stdout.close()

    def test_rollback_requires_the_actual_health_verdict_success(self):
        source = INNER.read_text()
        function = "restore_image() {" + source.split("restore_image() {", 1)[1].split("\n}\n", 1)[0] + "\n}\n"
        script = self.root / "health-result.sh"
        for health_rc in (1, 0):
            with self.subTest(health_rc=health_rc):
                script.write_text(
                    f'DEPLOY_PATH="{self.root}"; REMOTE_SRC="{self.stage}"\n'
                    'CURRENT_IMAGE_ID="sha256:previous"; HEALTH=ok; READY=ok\n'
                    'docker() { printf "sha256:previous\\n"; }\n'
                    f'wait_for_bot() {{ return {health_rc}; }}\n'
                    + function + "restore_image\n"
                )
                result = subprocess.run(["bash", str(script)], text=True, capture_output=True, timeout=2)
                self.assertEqual(result.returncode, health_rc, result.stderr)

    def test_old_six_argument_caller_refuses_before_any_mutation(self):
        result = subprocess.run(
            ["bash", str(INNER), str(self.root), str(self.stage), "image", SHA,
             "b" * 64, "sha256:" + "c" * 64],
            text=True, capture_output=True, timeout=3,
        )
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("no activation started", result.stderr)
        self.assertFalse((self.root / ".release.lock").exists())
        self.assertTrue(self.stage.is_dir())

    def test_verified_and_preflight_outcomes_allow_cleanup(self):
        for body, expected in (
            ("exit 19\n", "preflight_failed"),
            ("activation_outcome=verified\nexit 0\n", "verified"),
        ):
            with self.subTest(expected=expected):
                self.stage.mkdir(exist_ok=True)
                (self.stage / "scripts").mkdir(exist_ok=True)
                self.inner(body)
                self.runner()
                _, output = self.result()
                self.assertFalse(self.stage.exists(), output)
                self.assertIn("outcome=" + expected, output)


if __name__ == "__main__":
    unittest.main()
