"""Shared ownership and archive-only compatibility; all files and credentials are synthetic."""

import gzip
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

from log_retention_support import DAY, SCRIPT, Workspace


class SharedRetentionTests(Workspace):
    def setUp(self):
        super().setUp()
        self.config = self.base / "shared.json"
        self.executable = self.base / "bot-log-retention"
        self.timer = self.base / "bot-log-retention.timer"
        self.marker_env = {
            "BOT_LOG_RETENTION_CONFIG": str(self.config),
            "BOT_LOG_RETENTION_BIN": str(self.executable),
            "BOT_LOG_RETENTION_TIMER": str(self.timer),
        }
        self.env_patch = patch.dict(os.environ, self.marker_env)
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)

    def install_marker(self):
        self.config.write_text(json.dumps({"managed_by": "bot-log-retention", "version": 1}))
        self.executable.write_text("#!/bin/sh\nexit 97\n")
        self.executable.chmod(0o700)
        self.timer.touch()

    def test_valid_shared_manager_skips_legacy_arguments_and_never_alerts(self):
        self.install_marker()
        out = io.StringIO()
        code = self.lr.main(
            ["--obsolete-option", "--alert", "--json"],
            out=out,
            sender=lambda *_: self.fail("delegated helper must not send alerts"),
        )
        document = json.loads(out.getvalue())
        self.assertEqual(code, 0)
        self.assertEqual(document["owner"], "bot-log-retention.timer")
        self.assertEqual(document["policy"], "shared")
        self.assertEqual(document["deleted"], 0)

    def test_invalid_or_incomplete_marker_does_not_skip_root_safety(self):
        for contents, timer, executable in [
            ("broken", True, True),
            ('{"version": 1}', True, True),
            ('{"managed_by": "bot-log-retention", "version": 2}', True, True),
            ('{"managed_by": "bot-log-retention", "version": 1}', False, True),
            ('{"managed_by": "bot-log-retention", "version": 1}', True, False),
        ]:
            with self.subTest(contents=contents, timer=timer, executable=executable):
                self.install_marker()
                self.config.write_text(contents)
                if not timer:
                    self.timer.unlink()
                if not executable:
                    self.executable.chmod(0o600)
                code = self.lr.main(["--root", "/"], out=io.StringIO(), err=io.StringIO())
                self.assertEqual(code, 3)

    def test_every_legacy_pressure_limit_preserves_even_year_old_archives(self):
        self.make_file("app__old.log.gz", 1024, 400 * DAY)
        self.make_file("app__new.log.gz", 1024, 7 * DAY)
        before = self.snapshot()
        report = self.lr.apply(
            self.root,
            self.cfg(
                max_dir_bytes=0,
                max_file_bytes=0,
                max_files=0,
                min_free_bytes=10,
                min_free_percent=10,
            ),
            free_fn=lambda _: (0, 1000),
            now=self.now,
        )
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(report.managed_entries, 2)
        self.assertEqual(self.deleted(report), [])
        self.assertEqual(report.freed_bytes, 0)
        self.assertEqual(report.exit_code, 0)

    def test_compression_keeps_readable_contents_under_pressure(self):
        original = b"diagnostic evidence\n" * 1000
        self.make_file("app__old.log", len(original), 300 * DAY, content=original)
        with patch.object(self.lr, "open_file_identities", return_value=set()):
            report = self.lr.apply(
                self.root,
                self.cfg(gzip_after_seconds=DAY, max_dir_bytes=1, max_files=0),
                free_fn=lambda _: (0, 1000),
                now=self.now,
            )
        self.assertEqual(gzip.decompress((self.root / "app__old.log.gz").read_bytes()), original)
        self.assertEqual(self.deleted(report), [])
        self.assertEqual(report.count("compressed"), 1)

    def test_cli_records_private_execution_log_on_failure(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--root", "/"],
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(result.returncode, 3)
        match = re.search(r"LOG_PATH=(/tmp/hcb-log-retention-[^\s]+/run.log)", result.stderr)
        self.assertIsNotNone(match)
        path = Path(match.group(1))
        self.addCleanup(shutil.rmtree, path.parent)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
        self.assertIn("stage=complete exit=3", path.read_text())
        self.assertNotIn("BOT_TOKEN=", path.read_text())

    def test_cli_logs_exception_class_without_secret_exception_content(self):
        self.make_file("app__old.log.gz", 1024, 7 * DAY)
        free_file = self.base / "free-bytes"
        free_file.write_text("synthetic-secret-in-exception")
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--root", str(self.root)],
            env={**os.environ, "LOG_RETENTION_FREE_BYTES_FILE": str(free_file)},
            text=True,
            capture_output=True,
            check=False,
        )
        match = re.search(r"LOG_PATH=(/tmp/hcb-log-retention-[^\s]+/run.log)", result.stderr)
        self.assertIsNotNone(match)
        path = Path(match.group(1))
        self.addCleanup(shutil.rmtree, path.parent)
        self.assertEqual(result.returncode, 1)
        self.assertIn('"error_type": "ValueError"', result.stderr)
        self.assertNotIn("synthetic-secret-in-exception", result.stderr + path.read_text())

    def test_open_rotated_file_is_preserved_even_when_old(self):
        path = self.make_file("app__old.log", 1024, 7 * DAY)
        with path.open("ab") as writer:
            info = os.fstat(writer.fileno())
            with patch.object(
                self.lr, "open_file_identities", return_value={(info.st_dev, info.st_ino)}
            ):
                report = self.lr.apply(self.root, self.cfg(gzip_after_seconds=DAY), now=self.now)
        self.assertTrue(path.exists())
        self.assertEqual(report.count("compressed"), 0)
        self.assertTrue(any(action.protected == "open_writer" for action in report.actions))

    def test_unknown_open_file_visibility_preserves_all_files(self):
        self.make_file("app__old.log", 1024, 7 * DAY)
        before = self.snapshot()
        with patch.object(self.lr, "open_file_identities", return_value=None):
            report = self.lr.apply(self.root, self.cfg(gzip_after_seconds=DAY), now=self.now)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(
            any(action.protected == "skipped_open_state_unknown" for action in report.actions)
        )

    def test_current_logs_and_chats_are_unmanaged_even_when_old_and_oversized(self):
        self.make_file("bot.log", 1024, 400 * DAY)
        self.make_file("healthcheck.log", 1024, 400 * DAY)
        self.make_file("chats/1/session.log", 1024, 400 * DAY)
        before = self.snapshot()
        with patch.object(self.lr, "open_file_identities", return_value=set()):
            report = self.lr.apply(
                self.root,
                self.cfg(gzip_after_seconds=0, max_file_bytes=0, max_dir_bytes=0, max_files=0),
                now=self.now,
            )
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(report.managed_entries, 0)

    def test_symlink_rotation_cannot_change_its_target(self):
        outside = self.base / "outside.log"
        outside.write_text("preserved outside diagnostic")
        (self.root / "app__old.log").symlink_to(outside)
        with patch.object(self.lr, "open_file_identities", return_value=set()):
            report = self.lr.apply(self.root, self.cfg(gzip_after_seconds=0), now=self.now)
        self.assertEqual(outside.read_text(), "preserved outside diagnostic")
        self.assertEqual(report.managed_entries, 0)
        self.assertTrue((self.root / "app__old.log").is_symlink())

    def test_dry_run_reports_archival_without_modifying_files(self):
        self.make_file("app__old.log", 1024, 7 * DAY)
        before = self.snapshot()
        with patch.object(self.lr, "open_file_identities", return_value=set()):
            report = self.lr.plan(self.root, self.cfg(gzip_after_seconds=DAY), now=self.now)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(report.count("compressed"), 1)
        self.assertEqual(self.deleted(report), [])

    def test_alert_flags_never_read_credentials_or_send_messages(self):
        out = io.StringIO()
        code = self.lr.main(
            [
                "--root",
                str(self.root),
                "--alert",
                "--env-file",
                str(self.base / "missing.env"),
                "--json",
            ],
            sender=lambda *_: self.fail("legacy alert must be inert"),
            out=out,
        )
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out.getvalue())["policy"], "archive-only")
        self.assertFalse((self.root / ".log-retention-state.json").exists())
