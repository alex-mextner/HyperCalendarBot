"""Log retention: verified archival compression without archive pruning."""

import gzip
import os
import stat

from log_retention_support import DAY, Workspace, ample_free


class CompressionTests(Workspace):
    def setUp(self):
        super().setUp()
        # This fixture owns every synthetic file and opens no writer descriptors.
        self.lr.open_file_identities = lambda: set()

    def test_old_plain_log_is_gzipped_readable_mode_and_mtime_preserved(self):
        content = os.urandom(64) * 100
        path = self.make_file("app__rotated.log", 0, 3 * DAY, content=content)
        os.chmod(path, 0o640)
        mtime = path.stat().st_mtime_ns

        report = self.lr.apply(
            self.root, self.cfg(gzip_after_seconds=DAY), free_fn=ample_free, now=self.now
        )

        gz = self.root / "app__rotated.log.gz"
        self.assertFalse(path.exists())
        with gzip.open(gz, "rb") as opened:
            self.assertEqual(opened.read(), content)
        self.assertEqual(stat.S_IMODE(gz.stat().st_mode), 0o640)
        self.assertEqual(gz.stat().st_mtime_ns, mtime)
        self.assertEqual(
            [os.path.basename(a.path) for a in report.actions if a.kind == "compressed"],
            ["app__rotated.log"],
        )
        self.assertEqual(self.names(), ["app__rotated.log.gz"])

    def test_original_is_removed_only_after_the_gzip_verifies(self):
        path = self.make_file("app__rotated.log", 500, 3 * DAY)
        seen = {}

        def verify(gz_path, source_path):
            seen["source_exists"] = os.path.exists(source_path)
            seen["gz_exists"] = os.path.exists(gz_path)
            return True

        self.lr.gzip_in_place(str(path), verify=verify)

        self.assertEqual(seen, {"source_exists": True, "gz_exists": True})
        self.assertFalse(path.exists())

    def test_failed_verification_keeps_the_original_and_leaves_no_gzip_behind(self):
        path = self.make_file("app__rotated.log", 500, 3 * DAY)
        before = path.read_bytes()

        with self.assertRaises(self.lr.CompressionError):
            self.lr.gzip_in_place(str(path), verify=lambda gz, src: False)

        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(self.names(), ["app__rotated.log"])

    def test_verify_that_raises_keeps_the_original_too(self):
        path = self.make_file("app__rotated.log", 500, 3 * DAY)

        def verify(gz, src):
            raise OSError("read back failed")

        with self.assertRaises(OSError):
            self.lr.gzip_in_place(str(path), verify=verify)

        self.assertEqual(self.names(), ["app__rotated.log"])

    def test_apply_reports_a_failed_compression_and_keeps_the_original(self):
        path = self.make_file("app__rotated.log", 500, 3 * DAY)

        def broken(_path):
            raise OSError("disk full")

        report = self.lr.apply(
            self.root,
            self.cfg(gzip_after_seconds=DAY),
            free_fn=ample_free,
            now=self.now,
            compress=broken,
        )

        self.assertTrue(path.exists())
        failed = [a for a in report.actions if a.kind == "compress-failed"]
        self.assertEqual(
            [(os.path.basename(a.path), a.detail) for a in failed],
            [("app__rotated.log", "OSError")],
        )
        self.assertEqual(report.exit_code, 0)

    def test_existing_gzip_target_is_never_overwritten(self):
        path = self.make_file("app__rotated.log", 500, 3 * DAY)
        (self.root / "app__rotated.log.gz").write_bytes(b"precious")

        with self.assertRaises(FileExistsError):
            self.lr.gzip_in_place(str(path))

        self.assertEqual((self.root / "app__rotated.log.gz").read_bytes(), b"precious")
        self.assertTrue(path.exists())

    def test_large_young_file_is_gzipped_by_size_but_a_file_modified_minutes_ago_is_not(self):
        self.make_file("big__rotated.log", 0, 10 * 60, content=b"x" * 5000)
        self.make_file("active__rotated.log", 5000, 60)

        self.lr.apply(self.root, self.cfg(max_file_bytes=1000), free_fn=ample_free, now=self.now)

        self.assertEqual(self.names(), ["active__rotated.log", "big__rotated.log.gz"])

    def test_plain_files_inside_evidence_dirs_are_gzipped_and_the_dir_mtime_is_kept(self):
        directory = self.make_dir("release-1", {"deploy.log": 400, "notes.txt": 400}, 3 * DAY)
        mtime = directory.stat().st_mtime_ns

        self.lr.apply(self.root, self.cfg(gzip_after_seconds=DAY), free_fn=ample_free, now=self.now)

        self.assertEqual(
            sorted(p.name for p in directory.iterdir()), ["deploy.log.gz", "notes.txt.gz"]
        )
        self.assertEqual(directory.stat().st_mtime_ns, mtime)

    def test_already_compressed_files_are_not_compressed_again(self):
        self.make_dir("release-1", {"deploy.log.gz": 400}, 3 * DAY)

        self.lr.apply(self.root, self.cfg(gzip_after_seconds=DAY), free_fn=ample_free, now=self.now)

        self.assertEqual([p.name for p in (self.root / "release-1").iterdir()], ["deploy.log.gz"])
