"""Real filesystem and descriptor controls; no native application is launched."""

import fcntl
import os
import select
import json
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from installed_app_native_lease import create_native_lease, run_with_native_lease
import installed_app_native_runner


class NativeLeaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="adea-native-lease-test-")
        self.parent = os.path.realpath(self.temp.name)
        self.lease = create_native_lease(self.parent)

    def tearDown(self):
        self.lease.close()
        self.temp.cleanup()

    def test_runner_forwards_owned_descriptors_and_refuses_lost_or_replaced_paths(self):
        bun = shutil.which("bun")
        if not bun:
            self.skipTest("Bun is unavailable")
        fixture = Path(__file__).with_name("installed-app-native-descriptor-fixture.ts")
        child = Path(self.parent, "synthetic-child")
        child.write_text(
            "#!/usr/bin/python3\nimport json, os\nprint(json.dumps([os.fstat(int(os.environ[k])).st_ino for k in ('ADEA_INSTALLED_ACCEPTANCE_PARENT_FD','ADEA_INSTALLED_ACCEPTANCE_ROOT_FD','ADEA_INSTALLED_ACCEPTANCE_LEASE_FD')]))\n"
        )
        child.chmod(0o700)
        env, fds = self.lease.native_bindings()

        def run(passed):
            return subprocess.run(
                [bun, str(fixture), str(child)],
                env={**os.environ, **env},
                pass_fds=passed,
                capture_output=True,
                text=True,
                timeout=10,
            )

        expected = [os.fstat(fd).st_ino for fd in fds]
        valid = run(fds)
        self.assertEqual(valid.returncode, 0, valid.stderr)
        self.assertEqual(json.loads(valid.stdout), expected)
        self.assertNotEqual(run(fds[:-1]).returncode, 0)
        # Any new entry in the root, here the retired CEF directory, is refused.
        Path(self.lease.root, "cef").mkdir(mode=0o700)
        self.assertNotEqual(run(fds).returncode, 0)

    def test_owned_parent_forwards_fresh_binding_and_waits_for_runner(self):
        receipt = Path(self.parent, "runner-receipt")
        code = """import fcntl, json, os, sys
keys=('PARENT_FD','ROOT_FD','LEASE_FD')
fds=[int(os.environ['ADEA_INSTALLED_ACCEPTANCE_'+k]) for k in keys]
root=os.environ['ADEA_INSTALLED_ACCEPTANCE_ROOT']
probe=os.open(os.path.join(root,'.native-lease'), os.O_RDONLY)
try:
    try: fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: pass
    else: raise AssertionError('parent did not hold lock')
finally: os.close(probe)
with open(sys.argv[1], 'w') as out: json.dump([root, [os.fstat(fd).st_ino for fd in fds]], out)
sys.exit(17)
"""
        result = run_with_native_lease(
            self.parent,
            [sys.executable, "-c", code, str(receipt)],
            env={"ADEA_INSTALLED_ACCEPTANCE_ROOT": "/stale"},
        )
        self.assertEqual(result, 17)
        root, identities = json.loads(receipt.read_text())
        self.assertNotEqual(root, "/stale")
        self.assertEqual(len(identities), 3)
        self.assertTrue(Path(root, ".native-lease").is_file())
        probe = os.open(Path(root, ".native-lease"), os.O_RDONLY)
        try:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(probe, fcntl.LOCK_UN)
        finally:
            os.close(probe)

    def test_owned_parent_preserves_root_when_runner_cannot_start(self):
        before = set(os.listdir(self.parent))
        with self.assertRaises(FileNotFoundError):
            run_with_native_lease(self.parent, ["/no-such-adea-runner"])
        created = set(os.listdir(self.parent)) - before
        self.assertEqual(len(created), 1)
        root = Path(self.parent, created.pop())
        probe = os.open(root / ".native-lease", os.O_RDONLY)
        try:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(probe, fcntl.LOCK_UN)
        finally:
            os.close(probe)

    def test_acceptance_parent_invokes_only_the_guarded_entry(self):
        arguments = [
            "runner",
            "--lease-parent",
            self.parent,
            "--app-bundle",
            "/candidate.app",
            "--profile-parent",
            self.parent,
            "--artifact",
            "/tmp/acceptance-result.json",
            "--receipt",
            "/tmp/receipt.json",
            "--receipt-sha256",
            "a" * 64,
            "--source-head",
            "b" * 40,
        ]
        with (
            patch.object(sys, "argv", arguments),
            patch(
                "installed_app_native_runner.shutil.which", return_value="/pinned/bun"
            ),
            patch(
                "installed_app_native_runner.run_with_native_lease", return_value=7
            ) as run,
            patch(
                "installed_app_native_runner.verify_package_receipt",
                return_value="c" * 64,
            ),
        ):
            self.assertEqual(installed_app_native_runner.main(), 7)
        parent, command = run.call_args.args
        self.assertEqual(parent, self.parent)
        self.assertEqual(command[0], "/pinned/bun")
        self.assertEqual(Path(command[1]).name, "installed-app-acceptance.ts")
        self.assertEqual(command[2:], arguments[3:9])
        self.assertEqual(run.call_args.kwargs["verified_library_sha256"], "c" * 64)

    def test_receipt_failure_refuses_before_creating_child_or_lease(self):
        arguments = [
            "runner",
            "--lease-parent",
            self.parent,
            "--app-bundle",
            "/candidate.app",
            "--profile-parent",
            self.parent,
            "--artifact",
            "/tmp/result",
            "--receipt",
            "/tmp/receipt",
            "--receipt-sha256",
            "a" * 64,
            "--source-head",
            "b" * 40,
        ]
        with (
            patch.object(sys, "argv", arguments),
            patch(
                "installed_app_native_runner.verify_package_receipt",
                side_effect=ValueError("bad receipt"),
            ),
            patch("installed_app_native_runner.run_with_native_lease") as run,
        ):
            with self.assertRaisesRegex(ValueError, "bad receipt"):
                installed_app_native_runner.main()
            run.assert_not_called()

    def test_only_verified_library_digest_is_passed_to_runner(self):
        receipt = Path(self.parent, "verified-digest")
        code = "import os,sys; open(sys.argv[1], 'w').write(os.environ['ADEA_INSTALLED_ACCEPTANCE_LIBRARY_SHA256'])"
        result = run_with_native_lease(
            self.parent,
            [sys.executable, "-c", code, str(receipt)],
            env={"ADEA_INSTALLED_ACCEPTANCE_LIBRARY_SHA256": "stale"},
            verified_library_sha256="d" * 64,
        )
        self.assertEqual(result, 0)
        self.assertEqual(receipt.read_text(), "d" * 64)
        with self.assertRaisesRegex(ValueError, "invalid verified"):
            run_with_native_lease(
                self.parent, [sys.executable], verified_library_sha256="stale"
            )

    def test_creation_refuses_collision_and_non_private_or_symlink_parent(self):
        with patch(
            "installed_app_native_lease.uuid.uuid4", return_value=self.lease.profile
        ):
            with self.assertRaises(FileExistsError):
                create_native_lease(self.parent)
        self.lease.validate()
        alias = Path(self.parent, "parent-alias")
        alias.symlink_to(self.parent, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "canonical"):
            create_native_lease(str(alias))
        alias.unlink()
        # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions - test setup making a temp dir unsafe on purpose, restored after
        os.chmod(self.parent, 0o755)
        with self.assertRaisesRegex(ValueError, "private and owned"):
            create_native_lease(self.parent)
        # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions - test setup making a temp dir unsafe on purpose, restored after
        os.chmod(self.parent, 0o700)

    def test_lease_excludes_an_independent_holder_and_is_inherited_by_a_child(self):
        self.lease.validate()
        code = """import fcntl, os, sys\np, r, l = map(int, sys.argv[1:])\nparent=os.environ['ADEA_INSTALLED_ACCEPTANCE_PARENT']\nroot=os.environ['ADEA_INSTALLED_ACCEPTANCE_ROOT']\nassert os.path.samestat(os.fstat(p), os.stat(parent, follow_symlinks=False))\nassert os.path.samestat(os.fstat(r), os.stat(os.path.basename(root), dir_fd=p, follow_symlinks=False))\nassert os.path.samestat(os.fstat(l), os.stat('.native-lease', dir_fd=r, follow_symlinks=False))\nprobe=os.open('.native-lease', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=r)\ntry:\n    try: fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)\n    except BlockingIOError: pass\n    else: raise AssertionError('another owner acquired the lease')\nfinally: os.close(probe)\n"""
        bindings, fds = self.lease.native_bindings()
        result = subprocess.run(
            [sys.executable, "-c", code, *(str(fd) for fd in fds)],
            pass_fds=fds,
            env=bindings,
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.lease.validate()

    def test_inherited_lease_survives_parent_close_until_owned_child_exits(self):
        bindings, fds = self.lease.native_bindings()
        child = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import sys; print('ready', flush=True); sys.stdin.read(1)",
            ],
            pass_fds=fds,
            env=bindings,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            readable, _, _ = select.select([child.stdout], [], [], 5)
            self.assertTrue(readable, "synthetic child did not start")
            self.assertEqual(child.stdout.readline().strip(), "ready")
            self.lease.close()
            probe = os.open(
                Path(self.lease.root, ".native-lease"), os.O_RDONLY | os.O_NOFOLLOW
            )
            try:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                child.stdin.write("x")
                child.stdin.flush()
                self.assertEqual(child.wait(timeout=5), 0)
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                fcntl.flock(probe, fcntl.LOCK_UN)
            finally:
                os.close(probe)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
            for stream in (child.stdin, child.stdout, child.stderr):
                if stream is not None:
                    stream.close()

    def test_closed_and_unlocked_leases_are_rejected(self):
        fcntl.flock(self.lease.lock_fd, fcntl.LOCK_UN)
        with self.assertRaisesRegex(ValueError, "not held"):
            self.lease.validate()
        self.lease.close()
        with self.assertRaisesRegex(ValueError, "closed"):
            self.lease.validate()

    def test_foreign_holder_cannot_substitute_for_the_original_lock(self):
        fcntl.flock(self.lease.lock_fd, fcntl.LOCK_UN)
        foreign = os.open(
            Path(self.lease.root, ".native-lease"), os.O_RDONLY | os.O_NOFOLLOW
        )
        try:
            fcntl.flock(foreign, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(ValueError, "another owner"):
                self.lease.validate()
        finally:
            fcntl.flock(foreign, fcntl.LOCK_UN)
            os.close(foreign)

    def test_nonempty_and_unowned_mode_are_rejected(self):
        # Repeated validation must observe entries added and removed after the
        # root descriptor was opened, including on Btrfs.
        self.lease.validate()
        path = Path(self.lease.root, "unknown")
        path.write_text("preserve")
        with self.assertRaisesRegex(ValueError, "unexpected entries"):
            self.lease.validate()
        self.assertEqual(path.read_text(), "preserve")
        path.unlink()
        self.lease.validate()
        # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions - test setup making a temp dir unsafe on purpose, restored after
        os.chmod(self.lease.root, 0o755)
        with self.assertRaisesRegex(ValueError, "not private and owned"):
            self.lease.validate()
        # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions - test setup making a temp dir unsafe on purpose, restored after
        os.chmod(self.lease.root, 0o700)

    def test_native_only_layout_has_no_cef_directory_or_descriptor(self):
        self.assertEqual(os.listdir(self.lease.root), [".native-lease"])
        bindings, fds = self.lease.native_bindings()
        self.assertEqual(len(fds), 3)
        self.assertNotIn("ADEA_INSTALLED_ACCEPTANCE_CEF_FD", bindings)

    def test_planted_symlink_is_rejected_without_touching_it(self):
        root = Path(self.lease.root)
        elsewhere = Path(self.parent, "elsewhere")
        elsewhere.mkdir(mode=0o700)
        (root / "cef").symlink_to(elsewhere, target_is_directory=True)
        with self.assertRaises(ValueError):
            self.lease.validate()
        self.assertTrue((root / "cef").is_symlink())
        self.assertTrue(elsewhere.is_dir())

    def test_replaced_root_and_lock_are_rejected(self):
        root = Path(self.lease.root)
        root.rename(root.with_name(root.name + "-old"))
        root.mkdir(mode=0o700)
        with self.assertRaisesRegex(ValueError, "replaced"):
            self.lease.validate()
        root.rmdir()
        root.with_name(root.name + "-old").rename(root)
        (root / ".native-lease").rename(root / ".native-lease-old")
        (root / ".native-lease").write_text("foreign")
        with self.assertRaises(ValueError):
            self.lease.validate()
        self.assertEqual((root / ".native-lease").read_text(), "foreign")


if __name__ == "__main__":
    unittest.main()
