"""Crash/restart tests use only harmless Python processes and private temp roots."""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from installed_app_canary_guardian import Guardian, quarantined_roots


class GuardianTests(unittest.TestCase):
    def test_marker_survives_guardian_abrupt_exit_and_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = str(Path(directory).resolve())
            script = (
                "from installed_app_canary_guardian import Guardian\n"
                "import os,sys\n"
                "g=Guardian.arm(sys.argv[1])\n"
                "print(g.lease.name, flush=True)\n"
                "os._exit(0)\n"
            )
            result = subprocess.run(
                [sys.executable, "-c", script, parent],
                cwd=str(Path(__file__).resolve().parent),
                capture_output=True,
                text=True,
                timeout=10,
                check=True,
            )
            name = result.stdout.strip()
            self.assertIn(name, quarantined_roots(parent))
            self.assertTrue((Path(parent) / name).is_dir())
            # A fresh arm always creates a new root; it never adopts the old one.
            guardian = Guardian.arm(parent)
            try:
                self.assertNotEqual(guardian.lease.name, name)
                self.assertEqual(len(quarantined_roots(parent)), 2)
            finally:
                guardian.close()

    def test_sync_failure_refuses_to_arm_and_preserves_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = str(Path(directory).resolve())
            with patch(
                "installed_app_canary_guardian.os.fsync",
                side_effect=OSError("sync failed"),
            ):
                with self.assertRaisesRegex(OSError, "sync failed"):
                    Guardian.arm(parent)
            self.assertEqual(len(quarantined_roots(parent)), 1)
            self.assertEqual(len(list(Path(parent).glob("adea-acceptance-*"))), 1)

    def test_close_does_not_remove_marker(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = str(Path(directory).resolve())
            guardian = Guardian.arm(parent)
            name = guardian.lease.name
            guardian.close()
            self.assertIn(name, quarantined_roots(parent))

    def test_partial_root_is_quarantined_without_a_marker(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory).resolve()
            name = "adea-acceptance-00000000-0000-4000-8000-000000000000"
            (parent / name).mkdir(mode=0o700)
            self.assertEqual(quarantined_roots(str(parent)), {name})

    def test_restart_scan_rejects_nonprivate_parent(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory).resolve()
            parent.chmod(0o755)
            with self.assertRaises(ValueError):
                quarantined_roots(str(parent))


if __name__ == "__main__":
    unittest.main()
