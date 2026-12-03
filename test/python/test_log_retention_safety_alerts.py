"""Log retention: root safety and stable CLI failure statuses."""

import io
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from log_retention_support import DAY, SCRIPT, Workspace, ample_free


class SafetyTests(Workspace):
    def cleanup_execution_log(self, result):
        match = re.search(r"LOG_PATH=(/tmp/hcb-log-retention-[^\s]+/run.log)", result.stderr)
        self.assertIsNotNone(match)
        self.addCleanup(shutil.rmtree, Path(match.group(1)).parent)

    def test_root_that_is_a_symlink_is_refused_even_with_a_trailing_slash(self):
        link = self.base / "link"
        os.symlink(self.root, link)
        for candidate in (str(link), str(link) + "/"):
            with self.assertRaises(self.lr.RootRefused):
                self.lr.validate_root(candidate)

    def test_filesystem_root_empty_missing_and_file_roots_are_refused(self):
        plain = self.base / "plain.txt"
        plain.write_text("x")
        for candidate in ("/", "//", "/.", "", "   ", str(self.base / "missing"), str(plain)):
            with self.subTest(root=candidate), self.assertRaises(self.lr.RootRefused):
                self.lr.validate_root(candidate)

    def test_main_refuses_with_exit_3_and_touches_nothing(self):
        link = self.base / "link"
        os.symlink(self.root, link)
        self.make_file("old.log", 100, 9 * DAY)
        before = self.snapshot()
        for candidate in (str(link), "/"):
            out, err = io.StringIO(), io.StringIO()
            code = self.lr.main(
                ["--root", candidate, "--max-files", "0"], free_fn=ample_free, out=out, err=err
            )
            self.assertEqual(code, 3)
            self.assertIn("REFUSED", err.getvalue())
        self.assertEqual(self.snapshot(), before)

    def test_cli_refuses_filesystem_root_as_a_subprocess(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--root", "/"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.cleanup_execution_log(result)
        self.assertEqual(result.returncode, 3)
        self.assertIn("REFUSED", result.stderr)

    def test_usage_errors_do_not_collide_with_the_violation_exit_code(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--bogus"], capture_output=True, text=True, check=False
        )
        self.cleanup_execution_log(result)
        self.assertEqual(result.returncode, 64)
