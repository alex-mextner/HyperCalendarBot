"""Exercise the release entry with existing benign Docker and health fixtures."""
import json
import os
from pathlib import Path
import re
import stat
import sys
import unittest

import test_prebuilt_deploy as support


class QuietReleaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        support.DeployTests.setUpClass()
        cls.addClassCleanup(support.DeployTests.doClassCleanups)

    def setUp(self):
        self.fixture = support.DeployTests(methodName="runTest")
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.retention_args = self.fixture.path / "retention-args.json"
        baseline = self.fixture.path / "caller-mode.txt"
        baseline.write_text("fixture")
        self.caller_file_mode = stat.S_IMODE(baseline.stat().st_mode)
        wrapper_bin = self.fixture.path / "quiet-bin"
        wrapper_bin.mkdir()
        original_bin = self.fixture.bin
        self.fixture.bin = wrapper_bin
        wrapper = wrapper_bin / "python3"
        wrapper.write_text(
            f"#!{sys.executable}\n"
            "import json,os,sys\n"
            "from pathlib import Path\n"
            "if len(sys.argv)>1 and Path(sys.argv[1]).name=='log-retention.py':\n"
            f" Path({str(self.retention_args)!r}).write_text(json.dumps(sys.argv[2:]));sys.exit(0)\n"
            f"os.execv({sys.executable!r},[{sys.executable!r},*sys.argv[1:]])\n"
        )
        wrapper.chmod(0o755)
        self.previous_path = os.environ["PATH"]
        os.environ["PATH"] = str(original_bin) + ":" + self.previous_path
        self.addCleanup(os.environ.__setitem__, "PATH", self.previous_path)

    def private_log(self, result):
        match = re.search(r"HCB_DEPLOY started log=(/tmp/hcb-prebuilt-[A-Za-z0-9_-]+\.log)", result.stderr)
        self.assertIsNotNone(match, result.stderr)
        path = Path(match[1])
        self.addCleanup(path.unlink, missing_ok=True)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        return path.read_text()

    def test_success_has_private_completion_log_and_no_deploy_alert(self):
        result = self.fixture.run_deploy()
        self.assertEqual(result.returncode, 0, result.stderr)
        log = self.private_log(result)
        self.assertIn("completed exit=0 elapsed=", log)
        self.assertIn("phase=verified", log)
        self.assertNotIn("HCB_DEPLOY", result.stdout)
        self.assertIn("DEPLOYED sha=" + support.SHA, result.stdout)
        arguments = json.loads(self.retention_args.read_text())
        self.assertEqual(stat.S_IMODE(self.retention_args.stat().st_mode), self.caller_file_mode)
        self.assertIn("--root", arguments)
        self.assertNotIn("--alert", arguments)
        self.assertNotIn("--env-file", arguments)

    def test_failed_post_health_log_preserves_success_and_receipt(self):
        hook = self.fixture.path / "failed-diagnostic.sh"
        hook.write_text(
            "printf() {\n"
            " if [[ \"${2-}\" == phase=verified* || \"${2-}\" == 'completed exit=0'* ]]; then return 1; fi\n"
            " builtin printf \"$@\"\n"
            "}\n"
        )
        result = self.fixture.run_deploy(BASH_ENV=str(hook))
        log = self.private_log(result)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("phase=verified", log)
        self.assertNotIn("completed exit=0", log)
        self.assertIn("log write failed", result.stderr)
        self.assertNotIn("ROLLBACK", result.stderr)
        self.assertIn("RUNTIME_VERIFIED sha=" + support.SHA, result.stdout)
        self.assertIn("DEPLOYED sha=" + support.SHA, result.stdout)
        receipt = json.loads((self.fixture.dep / "releases/current.json").read_text())
        self.assertEqual(receipt["revision"], support.SHA)
        self.assertEqual(receipt["config_digest"], self.fixture.config_id)

    def test_refused_path_has_failure_log_and_preserves_live_state(self):
        result = self.fixture.run_deploy(staging_path=self.fixture.dep)
        self.assertNotEqual(result.returncode, 0)
        log = self.private_log(result)
        self.assertIn("failed line=", log)
        self.assertIn("completed exit=1 elapsed=", log)
        self.assertTrue(self.fixture.db.exists())
        self.assertFalse(self.fixture.log.exists())
        self.assertFalse(self.retention_args.exists())

    def test_failed_activation_keeps_rollback_and_failure_completion_log(self):
        result = self.fixture.run_deploy(HEALTH_BODY="wrong")
        self.assertNotEqual(result.returncode, 0)
        log = self.private_log(result)
        self.assertIn("completed exit=1 elapsed=", log)
        self.assertNotIn("phase=verified", log)
        self.assertIn("ROLLBACK", result.stderr)
        self.assertEqual((self.fixture.dep / "current").read_text(), "sha256:old")
        self.assertEqual(self.fixture.rows(), ["before", "after-start"])
        self.assertFalse(self.retention_args.exists())


if __name__ == "__main__":
    unittest.main()
