"""Real filesystem/entrypoint regressions; only Pyrogram transport is replaced."""

import contextlib
import io
import json
import logging
import os
import re
import stat
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from test_connect_session_commands import fake_client, load


class ConnectLogRetentionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="hcb-connect-retention-")
        self.directory = Path(self.temporary.name) / "logs"
        self.created = set()

    def tearDown(self):
        # Baseline writes flat /tmp files; remove only exact files this fixture observed.
        for path in self.created:
            if path.parent == Path("/tmp"):
                path.unlink(missing_ok=True)
        self.temporary.cleanup()

    def invoke(self, *, failure=False, files=None, size=None, intercept=None):
        client = fake_client(invoke=AsyncMock(return_value=types.SimpleNamespace(authorizations=[])))
        if failure:
            client.connect.side_effect = ValueError("synthetic-private-value")
        module = load(client)
        output, progress = io.StringIO(), io.StringIO()
        logger = logging.Logger("connect-retention-fixture")
        account = types.ModuleType("pyrogram.raw.functions.account")
        account.GetAuthorizations = lambda: None
        code = 0
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(module, "LOG_DIRECTORY", self.directory, create=True))
            stack.enter_context(patch.object(module, "logger", logger))
            stack.enter_context(patch.dict(sys.modules, {"pyrogram.raw.functions.account": account}))
            stack.enter_context(patch.object(sys, "argv", [
                "connect-session.py", "get_authorizations", "--session_path", "synthetic-private-value",
            ]))
            stack.enter_context(contextlib.redirect_stdout(output))
            stack.enter_context(contextlib.redirect_stderr(progress))
            if files is not None:
                stack.enter_context(patch.object(module, "LOG_MAX_FILES", files, create=True))
            if size is not None:
                stack.enter_context(patch.object(module, "LOG_MAX_BYTES", size, create=True))
            if intercept is not None:
                stack.enter_context(intercept(module))
            try:
                module.main()
            except SystemExit as error:
                code = error.code
            finally:
                paths = set(re.findall(r"\blog=(/[^\s]+)", progress.getvalue()))
                self.created.update(map(Path, paths))
                remaining = len(logger.handlers)
                # Model a process exit on the old implementation without altering its files.
                for handler in logger.handlers[:]:
                    handler.flush()
                    logger.removeHandler(handler)
                    if handler.stream is not progress:
                        handler.stream.close()
                    handler.close()
        self.assertEqual(len(paths), 1, progress.getvalue())
        path = Path(next(iter(paths)))
        return code, output.getvalue(), progress.getvalue(), path, remaining

    def test_closed_history_is_bounded_without_disabling_automatic_logs(self):
        paths = []
        for _ in range(70):
            code, output, progress, path, _ = self.invoke()
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(output), {"authorizations": []})
            self.assertIn("Started command=get_authorizations", progress)
            self.assertIn("Completed command=get_authorizations rc=0", progress)
            paths.append(path)
        retained = [path for path in paths if path.exists()]
        self.assertLessEqual(len(retained), 64, "closed per-call history has no retention bound")
        self.assertEqual(len(set(paths)), 70, "each invocation must retain a unique log identity")
        self.assertTrue(all(path.exists() for path in paths[-4:]), "latest diagnostics must survive")

    def test_log_namespace_is_private_and_handlers_leave_stderr_open(self):
        code, output, progress, path, remaining = self.invoke()
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output), {"authorizations": []})
        self.assertEqual(path.parent, self.directory)
        self.assertEqual(stat.S_IMODE(self.directory.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(remaining, 0, "owned logging handlers must be removed after completion")
        self.assertIn(str(path), progress)
        self.assertIn("Completed command=get_authorizations rc=0", path.read_text())

    def test_known_failure_preserves_json_status_and_sanitized_diagnostic(self):
        code, output, progress, path, _ = self.invoke(failure=True)
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(output)["error"], "AUTH_QUERY_FAILED")
        self.assertIn("Completed command=get_authorizations rc=1", progress)
        self.assertIn("Completed command=get_authorizations rc=1", path.read_text())
        self.assertNotIn("synthetic-private-value", progress + path.read_text())


    def pad(self, path, size):
        lines = path.read_text().splitlines(keepends=True)
        path.write_text(lines[0] + "safe diagnostic " + "x" * size + "\n" + "".join(lines[1:]))

    def test_byte_budget_prunes_closed_logs_even_when_all_are_fresh(self):
        paths = []
        for _ in range(10):
            _, _, _, path, _ = self.invoke(size=8192)
            self.pad(path, 1400)
            paths.append(path)
        _, _, _, current, _ = self.invoke(size=8192)
        paths.append(current)
        self.assertLessEqual(sum(path.stat().st_size for path in paths if path.exists()), 8192)
        self.assertTrue(all(path.exists() for path in paths[-4:]))

    def test_latest_failure_and_interrupted_log_are_retained_independently(self):
        old_failure = self.invoke(failure=True, files=8)[3]
        failure = self.invoke(failure=True, files=8)[3]
        old_unknown = self.invoke(files=8)[3]
        unknown = self.invoke(files=8)[3]
        for path in (old_unknown, unknown):
            path.write_text(path.read_text().splitlines()[0] + "\n")
        for _ in range(12):
            self.invoke(files=8)
        self.assertTrue(failure.exists(), "latest completed failure must remain")
        self.assertTrue(unknown.exists(), "latest interrupted evidence must remain")
        self.assertFalse(old_failure.exists(), "older failures are not protected forever")
        self.assertFalse(old_unknown.exists(), "older interrupted logs are not protected forever")
        self.assertLessEqual(sum(path.exists() for path in self.created), 8)

    @contextlib.contextmanager
    def active_log(self, path):
        child = subprocess.Popen(
            [sys.executable, "-B", "-c", (
                "import fcntl,sys; f=open(sys.argv[1],'r'); "
                "fcntl.flock(f,fcntl.LOCK_EX); print('locked',flush=True); sys.stdin.read()"
            ), str(path)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            self.assertEqual(child.stdout.readline(), "locked\n")
            yield
        finally:
            _, errors = child.communicate("release", timeout=5)
            self.assertEqual(child.returncode, 0, errors)

    def test_active_lock_survives_while_an_older_closed_peer_is_removed(self):
        active = self.invoke()[3]
        closed = self.invoke()[3]
        with self.active_log(active):
            for _ in range(12):
                self.invoke(files=8)
            self.assertTrue(active.exists())
            self.assertFalse(closed.exists())
        self.assertTrue(active.exists(), "release of the test lock must not itself delete evidence")

    def test_protected_only_byte_overage_warns_without_changing_result(self):
        failure = self.invoke(failure=True)[3]
        self.pad(failure, 9000)
        code, output, progress, current, _ = self.invoke(size=2048)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output), {"authorizations": []})
        self.assertIn("retention over limit", progress)
        self.assertTrue(failure.exists())
        self.assertTrue(current.exists())

    def test_foreign_symlink_and_hardlink_files_are_not_retention_victims(self):
        old = self.invoke()[3]
        hardlink = Path(self.temporary.name) / "owned-hardlink"
        os.link(old, hardlink)
        self.directory.mkdir(mode=0o700, exist_ok=True)
        foreign = self.directory / "unrelated.log"
        foreign.write_text("foreign evidence")
        target = Path(self.temporary.name) / "session-data"
        target.write_text("synthetic session sentinel")
        symlink = self.directory / "hypercal-connect-1-1.log"
        symlink.symlink_to(target)
        closed = self.invoke()[3]
        for _ in range(12):
            self.invoke(files=8)
        self.assertTrue(old.exists())
        self.assertTrue(hardlink.exists())
        self.assertEqual(foreign.read_text(), "foreign evidence")
        self.assertTrue(symlink.is_symlink())
        self.assertEqual(target.read_text(), "synthetic session sentinel")
        self.assertFalse(closed.exists())

    def test_replaced_inode_is_not_unlinked_after_opening_old_log(self):
        victim = self.invoke()[3]
        for _ in range(5):
            self.invoke()
        backup = Path(self.temporary.name) / "original-log"
        replaced = []
        @contextlib.contextmanager
        def replace_during_open(module):
            real_open = module.os.open
            def open_and_replace(path, flags, *args, **kwargs):
                fd = real_open(path, flags, *args, **kwargs)
                if Path(path).name == victim.name and not replaced:
                    victim.rename(backup)
                    victim.write_text("foreign replacement")
                    os.chmod(victim, 0o600)
                    replaced.append(True)
                return fd
            with patch.object(module.os, "open", side_effect=open_and_replace):
                yield
        self.invoke(files=5, intercept=replace_during_open)
        self.assertTrue(replaced, "fixture must exercise the real retention open")
        self.assertEqual(victim.read_text(), "foreign replacement")
        self.assertTrue(backup.exists())

    def test_symlink_namespace_is_refused_without_touching_target(self):
        target = Path(self.temporary.name) / "foreign-directory"
        target.mkdir(mode=0o700)
        (target / "keep").write_text("foreign evidence")
        self.directory.symlink_to(target, target_is_directory=True)
        with self.assertRaises(OSError):
            self.invoke()
        self.assertEqual(sorted(path.name for path in target.iterdir()), ["keep"])

    def test_retention_io_failure_preserves_result_and_sanitizes_warning(self):
        def fail_scan(module):
            return patch.object(module.os, "listdir", side_effect=OSError("synthetic-private-value"))
        for failure in (False, True):
            code, output, progress, path, remaining = self.invoke(failure=failure, intercept=fail_scan)
            self.assertEqual(code, int(failure))
            self.assertEqual(json.loads(output).get("error"), "AUTH_QUERY_FAILED" if failure else None)
            self.assertIn("Log retention deferred error_type=OSError", progress)
            self.assertNotIn("synthetic-private-value", progress + path.read_text())
            self.assertEqual(remaining, 0)

    def test_unexpected_failure_keeps_exit_two_and_complete_diagnostic(self):
        def fail_transport_constructor(module):
            return patch.object(module, "Client", side_effect=ValueError("synthetic-private-value"))
        code, output, progress, path, remaining = self.invoke(intercept=fail_transport_constructor)
        self.assertEqual(code, 2)
        self.assertEqual(output, "")
        structured_error = next(line for line in progress.splitlines() if line.startswith("{"))
        self.assertEqual(json.loads(structured_error), {"error": "UNEXPECTED", "message": "ValueError"})
        self.assertIn("Completed command=get_authorizations rc=2", path.read_text())
        self.assertNotIn("synthetic-private-value", progress + path.read_text())
        self.assertEqual(remaining, 0)

    def test_interrupt_is_unknown_and_never_claims_completed_success(self):
        def interrupt_transport_constructor(module):
            return patch.object(module, "Client", side_effect=KeyboardInterrupt)
        with self.assertRaises(KeyboardInterrupt):
            self.invoke(intercept=interrupt_transport_constructor)
        interrupted = next(iter(self.created))
        self.assertIn("Started command=get_authorizations", interrupted.read_text())
        self.assertNotIn("Completed command=", interrupted.read_text())
        for _ in range(12):
            self.invoke(files=8)
        self.assertTrue(interrupted.exists(), "latest interrupted evidence must survive later successes")

    def test_real_cli_preserves_known_failure_and_leaves_stderr_usable(self):
        repo = Path(__file__).resolve().parents[2]
        child_code = """import sys,types
from pathlib import Path
from unittest.mock import AsyncMock,patch
sys.path.insert(0,str(Path(sys.argv[1])/'test/python'))
from test_connect_session_commands import load,fake_client
client=fake_client(invoke=AsyncMock(return_value=types.SimpleNamespace(authorizations=[])))
client.connect.side_effect=ValueError('synthetic-private-value')
module=load(client)
module.LOG_DIRECTORY=Path(sys.argv[2])
account=types.ModuleType('pyrogram.raw.functions.account')
account.GetAuthorizations=lambda:None
sys.argv=['connect-session.py','get_authorizations','--session_path','synthetic-private-value']
with patch.dict(sys.modules,{'pyrogram.raw.functions.account':account}):
 try: module.main()
 finally: print('stderr-still-open',file=sys.stderr)
"""
        result = subprocess.run(
            [sys.executable, "-B", "-c", child_code, str(repo), str(self.directory)],
            capture_output=True, text=True, check=False, timeout=5,
            env={"PATH": os.environ.get("PATH", ""), "PYTHONDONTWRITEBYTECODE": "1"},
        )
        self.created.update(map(Path, re.findall(r"\blog=(/[^\s]+)", result.stderr)))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)["error"], "AUTH_QUERY_FAILED")
        self.assertIn("stderr-still-open", result.stderr)
        self.assertIn("Completed command=get_authorizations rc=1", result.stderr)
        self.assertNotIn("synthetic-private-value", result.stderr)


if __name__ == "__main__":
    unittest.main()
