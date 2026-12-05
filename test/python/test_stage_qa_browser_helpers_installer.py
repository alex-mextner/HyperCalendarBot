"""The helpers-only mode uses real Git/files/locks in an isolated fixture; no real account or network.

The inherited provisioning fakes create the old deployment. All subsequent assertions call the real installer
in helpers-only mode and prove it never dispatches a toolchain command or modifies protected installed state.
These regression cases are intended for the established Python CI suite, not manual execution on QA hosts.
"""

import hashlib
import json
import os
import shlex
import shutil
import stat

from test_stage_qa_browser_installer import InstallerCase, alive_lock_holder, write_exe


def snapshot(path):
    if not path.exists() and not path.is_symlink():
        return None
    result = {}
    for item in [path, *sorted(path.rglob("*"))] if path.is_dir() else [path]:
        relative = str(item.relative_to(path))
        mode = stat.S_IMODE(item.lstat().st_mode)
        if item.is_symlink():
            value = ("link", os.readlink(item), mode)
        elif item.is_file():
            value = ("file", hashlib.sha256(item.read_bytes()).hexdigest(), mode)
        else:
            value = ("directory", mode)
        result[relative] = value
    return result


class HelpersOnly(InstallerCase):
    def prepare_existing(self):
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stderr)
        # The deployed predecessor has only three helpers; the new one must not be a prerequisite for upgrading.
        (self.lib / "stage_onboarding.py").unlink()
        self.entry.write_text(
            self.entry.read_text().replace(
                "exec python3", "export AGENT_BROWSER_SOCKET_DIR=retained-ipc\nexec python3", 1
            )
        )
        self.auth = self.home / ".local/share/qa/fixture-session"
        self.auth.parent.mkdir(parents=True)
        self.auth.write_text("isolated-test-session")
        (self.tmp_dir / "retained").write_text("keep temporary-directory contents")
        self.log.unlink()

    def update_source(self):
        self.write_checkout("two")
        self.commit("reviewed helper update")
        self.publish()

    def helpers(self, **env):
        return self.install("--helpers-only", str(self.src), **env)

    def protected(self):
        return {
            str(path.relative_to(self.home)): snapshot(path)
            for path in (
                self.entry,
                self.config,
                self.npm_dir,
                self.chrome_libs,
                self.fonts,
                self.tmp_dir,
                self.home / ".agent-browser",
                self.home / ".local/bin",
                self.home / ".local/share/qa",
            )
        }

    def test_upgrades_old_library_only_and_rollback_preserves_protected_bytes_and_modes(self):
        self.prepare_existing()
        before = self.protected()
        old_library = snapshot(self.lib)
        self.update_source()
        result = self.helpers()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.protected(), before)
        self.assertEqual(self.calls(), [], "helpers-only must not invoke toolchain provisioning")
        self.assertEqual(
            sorted(p.name for p in self.lib.iterdir()),
            [
                "stage-qa-browser.py",
                "stage-smoke.py",
                "stage_onboarding.py",
                "stage_qa_common.py",
            ],
        )
        for item in self.lib.iterdir():
            self.assertEqual(item.read_bytes(), (self.src / "scripts" / item.name).read_bytes())
        backups = list(self.base.glob("lib.bak-*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(snapshot(backups[0]), old_library)
        self.assertFalse(list(self.entry.parent.glob("*.bak-*")))
        self.assertEqual(self.strays(), [])
        restored = self.rollback(result)
        self.assertEqual(restored.returncode, 0, restored.stderr)
        self.assertEqual(snapshot(self.lib), old_library)
        self.assertEqual(self.protected(), before)

    def test_refuses_fresh_install_without_provisioning_or_creating_files(self):
        result = self.helpers()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("existing deployment", result.stderr)
        self.assertEqual(self.calls(), [])
        self.assert_nothing_installed()
        self.assertFalse(self.lock.exists())

    def test_missing_existing_component_does_not_trigger_a_full_install(self):
        self.prepare_existing()
        for path in (
            self.entry,
            self.config,
            self.lib / "stage-smoke.py",
            self.home / ".local/bin/qa",
        ):
            with self.subTest(component=path.name):
                moved = path.with_name(path.name + ".held")
                path.rename(moved)
                try:
                    result = self.helpers()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(self.calls(), [])
                    self.assertEqual(self.backups(), [])
                    self.assertEqual(self.strays(), [])
                finally:
                    moved.rename(path)

    def test_symlinked_installed_components_are_refused(self):
        self.prepare_existing()
        for path in (self.lib, self.entry, self.config, self.lib / "stage_qa_common.py"):
            with self.subTest(component=path.name):
                moved = path.with_name(path.name + ".held")
                path.rename(moved)
                path.symlink_to(moved)
                try:
                    result = self.helpers()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("non-symlink", result.stderr)
                    self.assertEqual(self.calls(), [])
                    self.assertEqual(self.backups(), [])
                finally:
                    path.unlink()
                    moved.rename(path)

    def test_selected_uv_style_qa_symlink_is_kept_and_missing_selected_tool_is_refused(self):
        self.prepare_existing()
        target = self.home / "tools/selected-qa"
        target.parent.mkdir()
        write_exe(target, "#!/bin/sh\nexit 0\n")
        selected = self.home / "tools/qa"
        selected.symlink_to(target)
        config = json.loads(self.config.read_text())
        config["qa_bin"] = str(selected)
        self.config.write_text(json.dumps(config))
        before = self.protected()
        self.update_source()
        self.assertEqual(self.helpers().returncode, 0)
        self.assertTrue(selected.is_symlink())
        self.assertEqual(os.readlink(selected), str(target))
        self.assertEqual(self.protected(), before)
        for backup in self.base.glob("lib.bak-*"):
            shutil.rmtree(backup)
        target.unlink()
        result = self.helpers()
        self.assertNotEqual(
            result.returncode, 0, "the default qa must not replace a missing selected tool"
        )
        self.assertIn("not provisioned", result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.backups(), [])

    def test_other_configured_lock_is_refused_before_any_write(self):
        self.prepare_existing()
        config = json.loads(self.config.read_text())
        config["lock_file"] = str(self.home / "other.lock")
        self.config.write_text(json.dumps(config))
        before = self.protected()
        result = self.helpers()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("established lock", result.stderr)
        self.assertFalse((self.home / "other.lock").exists())
        self.assertEqual(self.protected(), before)
        self.assertEqual(self.calls(), [])

    def test_running_qa_prevents_swap_and_leaves_deployment_unchanged(self):
        self.prepare_existing()
        before = self.protected()
        old_library = snapshot(self.lib)
        fd = alive_lock_holder(self.lock)
        self.addCleanup(os.close, fd)
        self.update_source()
        result = self.helpers()
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertEqual(snapshot(self.lib), old_library)
        self.assertEqual(self.protected(), before)
        self.assertEqual(self.backups(), [])
        self.assertEqual(self.calls(), [])

    def test_failed_second_rename_restores_old_library_without_touching_protected_files(self):
        self.prepare_existing()
        before = self.protected()
        old_library = snapshot(self.lib)
        self.update_source()
        real_mv = shutil.which("mv")
        self.assertIsNotNone(real_mv)
        write_exe(
            self.bin / "mv",
            "#!/bin/bash\n"
            + f"if [[ ${{3:-}} == {shlex.quote(str(self.lib))}.new.* && ${{4:-}} == {shlex.quote(str(self.lib))} ]]; then exit 44; fi\n"
            + f'exec {shlex.quote(real_mv)} "$@"\n',
        )
        result = self.helpers()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("previous library was restored", result.stderr)
        self.assertEqual(snapshot(self.lib), old_library)
        self.assertEqual(self.protected(), before)
        self.assertEqual(self.backups(), [])
        self.assertEqual(self.strays(), [])
        self.assertEqual(self.calls(), [])

    def test_installer_and_helper_must_be_committed_and_executed_from_reviewed_bytes(self):
        self.prepare_existing()
        for relative in ("scripts/stage_onboarding.py", "scripts/install-stage-qa-browser.sh"):
            with self.subTest(relative=relative):
                path = self.src / relative
                original = path.read_text()
                path.write_text(original + "\n# unreviewed\n")
                try:
                    result = self.helpers()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("uncommitted", result.stderr)
                finally:
                    path.write_text(original)
        self.script.write_text(self.script.read_text() + "\n# outside the reviewed source\n")
        result = self.helpers()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("running installer differs", result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.backups(), [])

    def test_unknown_duplicate_or_misplaced_flags_are_refused(self):
        for args in (
            ("--unknown",),
            ("--helpers-only", "--helpers-only"),
            (str(self.src), "--helpers-only"),
            ("--helpers-only", str(self.src), "extra"),
        ):
            with self.subTest(args=args):
                result = self.install(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("usage", result.stderr)
                self.assertEqual(self.calls(), [])
                self.assert_nothing_installed()
