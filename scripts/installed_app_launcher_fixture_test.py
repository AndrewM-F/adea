"""Bounded cleanup controls for the harmless launcher fixture."""

import errno
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from installed_app_launcher_fixture import run_fixture, run_fixture_process
from installed_app_package_stage import digest


class FixtureCleanupTests(unittest.TestCase):
    def test_failure_preserves_fixture_and_cleanup_observation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            fixture = root / "owned"
            fixture.mkdir(mode=0o700)
            launcher, bun, metadata = (
                root / name for name in ("launcher", "bun", "build.json")
            )
            launcher.write_bytes(b"launcher")
            bun.write_bytes(b"bun")
            metadata.write_text(
                json.dumps(
                    {
                        "mainProcess": "bun",
                        "electrobunVersion": "2.0.1",
                        "runtimeVersions": {"bun": "1.4.0"},
                    }
                )
            )

            def refused(*args, **kwargs):
                kwargs["observations"].extend(
                    [
                        {
                            "event": "started",
                            "pid": 123,
                            "session": 123,
                            "process_group": 123,
                        },
                        {
                            "event": "group_liveness_denied",
                            "errno": errno.EPERM,
                            "process_group": 123,
                        },
                    ]
                )
                raise RuntimeError(
                    "fixture process group termination could not be verified"
                )

            with (
                patch(
                    "installed_app_launcher_fixture.tempfile.mkdtemp",
                    return_value=str(fixture),
                ),
                patch(
                    "installed_app_launcher_fixture.run_fixture_process",
                    side_effect=refused,
                ),
                self.assertRaisesRegex(RuntimeError, "could not be verified"),
            ):
                run_fixture(
                    launcher,
                    digest(launcher),
                    bun,
                    digest(bun),
                    metadata,
                    digest(metadata),
                )
            events = json.loads((fixture / "cleanup-observation.json").read_text())[
                "events"
            ]
            self.assertEqual(events[-1]["errno"], errno.EPERM)
            self.assertEqual(events[-1]["process_group"], 123)

    def test_timeout_kills_launcher_group_and_descendant(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pidfile = root / "child.pid"
            code = (
                "import os,sys,time\n"
                "child=os.fork()\n"
                "if child == 0:\n"
                " open(sys.argv[1], 'w').write(str(os.getpid()))\n"
                " time.sleep(60)\n"
                "else:\n"
                " time.sleep(60)\n"
            )
            observations = []
            with self.assertRaises(subprocess.TimeoutExpired):
                run_fixture_process(
                    [sys.executable, "-c", code, str(pidfile)],
                    cwd=root,
                    env=dict(os.environ),
                    fds=(),
                    timeout=1,
                    observations=observations,
                )
            pid = int(pidfile.read_text())
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)
            self.assertEqual(
                [event["event"] for event in observations],
                [
                    "started",
                    "timeout",
                    "group_kill_returned",
                    "parent_reaped",
                    "group_absent",
                ],
            )
            self.assertEqual(observations[0]["pid"], observations[0]["process_group"])
            self.assertEqual(observations[0]["pid"], observations[0]["session"])

    def test_unavailable_group_liveness_is_a_refusal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            real_killpg = os.killpg
            observations = []

            def killpg(group, sig):
                if sig == 0:
                    raise PermissionError(errno.EPERM, "liveness unavailable")
                return real_killpg(group, sig)

            with (
                patch("installed_app_launcher_fixture.os.killpg", side_effect=killpg),
                self.assertRaisesRegex(
                    RuntimeError, "termination could not be verified"
                ),
            ):
                run_fixture_process(
                    [sys.executable, "-c", "import time; time.sleep(60)"],
                    cwd=root,
                    env=dict(os.environ),
                    fds=(),
                    timeout=1,
                    observations=observations,
                )
            self.assertEqual(observations[-1]["event"], "group_liveness_denied")
            self.assertEqual(observations[-1]["errno"], errno.EPERM)
            self.assertEqual(observations[-1]["process_group"], observations[0]["pid"])


if __name__ == "__main__":
    unittest.main()
