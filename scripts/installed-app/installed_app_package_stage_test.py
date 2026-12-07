"""Controls for acceptance-only staging; no application is executed."""

import os
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import installed_app_package_stage as staging
from installed_app_package_stage import (
    count_dependency_escapes,
    replace_staged_native,
    stage_acceptance_config,
    tree_digest,
)


class StageTests(unittest.TestCase):
    def test_prepare_rejects_devkit_symlink_without_touching_its_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source"
            shell = source / "apps/desktop/shell"
            (shell / "patches").mkdir(parents=True)
            (shell / "electrobun.config.ts").write_text("production")
            (shell / "hutch.config.ts").write_text("production")
            (shell / "acceptance-electrobun.config.ts").write_text(
                "import production from './electrobun.config'\nexport default {\n  ...production,\n}\n"
            )
            native_patch = shell / "patches/electrobun-2.0.5-acceptance-native.patch"
            native_patch.write_text("patch")
            subprocess.run(["git", "init", "-q", str(source)], check=True)
            subprocess.run(["git", "-C", str(source), "add", "."], check=True)
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(source),
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "commit",
                    "-qm",
                    "test",
                ],
                check=True,
            )
            devkit = root / "devkit"
            devkit.mkdir()
            manifest = devkit / "native-devkit.json"
            manifest.write_text("manifest")
            target = root / "target"
            target.write_text("preserve")
            (devkit / "libNativeWrapper.dylib").symlink_to(target)
            native = root / "native"
            native.write_text("native")
            core = root / "core"
            core.write_text("core")
            observation = root / "observation.json"
            observation.write_text(
                json.dumps(
                    {
                        "electrobun_commit": staging.SOURCE_COMMIT,
                        "canary_build": True,
                        "patch_sha256": staging.digest(native_patch),
                        "library_sha256": staging.digest(native),
                        "core_sha256": staging.digest(core),
                    }
                )
            )
            stage = root / "stage"
            stage.mkdir(mode=0o700)
            with (
                patch.object(staging, "PATCH_SHA256", staging.digest(native_patch)),
                patch.object(
                    staging, "DEVKIT_MANIFEST_SHA256", staging.digest(manifest)
                ),
            ):
                record = json.loads(observation.read_text())
                record["canary_build"] = False
                observation.write_text(json.dumps(record))
                with self.assertRaisesRegex(ValueError, "pinned source and patch"):
                    staging.prepare(source, stage, devkit, native, core, observation)
                record["canary_build"] = True
                record["core_sha256"] = "0" * 64
                observation.write_text(json.dumps(record))
                with self.assertRaisesRegex(ValueError, "Core output"):
                    staging.prepare(source, stage, devkit, native, core, observation)
                record["core_sha256"] = staging.digest(core)
                observation.write_text(json.dumps(record))
                with self.assertRaisesRegex(ValueError, "regular file"):
                    staging.prepare(source, stage, devkit, native, core, observation)
            self.assertEqual(target.read_text(), "preserve")
            self.assertFalse((stage / "acceptance-staging.json").exists())

    def test_dependency_link_escapes_are_counted_without_following_them(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            stage = root / "stage"
            deps = stage / "node_modules"
            deps.mkdir(parents=True)
            inside = stage / "inside"
            inside.write_text("inside")
            outside = root / "outside"
            outside.write_text("outside")
            (deps / "inside").symlink_to(inside)
            (deps / "outside").symlink_to(outside)
            self.assertEqual(count_dependency_escapes(stage, [deps]), 1)

    def _build_fixture(self, root):
        source = root / "source"
        stage = root / "stage"
        for path in (
            source / "apps",
            source / "packages",
            stage / "apps/desktop/shell",
            stage / "acceptance-devkit",
        ):
            path.mkdir(parents=True)
        (stage / "acceptance-staging.json").write_text(
            json.dumps(
                {"native_sha256": "0" * 64, "core_sha256": "0" * 64, "limitations": []}
            )
        )
        (stage / "acceptance-devkit/launcher").write_text("launcher")
        tool = root / "tool"
        tool.write_text("tool")
        tools = {name: tool for name in staging.TOOLS}
        expected = {name: staging.digest(tool) for name in tools}
        return source, stage, tools, expected

    def test_failed_build_never_emits_success_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            source, stage, tools, expected = self._build_fixture(Path(directory))
            with (
                patch.object(staging, "TOOLS", expected),
                patch.object(
                    staging.subprocess,
                    "run",
                    side_effect=subprocess.CalledProcessError(1, "synthetic"),
                ),
            ):
                with self.assertRaises(subprocess.CalledProcessError):
                    staging.build(source, stage, tools, 49123)
            self.assertFalse((stage / "acceptance-package-observation.json").exists())

    def test_unrecorded_devkit_or_tool_digests_refuse_before_any_work(self):
        with tempfile.TemporaryDirectory() as directory:
            source, stage, tools, expected = self._build_fixture(Path(directory))
            with (
                patch.object(staging, "TOOLS", {**expected, "engine": None}),
                patch.object(staging.subprocess, "run") as run,
            ):
                with self.assertRaisesRegex(ValueError, "build tool digests are not recorded"):
                    staging.build(source, stage, tools, 49123)
                run.assert_not_called()
            with patch.object(staging, "DEVKIT_MANIFEST_SHA256", None):
                with self.assertRaisesRegex(ValueError, "devkit manifest digest is not recorded"):
                    staging.prepare(source, stage, stage, stage, stage, stage)

    def test_client_target_mismatch_refuses_before_packaging(self):
        with tempfile.TemporaryDirectory() as directory:
            source, stage, tools, expected = self._build_fixture(Path(directory))
            commands = []

            def fake_run(args, **kwargs):
                commands.append(args)
                if "apps/desktop/scripts/client.mjs" in args:
                    self.assertEqual(
                        kwargs["env"]["ADEA_CLOUD_ORIGIN"], "http://127.0.0.1:49123"
                    )
                    client = stage / "apps/web/dist-desktop/client"
                    client.mkdir(parents=True)
                    (client / "adea-desktop-target.json").write_text(
                        json.dumps(
                            {"mode": "local", "cloudOrigin": "http://localhost:3000"}
                        )
                    )
                return subprocess.CompletedProcess(args, 0)

            with (
                patch.object(staging, "TOOLS", expected),
                patch.object(staging.subprocess, "run", side_effect=fake_run),
            ):
                with self.assertRaises(ValueError):
                    staging.build(source, stage, tools, 49123)
            self.assertFalse(any("electrobun" in args for args in commands))
            self.assertFalse((stage / "acceptance-package-observation.json").exists())

    def test_mismatched_packaged_native_never_emits_success_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            source, stage, tools, expected = self._build_fixture(Path(directory))

            def fake_run(args, **kwargs):
                if "apps/desktop/scripts/client.mjs" in args:
                    client = stage / "apps/web/dist-desktop/client"
                    client.mkdir(parents=True)
                    (client / "index.html").write_text("client")
                    (client / "adea-desktop-target.json").write_text(
                        json.dumps(
                            {"mode": "local", "cloudOrigin": "http://127.0.0.1:49123"}
                        )
                    )
                if "electrobun" in args:
                    macos = (
                        stage
                        / "apps/desktop/shell/build/dev-macos-arm64/Adea-dev.app/Contents/MacOS"
                    )
                    macos.mkdir(parents=True)
                    (macos / "libNativeWrapper.dylib").write_text("wrong")
                return subprocess.CompletedProcess(args, 0)

            with (
                patch.object(staging, "TOOLS", expected),
                patch.object(staging.subprocess, "run", side_effect=fake_run),
            ):
                with self.assertRaisesRegex(ValueError, "packaged native wrapper"):
                    staging.build(source, stage, tools, 49123)
            self.assertFalse((stage / "acceptance-package-observation.json").exists())

    def test_mismatched_packaged_inputs_never_emit_receipt(self):
        for mismatch in ("core", "launcher", "client", "bun", "metadata"):
            with (
                self.subTest(mismatch=mismatch),
                tempfile.TemporaryDirectory() as directory,
            ):
                source, stage, tools, expected = self._build_fixture(Path(directory))
                receipt_path = stage / "acceptance-staging.json"
                receipt = json.loads(receipt_path.read_text())
                native_input = stage / "expected-native"
                native_input.write_text("native")
                receipt["native_sha256"] = staging.digest(native_input)
                core_input = stage / "expected-core"
                core_input.write_text("core")
                receipt["core_sha256"] = staging.digest(core_input)
                receipt_path.write_text(json.dumps(receipt))

                def fake_run(args, **kwargs):
                    if "apps/desktop/scripts/client.mjs" in args:
                        client = stage / "apps/web/dist-desktop/client"
                        client.mkdir(parents=True)
                        (client / "index.html").write_text("client")
                        (client / "adea-desktop-target.json").write_text(
                            json.dumps(
                                {
                                    "mode": "local",
                                    "cloudOrigin": "http://127.0.0.1:49123",
                                }
                            )
                        )
                    if "electrobun" in args:
                        contents = (
                            stage
                            / "apps/desktop/shell/build/dev-macos-arm64/Adea-dev.app/Contents"
                        )
                        macos = contents / "MacOS"
                        macos.mkdir(parents=True)
                        (macos / "libNativeWrapper.dylib").write_text("native")
                        (macos / "libElectrobunCore.dylib").write_text(
                            "wrong" if mismatch == "core" else "core"
                        )
                        (macos / "launcher").write_text(
                            "wrong" if mismatch == "launcher" else "launcher"
                        )
                        (macos / "bun").write_text(
                            "wrong" if mismatch == "bun" else "tool"
                        )
                        client = contents / "Resources/app/client"
                        client.mkdir(parents=True)
                        (contents / "Resources/build.json").write_text(
                            json.dumps(
                                {
                                    "mainProcess": "zig"
                                    if mismatch == "metadata"
                                    else "bun",
                                    "electrobunVersion": "2.0.5",
                                    "runtimeVersions": {"bun": "1.4.4"},
                                }
                            )
                        )
                        (client / "index.html").write_text(
                            "wrong" if mismatch == "client" else "client"
                        )
                        (client / "adea-desktop-target.json").write_text(
                            json.dumps(
                                {
                                    "mode": "local",
                                    "cloudOrigin": "http://127.0.0.1:49123",
                                }
                            )
                        )
                    return subprocess.CompletedProcess(args, 0)

                with (
                    patch.object(staging, "TOOLS", expected),
                    patch.object(staging.subprocess, "run", side_effect=fake_run),
                ):
                    message = {
                        "core": "packaged Core",
                        "bun": "packaged Bun",
                        "metadata": "packaged build metadata",
                    }.get(mismatch, f"packaged {mismatch}")
                    with self.assertRaisesRegex(ValueError, message):
                        staging.build(source, stage, tools, 49123)
                self.assertFalse(
                    (stage / "acceptance-package-observation.json").exists()
                )

    def test_native_destination_refuses_symlink_without_touching_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            devkit = root / "devkit"
            devkit.mkdir()
            native = root / "native"
            native.write_text("new bytes")
            outside = root / "outside"
            outside.write_text("preserve")
            (devkit / "libNativeWrapper.dylib").symlink_to(outside)
            with self.assertRaisesRegex(ValueError, "regular file"):
                replace_staged_native(native, devkit)
            self.assertEqual(outside.read_text(), "preserve")

    def test_native_destination_replaces_a_private_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            devkit = root / "devkit"
            devkit.mkdir()
            native = root / "native"
            native.write_text("new")
            destination = devkit / "libNativeWrapper.dylib"
            destination.write_text("old")
            replace_staged_native(native, devkit)
            self.assertEqual(destination.read_text(), "new")

    def test_native_destination_refuses_hardlink_without_touching_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            devkit = root / "devkit"
            devkit.mkdir()
            native = root / "native"
            native.write_text("new")
            outside = root / "outside"
            outside.write_text("preserve")
            os.link(outside, devkit / "libNativeWrapper.dylib")
            with self.assertRaisesRegex(ValueError, "regular file"):
                replace_staged_native(native, devkit)
            self.assertEqual(outside.read_text(), "preserve")

    def test_stages_pinned_fixed_names_and_preserves_originals(self):
        with tempfile.TemporaryDirectory() as directory:
            shell = Path(directory)
            (shell / "electrobun.config.ts").write_text("production\n")
            (shell / "hutch.config.ts").write_text("hutch production\n")
            (shell / "acceptance-electrobun.config.ts").write_text(
                "import production from './electrobun.config'\nexport default {\n  ...production,\n}\n"
            )
            stage_acceptance_config(shell)
            self.assertEqual(
                (shell / "electrobun.production.config.ts").read_text(), "production\n"
            )
            self.assertEqual(
                (shell / "hutch.production.config.ts").read_text(), "hutch production\n"
            )
            staged = (shell / "electrobun.config.ts").read_text()
            self.assertIn("'./electrobun.production.config'", staged)
            self.assertIn("scripts: {}", staged)
            self.assertIn('version: "2.0.5"', (shell / "hutch.config.ts").read_text())
            with self.assertRaises((FileExistsError, ValueError)):
                stage_acceptance_config(shell)

    def test_tree_digest_changes_with_bytes_or_path_and_refuses_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "first").write_text("a")
            first = tree_digest(root)
            (root / "first").write_text("b")
            self.assertNotEqual(first, tree_digest(root))
            (root / "alias").symlink_to(root / "first")
            with self.assertRaisesRegex(ValueError, "symlink"):
                tree_digest(root)


if __name__ == "__main__":
    unittest.main()
