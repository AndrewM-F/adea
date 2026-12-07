"""Synthetic checks only: no app, subprocess, network, or process signaling."""

import json
import hashlib
import os
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from installed_app_direct_canary import (
    CleanupReceipt,
    MAX_EVENTS,
    checked_package,
    child_environment,
    run_direct_canary,
    simulate_owned_group,
    OwnedGroupProcessOps,
    GuardedSyntheticRun,
)


class DirectCanaryTests(unittest.TestCase):
    def test_execution_is_unconditionally_refused(self):
        with self.assertRaisesRegex(RuntimeError, "not admitted"):
            run_direct_canary()

    def test_package_verification_is_delegated_and_failure_propagates(self):
        args = (Path("/receipt"), "a" * 64, "b" * 40, Path("/bundle"))
        with patch(
            "installed_app_direct_canary.verify_package_receipt", return_value="c" * 64
        ) as verify:
            self.assertEqual(checked_package(*args), "c" * 64)
            verify.assert_called_once_with(*args)
        with patch(
            "installed_app_direct_canary.verify_package_receipt",
            side_effect=ValueError("mismatch"),
        ):
            with self.assertRaisesRegex(ValueError, "mismatch"):
                checked_package(*args)

    def test_environment_uses_private_directories_and_validated_lease(self):
        with tempfile.TemporaryDirectory() as directory:
            home = str(Path(directory).resolve())
            lease = Mock()
            lease.native_bindings.return_value = (
                {"ADEA_INSTALLED_ACCEPTANCE_ROOT": "owned"},
                (3, 4, 5, 6),
            )
            with patch.dict(
                os.environ,
                {"AWS_SECRET_ACCESS_KEY": "secret", "HTTPS_PROXY": "production"},
            ):
                env = child_environment(home, home, lease, "a" * 64)
            self.assertNotIn("AWS_SECRET_ACCESS_KEY", env)
            self.assertNotIn("HTTPS_PROXY", env)
            self.assertEqual(env["ADEA_INSTALLED_ACCEPTANCE_ROOT"], "owned")
            lease.native_bindings.assert_called_once_with()
            # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions - test setup making a temp dir unsafe on purpose, restored after
            os.chmod(home, 0o755)
            with self.assertRaisesRegex(ValueError, "private owned"):
                child_environment(home, home, lease, "a" * 64)

    def test_environment_rejects_symlink_and_lease_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            link = root / "link"
            link.symlink_to(root, target_is_directory=True)
            lease = Mock()
            with self.assertRaisesRegex(ValueError, "canonical"):
                child_environment(str(link), str(root), lease, "a" * 64)
            lease.native_bindings.side_effect = ValueError("lost lease")
            with self.assertRaisesRegex(ValueError, "lost lease"):
                child_environment(str(root), str(root), lease, "a" * 64)

    def test_unverified_cleanup_retains_lease_and_receipt(self):
        lease = Mock()
        receipt = CleanupReceipt(lease)
        receipt.record("started")
        receipt.record("shutdown_timeout")
        self.assertFalse(receipt.finish(child_reaped=True, group_absent=False))
        lease.close.assert_not_called()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cleanup.json"
            receipt.retain(path)
            self.assertEqual(
                json.loads(path.read_text())["events"][-1], "group_unverified"
            )
            with self.assertRaises(FileExistsError):
                receipt.retain(path)
        # No process lookup or signaling is performed even for an old orphan.

    def test_verified_cleanup_closes_only_after_both_proofs(self):
        lease = Mock()
        receipt = CleanupReceipt(lease)
        self.assertFalse(receipt.finish(child_reaped=False, group_absent=True))
        lease.close.assert_not_called()
        self.assertTrue(receipt.finish(child_reaped=True, group_absent=True))
        lease.close.assert_called_once_with()

    def test_synthetic_owned_group_passes_descriptors_and_retains_on_uncertainty(self):
        lease = Mock()
        lease.native_bindings.return_value = ({"binding": "owned"}, (3, 4, 5, 6))
        ops = Mock()
        ops.spawn.return_value = object()
        ops.wait.side_effect = [False, True]
        ops.group_absent.return_value = False
        receipt = CleanupReceipt(lease)
        self.assertFalse(
            simulate_owned_group(
                lease,
                "/fixture/launcher",
                {"binding": "owned"},
                ops,
                receipt,
                startup_timeout=1,
                shutdown_timeout=2,
            )
        )
        ops.spawn.assert_called_once_with(
            "/fixture/launcher",
            env={"binding": "owned"},
            pass_fds=(3, 4, 5, 6),
            start_new_session=True,
        )
        ops.group_absent.assert_called_once()
        lease.close.assert_not_called()
        self.assertEqual(receipt.events[-1], "group_unverified")

    def test_synthetic_liveness_error_is_not_retried(self):
        lease = Mock()
        lease.native_bindings.return_value = ({}, (3, 4, 5, 6))
        ops = Mock()
        ops.wait.return_value = True
        ops.group_absent.side_effect = PermissionError("unavailable")
        receipt = CleanupReceipt(lease)
        with self.assertRaises(PermissionError):
            simulate_owned_group(
                lease,
                "/fixture/launcher",
                {},
                ops,
                receipt,
                startup_timeout=1,
                shutdown_timeout=2,
            )
        ops.group_absent.assert_called_once()
        lease.close.assert_not_called()
        self.assertEqual(receipt.events[-1], "group_unverified")

    def test_harmless_os_child_is_reaped_but_group_remains_unverified(self):
        # sys.executable without arguments exits immediately. No native app,
        # process-group liveness probe or signal is involved in this case.
        lease = Mock()
        lease.native_bindings.return_value = ({}, ())
        receipt = CleanupReceipt(lease)
        with patch("installed_app_direct_canary.os.killpg") as killpg:
            result = simulate_owned_group(
                lease,
                sys.executable,
                {},
                OwnedGroupProcessOps(),
                receipt,
                startup_timeout=5,
                shutdown_timeout=1,
            )
        self.assertFalse(result)
        self.assertEqual(receipt.events, ["started", "exited", "group_unverified"])
        killpg.assert_not_called()
        lease.close.assert_not_called()

    def test_guarded_real_harmless_child_keeps_quarantine_and_lease(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = str(Path(directory).resolve())
            run = GuardedSyntheticRun(parent)
            lease = run.guardian.lease
            env, _ = lease.native_bindings()
            try:
                self.assertFalse(
                    run.run(
                        sys.executable,
                        env,
                        OwnedGroupProcessOps(),
                        startup_timeout=5,
                        shutdown_timeout=1,
                    )
                )
                self.assertFalse(lease.closed)
                self.assertTrue(
                    (Path(parent) / ("quarantine-" + lease.name + ".json")).exists()
                )
                path = Path(parent) / ("cleanup-" + lease.name + ".json")
                self.assertFalse(json.loads(path.read_text())["verified"])
                with self.assertRaisesRegex(RuntimeError, "already attempted"):
                    run.run(
                        sys.executable,
                        env,
                        OwnedGroupProcessOps(),
                        startup_timeout=1,
                        shutdown_timeout=1,
                    )
            finally:
                # Synthetic child has exited; explicit test teardown only.
                run.guardian.close()

    def test_guarded_spawn_failure_retains_lease_and_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = str(Path(directory).resolve())
            run = GuardedSyntheticRun(parent)
            lease = run.guardian.lease
            env, _ = lease.native_bindings()
            ops = Mock()
            ops.spawn.side_effect = OSError("spawn failed")
            try:
                with self.assertRaisesRegex(OSError, "spawn failed"):
                    run.run("/fixture", env, ops, startup_timeout=1, shutdown_timeout=1)
                self.assertFalse(lease.closed)
                path = Path(parent) / ("cleanup-" + lease.name + ".json")
                self.assertEqual(
                    json.loads(path.read_text())["events"], ["group_unverified"]
                )
            finally:
                run.guardian.close()

    def test_verified_preflight_refuses_occupied_port_before_spawn(self):
        with tempfile.TemporaryDirectory() as directory, socket.socket() as listener:
            parent = Path(directory).resolve()
            bundle = parent / "Bundle.app"
            target = bundle / "Contents/Resources/app/client/adea-desktop-target.json"
            target.parent.mkdir(parents=True)
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            target.write_text(
                json.dumps({"mode": "local", "cloudOrigin": f"http://127.0.0.1:{port}"})
            )
            run = GuardedSyntheticRun(str(parent))
            ops = Mock()
            try:
                with patch(
                    "installed_app_direct_canary.checked_package", return_value="a" * 64
                ):
                    with self.assertRaises(OSError):
                        run.run_verified(
                            parent / "receipt",
                            "a" * 64,
                            "b" * 40,
                            bundle,
                            port,
                            12345 if port != 12345 else 12346,
                            str(parent),
                            str(parent),
                            "/fixture",
                            ops,
                            startup_timeout=1,
                            shutdown_timeout=1,
                        )
                ops.spawn.assert_not_called()
                self.assertFalse(run.guardian.lease.closed)
                self.assertTrue(
                    (parent / ("cleanup-" + run.guardian.lease.name + ".json")).exists()
                )
            finally:
                run.guardian.close()

    def test_shell_port_is_valid_distinct_and_passed_to_child(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory).resolve()
            bundle = parent / "Bundle.app"
            target = bundle / "Contents/Resources/app/client/adea-desktop-target.json"
            target.parent.mkdir(parents=True)
            target.write_text(
                json.dumps({"mode": "local", "cloudOrigin": "http://127.0.0.1:12345"})
            )
            for shell_port in (0, 65536, 12345, True):
                run = GuardedSyntheticRun(str(parent))
                ops = Mock()
                try:
                    with patch(
                        "installed_app_direct_canary.checked_package",
                        return_value="a" * 64,
                    ):
                        with self.assertRaisesRegex(ValueError, "shell port"):
                            run.run_verified(
                                parent / "receipt",
                                "a" * 64,
                                "b" * 40,
                                bundle,
                                12345,
                                shell_port,
                                str(parent),
                                str(parent),
                                "/fixture",
                                ops,
                                startup_timeout=1,
                                shutdown_timeout=1,
                            )
                    ops.spawn.assert_not_called()
                    self.assertFalse(run.guardian.lease.closed)
                finally:
                    run.guardian.close()
            run = GuardedSyntheticRun(str(parent))
            ops = Mock()
            ops.wait.return_value = True
            ops.group_absent.return_value = False
            stub = Mock()
            stub.healthy.return_value = True
            try:
                with (
                    patch(
                        "installed_app_direct_canary.checked_package",
                        return_value="a" * 64,
                    ),
                    patch(
                        "installed_app_direct_canary.OwnedLoopbackStub",
                        return_value=stub,
                    ),
                ):
                    self.assertFalse(
                        run.run_verified(
                            parent / "receipt",
                            "a" * 64,
                            "b" * 40,
                            bundle,
                            12345,
                            12346,
                            str(parent),
                            str(parent),
                            "/fixture",
                            ops,
                            startup_timeout=1,
                            shutdown_timeout=1,
                        )
                    )
                self.assertEqual(
                    ops.spawn.call_args.kwargs["env"]["ADEA_SHELL_PORT"], "12346"
                )
                self.assertNotIn("PORT", ops.spawn.call_args.kwargs["env"])
                stub.close.assert_not_called()
            finally:
                run.guardian.close()

    def test_stub_closed_when_later_preflight_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory).resolve()
            bundle = parent / "Bundle.app"
            target = bundle / "Contents/Resources/app/client/adea-desktop-target.json"
            target.parent.mkdir(parents=True)
            target.write_text(
                json.dumps({"mode": "local", "cloudOrigin": "http://127.0.0.1:12345"})
            )
            run = GuardedSyntheticRun(str(parent))
            stub = Mock()
            stub.healthy.return_value = True
            try:
                with (
                    patch(
                        "installed_app_direct_canary.checked_package",
                        return_value="a" * 64,
                    ),
                    patch(
                        "installed_app_direct_canary.OwnedLoopbackStub",
                        return_value=stub,
                    ),
                    patch(
                        "installed_app_direct_canary.child_environment",
                        side_effect=ValueError("bad home"),
                    ),
                ):
                    with self.assertRaisesRegex(ValueError, "bad home"):
                        run.run_verified(
                            parent / "receipt",
                            "a" * 64,
                            "b" * 40,
                            bundle,
                            12345,
                            12346,
                            str(parent),
                            str(parent),
                            "/fixture",
                            Mock(),
                            startup_timeout=1,
                            shutdown_timeout=1,
                        )
                stub.close.assert_called_once_with()
                self.assertFalse(run.guardian.lease.closed)
            finally:
                run.guardian.close()

    def test_events_are_bounded(self):
        receipt = CleanupReceipt(Mock())
        for _ in range(MAX_EVENTS):
            receipt.record("started")
        with self.assertRaises(ValueError):
            receipt.record("started")


if __name__ == "__main__":
    unittest.main()


class RealAdmissionTests(unittest.TestCase):
    def test_empty_allowlist_refuses_before_guardian_and_spawn(self):
        from installed_app_direct_canary import run_reviewed_artifact

        with patch("installed_app_direct_canary.Guardian.arm") as arm:
            with self.assertRaisesRegex(RuntimeError, "not admitted"):
                run_reviewed_artifact(
                    parent="/tmp",
                    receipt_path=Path("/receipt"),
                    receipt_sha256="a" * 64,
                    source_head="b" * 40,
                    bundle=Path("/bundle"),
                    expected_port=12345,
                    shell_port=12346,
                    startup_timeout=1,
                    shutdown_timeout=1,
                )
            arm.assert_not_called()

    def test_reviewed_candidate_derives_launcher_and_records_unverified_output(self):
        import installed_app_direct_canary as module

        with tempfile.TemporaryDirectory() as directory:
            bundle = Path(directory).resolve()
            key = ("a" * 64, "b" * 40, str(bundle))
            run = Mock()
            run.guardian.lease.parent = str(bundle)
            run.guardian.lease.name = "fixture"
            run.run_verified.return_value = False
            with (
                patch.object(module, "_checked_runner_revision", return_value="d" * 40),
                patch.object(module, "consume_admission"),
                patch.object(module, "checked_package", return_value="e" * 64),
                patch.object(module, "GuardedSyntheticRun", return_value=run),
                patch.object(
                    module,
                    "_fresh_run_directories",
                    return_value=(str(bundle), str(bundle)),
                ),
            ):
                actual, result = module.run_reviewed_artifact(
                    parent=str(bundle),
                    receipt_path=bundle / "receipt",
                    receipt_sha256=key[0],
                    source_head=key[1],
                    bundle=bundle,
                    expected_port=12345,
                    shell_port=12346,
                    startup_timeout=1,
                    shutdown_timeout=1,
                    record_path=bundle / "admission",
                    record_sha256="f" * 64,
                )
            self.assertIs(actual, run)
            self.assertFalse(result)
            self.assertEqual(
                run.run_verified.call_args.args[8],
                str(bundle / "Contents/MacOS/launcher"),
            )
            observation = json.loads(
                (bundle / "startup-fixture.observation.json").read_text()
            )
            self.assertEqual(observation["native_readiness"], "unverified")

    def test_candidate_capture_caps_output_and_marks_text_unverified(self):
        import io
        import installed_app_direct_canary as module

        with tempfile.TemporaryDirectory() as directory:
            ops = module._ReviewedChildOps("/fixture/launcher")
            child = Mock()
            child.stdout = io.BytesIO(
                b'adea-installed-acceptance-sdk-partition-evidence {"contract":"c","profileId":"p","sdkViewRenderer":"native","sdkViewId":1,"sdkViewPartition":"q","sdkCreateReturned":true}\n'
                + b"x" * 70000
            )
            child.stderr = io.BytesIO(b"")
            with patch.object(module.subprocess, "Popen", return_value=child) as spawn:
                ops.spawn(
                    "/fixture/launcher",
                    env={"HOME": "/fixture"},
                    pass_fds=(),
                    start_new_session=True,
                )
            self.assertEqual(
                spawn.call_args.kwargs["env"]["ADEA_INSTALLED_CANARY_ADMITTED"], "1"
            )
            ops.persist(Path(directory), "fixture")
            self.assertEqual(
                (Path(directory) / "startup-fixture.stdout").stat().st_size, 65536
            )
            observation = json.loads(
                (Path(directory) / "startup-fixture.observation.json").read_text()
            )
            self.assertTrue(observation["sdk_marker_observed"])
            self.assertEqual(
                observation["sdk_marker_authentication"], "unverified textual output"
            )
            self.assertTrue(observation["truncated"]["stdout"])

    def test_real_harmless_output_is_bounded(self):
        import installed_app_direct_canary as module

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            launcher = root / "fixture"
            launcher.write_text(
                "#!" + sys.executable + '\nimport sys\nsys.stdout.write("x" * 100000)\n'
            )
            launcher.chmod(0o700)
            ops = module._ReviewedChildOps(str(launcher))
            child = ops.spawn(
                str(launcher),
                env={"HOME": str(root)},
                pass_fds=(),
                start_new_session=True,
            )
            self.assertTrue(ops.wait(child, 5))
            ops.persist(root, "fixture")
            self.assertEqual((root / "startup-fixture.stdout").stat().st_size, 65536)
            observation = json.loads(
                (root / "startup-fixture.observation.json").read_text()
            )
            self.assertTrue(observation["truncated"]["stdout"])
            self.assertFalse(observation["sdk_marker_observed"])

    def test_candidate_adapter_refuses_another_launcher(self):
        import installed_app_direct_canary as module

        with patch.object(module.subprocess, "Popen") as spawn:
            with self.assertRaisesRegex(ValueError, "launcher differs"):
                module._ReviewedChildOps("/fixture").spawn(
                    "/other", env={}, pass_fds=(), start_new_session=True
                )
            spawn.assert_not_called()

    def test_output_persistence_failure_keeps_original_failure_and_guardian(self):
        import installed_app_direct_canary as module

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            key = ("a" * 64, "b" * 40, str(root))
            run = Mock()
            run.guardian.lease.parent = str(root)
            run.guardian.lease.name = "fixture"
            run.run_verified.side_effect = ValueError("original failure")
            with (
                patch.object(module, "_checked_runner_revision", return_value="d" * 40),
                patch.object(module, "consume_admission"),
                patch.object(module, "checked_package", return_value="e" * 64),
                patch.object(module, "GuardedSyntheticRun", return_value=run),
                patch.object(
                    module._ReviewedChildOps,
                    "persist",
                    side_effect=OSError("disk failure"),
                ),
                patch.object(
                    module,
                    "_fresh_run_directories",
                    return_value=(str(root), str(root)),
                ),
            ):
                with self.assertRaises(module.ReviewedRunError) as caught:
                    module.run_reviewed_artifact(
                        parent=str(root),
                        receipt_path=root / "receipt",
                        receipt_sha256=key[0],
                        source_head=key[1],
                        bundle=root,
                        expected_port=12345,
                        shell_port=12346,
                        startup_timeout=1,
                        shutdown_timeout=1,
                        record_path=root / "admission",
                        record_sha256="f" * 64,
                    )
            self.assertEqual(str(caught.exception.__cause__), "original failure")
            self.assertEqual(str(caught.exception.output_error), "disk failure")
            self.assertIs(caught.exception.run, run)

    def test_fresh_run_directories_never_reuse_existing_entry(self):
        import installed_app_direct_canary as module

        with tempfile.TemporaryDirectory() as directory:
            parent = str(Path(directory).resolve())
            guardian = module.Guardian.arm(parent)
            try:
                home, data = module._fresh_run_directories(guardian.lease)
                self.assertNotEqual(home, data)
                self.assertEqual(os.stat(home).st_mode & 0o777, 0o700)
                sentinel = Path(home) / "preserved"
                sentinel.write_text("unchanged")
                with self.assertRaises(FileExistsError):
                    module._fresh_run_directories(guardian.lease)
                self.assertEqual(sentinel.read_text(), "unchanged")
            finally:
                guardian.close()


class AdmissionRecordTests(unittest.TestCase):
    def _tuple(self, root):
        return {
            "runner_revision": "a" * 40,
            "bundle": str(root),
            "parent": str(root),
            "receipt_sha256": "b" * 64,
            "source_head": "c" * 40,
            "stub_port": 12345,
            "shell_port": 12346,
            "startup_timeout": 5,
            "shutdown_timeout": 2,
        }

    def test_consume_once_and_reject_mismatch_duplicate_and_symlink(self):
        from installed_app_direct_canary import consume_admission

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            values = self._tuple(root)
            record = root / "admission.json"
            record.write_text(json.dumps(values))
            record.chmod(0o600)
            digest = hashlib.sha256(record.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, "mismatch"):
                consume_admission(record, digest, {**values, "shell_port": 12347})
            link = root / "link"
            link.symlink_to(record)
            with self.assertRaises(OSError):
                consume_admission(link, digest, values)
            record.write_text('{"runner_revision":"x","runner_revision":"y"}')
            bad_digest = hashlib.sha256(record.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, "duplicate"):
                consume_admission(record, bad_digest, values)
            record.write_text(json.dumps(values))
            consume_admission(record, digest, values)
            with self.assertRaises((ValueError, FileExistsError)):
                consume_admission(record, digest, values)
            copied = root / "copy.json"
            copied.write_bytes(record.read_bytes())
            copied.chmod(0o600)
            with self.assertRaises(FileExistsError):
                consume_admission(copied, digest, values)
            self.assertTrue((root / ("admission-consumed-" + digest)).exists())

    def test_concurrent_consume_has_one_winner(self):
        from concurrent.futures import ThreadPoolExecutor
        from installed_app_direct_canary import consume_admission

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            values = self._tuple(root)
            record = root / "admission.json"
            record.write_text(json.dumps(values))
            record.chmod(0o600)
            digest = hashlib.sha256(record.read_bytes()).hexdigest()

            def attempt():
                try:
                    consume_admission(record, digest, values)
                    return True
                except (FileExistsError, ValueError):
                    return False

            with ThreadPoolExecutor(max_workers=2) as pool:
                self.assertEqual(
                    sorted(pool.map(lambda _: attempt(), range(2))), [False, True]
                )

    def test_record_digest_permissions_and_hardlinks_fail_closed(self):
        from installed_app_direct_canary import consume_admission

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            values = self._tuple(root)
            record = root / "admission.json"
            record.write_text(json.dumps(values))
            record.chmod(0o600)
            digest = hashlib.sha256(record.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                consume_admission(record, "0" * 64, values)
            record.chmod(0o644)
            with self.assertRaisesRegex(ValueError, "private single-link"):
                consume_admission(record, digest, values)
            record.chmod(0o600)
            os.link(record, root / "hardlink")
            with self.assertRaisesRegex(ValueError, "private single-link"):
                consume_admission(record, digest, values)
            self.assertFalse((root / ("admission-consumed-" + digest)).exists())

    def test_entry_consumes_record_before_independent_package_failure(self):
        import installed_app_direct_canary as module

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            values = self._tuple(root)
            record = root / "record.json"
            record.write_text(json.dumps(values))
            record.chmod(0o600)
            digest = hashlib.sha256(record.read_bytes()).hexdigest()
            kwargs = dict(
                parent=str(root),
                receipt_path=root / "receipt",
                receipt_sha256=values["receipt_sha256"],
                source_head=values["source_head"],
                bundle=root,
                expected_port=values["stub_port"],
                shell_port=values["shell_port"],
                startup_timeout=values["startup_timeout"],
                shutdown_timeout=values["shutdown_timeout"],
                record_path=record,
                record_sha256=digest,
            )
            with (
                patch.object(
                    module,
                    "_checked_runner_revision",
                    return_value=values["runner_revision"],
                ),
                patch.object(
                    module,
                    "checked_package",
                    side_effect=ValueError("package mismatch"),
                ),
                patch.object(module, "GuardedSyntheticRun") as guardian,
            ):
                with self.assertRaisesRegex(ValueError, "package mismatch"):
                    module.run_reviewed_artifact(**kwargs)
                self.assertTrue((root / ("admission-consumed-" + digest)).exists())
                with self.assertRaises(FileExistsError):
                    module.run_reviewed_artifact(**kwargs)
                guardian.assert_not_called()

    def test_dirty_runner_fails_before_consumption(self):
        import installed_app_direct_canary as module

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            with (
                patch.object(
                    module,
                    "_checked_runner_revision",
                    side_effect=ValueError("dirty runner"),
                ),
                patch.object(module, "consume_admission") as consume,
                patch.object(module, "GuardedSyntheticRun") as guardian,
            ):
                with self.assertRaisesRegex(ValueError, "dirty runner"):
                    module.run_reviewed_artifact(
                        parent=str(root),
                        receipt_path=root / "receipt",
                        receipt_sha256="a" * 64,
                        source_head="b" * 40,
                        bundle=root,
                        expected_port=12345,
                        shell_port=12346,
                        startup_timeout=1,
                        shutdown_timeout=1,
                        record_path=root / "record",
                        record_sha256="c" * 64,
                    )
                consume.assert_not_called()
                guardian.assert_not_called()


class RunnerRevisionTests(unittest.TestCase):
    def test_real_git_revision_rejects_dirty_and_shadowed_helpers(self):
        from contextlib import ExitStack
        import shutil
        import subprocess
        import installed_app_direct_canary as module

        modules = (
            "installed_app_direct_canary",
            "installed_app_native_lease",
            "installed_app_canary_guardian",
            "installed_app_canary_loopback",
            "installed_app_package_receipt",
            "installed_app_package_stage",
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            scripts = root / "scripts" / "installed-app"
            scripts.mkdir(parents=True)
            for name in modules:
                shutil.copyfile(
                    Path(sys.modules[name].__file__), scripts / (name + ".py")
                )
            env = {
                "PATH": "/usr/bin:/bin",
                "HOME": "/var/empty",
                "GIT_CONFIG_NOSYSTEM": "1",
            }

            def git(*args):
                return subprocess.run(
                    ["/usr/bin/git", *args],
                    cwd=root,
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.strip()

            git("init", "-q")
            git("add", "scripts")
            git(
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "-qm",
                "fixture",
            )
            head = git("rev-parse", "HEAD")
            with ExitStack() as patches:
                for name in modules:
                    patches.enter_context(
                        patch.object(
                            sys.modules[name], "__file__", str(scripts / (name + ".py"))
                        )
                    )
                self.assertEqual(module._checked_runner_revision(), head)
                helper = scripts / "installed_app_canary_loopback.py"
                original = helper.read_bytes()
                helper.write_bytes(original + b"\n# fixture change\n")
                with self.assertRaises(subprocess.CalledProcessError):
                    module._checked_runner_revision()
                helper.write_bytes(original)
                shadow = root / "shadow.py"
                shadow.write_bytes(original)
                with patch.object(
                    sys.modules["installed_app_canary_loopback"],
                    "__file__",
                    str(shadow),
                ):
                    with self.assertRaisesRegex(ValueError, "path mismatch"):
                        module._checked_runner_revision()
