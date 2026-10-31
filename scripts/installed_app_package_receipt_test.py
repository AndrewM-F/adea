"""Reviewed package receipt controls; no native application is started."""

import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import installed_app_package_receipt as verifier
from installed_app_package_receipt import LIMITS, verify_package_receipt
from installed_app_package_stage import (
    DEVKIT_MANIFEST_SHA256,
    PATCH_SHA256,
    TOOLS,
    tree_digest,
)


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        self.bundle = self.root / "candidate.app"
        self.files = {
            "native_sha256": "Contents/MacOS/libNativeWrapper.dylib",
            "core_sha256": "Contents/MacOS/libElectrobunCore.dylib",
            "launcher_sha256": "Contents/MacOS/launcher",
            "worker_sha256": "Contents/Resources/app/bun/index.js",
            "bundled_bun_sha256": "Contents/MacOS/bun",
            "build_json_sha256": "Contents/Resources/build.json",
        }
        for key, relative in self.files.items():
            path = self.bundle / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(key)
        (self.bundle / self.files["build_json_sha256"]).write_text(
            json.dumps(
                {
                    "mainProcess": "bun",
                    "electrobunVersion": "2.0.1",
                    "runtimeVersions": {"bun": "1.4.0"},
                }
            )
        )
        tool_digests = dict(TOOLS)
        tool_digests["bundled_bun"] = hashlib.sha256(
            (self.bundle / self.files["bundled_bun_sha256"]).read_bytes()
        ).hexdigest()
        self.tool_patch = patch.object(verifier, "TOOLS", tool_digests)
        self.tool_patch.start()
        client = self.bundle / "Contents/Resources/app/client"
        client.mkdir(parents=True)
        (client / "index.html").write_text("client")
        self.receipt = {
            "source_head": "a" * 40,
            "native_canary_build": True,
            "native_compile_observation_sha256": "b" * 64,
            "patch_sha256": PATCH_SHA256,
            "devkit_manifest_sha256": DEVKIT_MANIFEST_SHA256,
            "limitations": LIMITS,
            "build_tools_sha256": tool_digests,
            "client_tree_sha256": tree_digest(client),
            "build_log_sha256": "c" * 64,
            "out_of_stage_dependency_links": 2,
            "linked_dependency_roots": 0,
        }
        for key, relative in self.files.items():
            self.receipt[key] = hashlib.sha256(
                (self.bundle / relative).read_bytes()
            ).hexdigest()
        self.path = self.root / "receipt.json"

    def tearDown(self):
        self.tool_patch.stop()
        self.temp.cleanup()

    def write_receipt(self):
        self.path.write_text(json.dumps(self.receipt))
        return hashlib.sha256(self.path.read_bytes()).hexdigest()

    def test_accepts_only_matching_reviewed_receipt_and_selected_bytes(self):
        expected = self.write_receipt()
        self.assertEqual(
            verify_package_receipt(self.path, expected, "a" * 40, self.bundle),
            self.receipt["native_sha256"],
        )
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            verify_package_receipt(self.path, "0" * 64, "a" * 40, self.bundle)
        with self.assertRaisesRegex(ValueError, "source head mismatch"):
            verify_package_receipt(self.path, expected, "b" * 40, self.bundle)

    def test_missing_extra_or_invalid_fields_refuse(self):
        for key, value in (
            ("extra", 1),
            ("linked_dependency_roots", True),
            ("native_canary_build", False),
            ("limitations", []),
            ("build_tools_sha256", {}),
        ):
            with self.subTest(key=key):
                old = self.receipt.get(key)
                self.receipt[key] = value
                expected = self.write_receipt()
                with self.assertRaises(ValueError):
                    verify_package_receipt(self.path, expected, "a" * 40, self.bundle)
                if key == "extra":
                    del self.receipt[key]
                else:
                    self.receipt[key] = old

    def test_receipt_symlink_and_duplicate_fields_refuse(self):
        self.write_receipt()
        alias = self.root / "alias.json"
        alias.symlink_to(self.path)
        with self.assertRaisesRegex(ValueError, "regular file"):
            verify_package_receipt(
                alias,
                hashlib.sha256(self.path.read_bytes()).hexdigest(),
                "a" * 40,
                self.bundle,
            )
        data = b'{"source_head":"a","source_head":"b"}'
        self.path.write_bytes(data)
        with self.assertRaisesRegex(ValueError, "duplicate"):
            verify_package_receipt(
                self.path, hashlib.sha256(data).hexdigest(), "a" * 40, self.bundle
            )

    def test_receipt_cannot_authorize_non_bun_mode(self):
        metadata = self.bundle / self.files["build_json_sha256"]
        metadata.write_text(
            json.dumps(
                {
                    "mainProcess": "zig",
                    "electrobunVersion": "2.0.1",
                    "runtimeVersions": {"bun": "1.4.0"},
                }
            )
        )
        self.receipt["build_json_sha256"] = hashlib.sha256(
            metadata.read_bytes()
        ).hexdigest()
        with self.assertRaisesRegex(ValueError, "Bun mode"):
            verify_package_receipt(
                self.path, self.write_receipt(), "a" * 40, self.bundle
            )

    def test_changed_packaged_bytes_or_link_refuse(self):
        for key, relative in self.files.items():
            with self.subTest(key=key):
                path = self.bundle / relative
                original = path.read_bytes()
                path.write_bytes(b"changed")
                with self.assertRaisesRegex(ValueError, "mismatch"):
                    verify_package_receipt(
                        self.path, self.write_receipt(), "a" * 40, self.bundle
                    )
                path.write_bytes(original)
        client = self.bundle / "Contents/Resources/app/client/index.html"
        client.write_text("changed")
        with self.assertRaisesRegex(ValueError, "client mismatch"):
            verify_package_receipt(
                self.path, self.write_receipt(), "a" * 40, self.bundle
            )
        client.unlink()
        client.symlink_to(self.root / "outside")
        with self.assertRaisesRegex(ValueError, "symlink"):
            verify_package_receipt(
                self.path, self.write_receipt(), "a" * 40, self.bundle
            )


if __name__ == "__main__":
    unittest.main()
