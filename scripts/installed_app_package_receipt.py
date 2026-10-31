"""Verify a separately reviewed package observation before runner startup.

The expected receipt hash and source head are external review inputs. This
checks selected package bytes; it is not a signed compiler attestation or a
claim that the native isolation gate is satisfied.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from pathlib import Path

from installed_app_package_stage import (
    BUNDLED_BUN_VERSION,
    DEVKIT_MANIFEST_SHA256,
    ELECTROBUN_VERSION,
    PATCH_SHA256,
    TOOLS,
    require_recorded_devkit,
    require_recorded_tools,
    tree_digest,
)

SHA256 = re.compile(r"[0-9a-f]{64}\Z")
HEAD = re.compile(r"[0-9a-f]{40}\Z")
LIMITS = [
    "The supplied compile observation is not a verified build attestation.",
    "The package checks selected outputs, not every bundle byte, the loaded image or native operation.",
    "Copied dependencies may contain absolute or out-of-tree symlinks; dependency custody is not hermetic.",
    "Packaged launcher descriptor forwarding and the loaded image are unverified.",
]
KEYS = {
    "source_head",
    "native_compile_observation_sha256",
    "native_sha256",
    "core_sha256",
    "native_canary_build",
    "patch_sha256",
    "devkit_manifest_sha256",
    "limitations",
    "build_tools_sha256",
    "client_tree_sha256",
    "launcher_sha256",
    "bundled_bun_sha256",
    "build_json_sha256",
    "worker_sha256",
    "build_log_sha256",
    "out_of_stage_dependency_links",
    "linked_dependency_roots",
}


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate package receipt field")
        result[key] = value
    return result


def _file_bytes(path: Path, limit: int | None = None) -> bytes:
    named = path.lstat()
    if not stat.S_ISREG(named.st_mode) or named.st_nlink != 1:
        raise ValueError("package input must be a single-link regular file")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        held = os.fstat(fd)
        if (
            not stat.S_ISREG(held.st_mode)
            or held.st_nlink != 1
            or (held.st_dev, held.st_ino) != (named.st_dev, named.st_ino)
        ):
            raise ValueError("package input identity changed")
        if limit is not None and held.st_size > limit:
            raise ValueError("package receipt is too large")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            return stream.read() if limit is None else stream.read(limit + 1)
    finally:
        os.close(fd)


def _package_file(bundle: Path, relative: str) -> Path:
    path = bundle
    for part in Path(relative).parts:
        path = path / part
        if path.is_symlink():
            raise ValueError("package path contains a symlink")
    return path


def verify_package_receipt(
    receipt_path: Path, expected_sha256: str, expected_head: str, bundle: Path
) -> str:
    """Return only the checked native digest, before creating a child."""
    require_recorded_devkit(DEVKIT_MANIFEST_SHA256)
    require_recorded_tools(TOOLS)
    if not SHA256.fullmatch(expected_sha256) or not HEAD.fullmatch(expected_head):
        raise ValueError("invalid expected receipt hash or source head")
    if not bundle.is_absolute() or str(bundle) != str(bundle.resolve(strict=True)):
        raise ValueError("package path must be canonical")
    data = _file_bytes(receipt_path, 256 * 1024)
    if hashlib.sha256(data).hexdigest() != expected_sha256:
        raise ValueError("package receipt digest mismatch")
    receipt = json.loads(data, object_pairs_hook=_unique_object)
    if not isinstance(receipt, dict) or set(receipt) != KEYS:
        raise ValueError("invalid package receipt fields")
    if receipt["source_head"] != expected_head:
        raise ValueError("package receipt source head mismatch")
    if receipt["native_canary_build"] is not True:
        raise ValueError("package receipt does not identify a canary build")
    if (
        receipt["patch_sha256"] != PATCH_SHA256
        or receipt["devkit_manifest_sha256"] != DEVKIT_MANIFEST_SHA256
    ):
        raise ValueError("package receipt input mismatch")
    if receipt["build_tools_sha256"] != TOOLS or receipt["limitations"] != LIMITS:
        raise ValueError("package receipt tools or limitations mismatch")
    for key in (
        "native_compile_observation_sha256",
        "native_sha256",
        "core_sha256",
        "client_tree_sha256",
        "launcher_sha256",
        "bundled_bun_sha256",
        "build_json_sha256",
        "worker_sha256",
        "build_log_sha256",
    ):
        if not isinstance(receipt[key], str) or not SHA256.fullmatch(receipt[key]):
            raise ValueError("invalid package receipt digest")
    for key in ("out_of_stage_dependency_links", "linked_dependency_roots"):
        if type(receipt[key]) is not int or receipt[key] < 0:
            raise ValueError("invalid package receipt link count")
    for key, relative in (
        ("native_sha256", "Contents/MacOS/libNativeWrapper.dylib"),
        ("core_sha256", "Contents/MacOS/libElectrobunCore.dylib"),
        ("launcher_sha256", "Contents/MacOS/launcher"),
        ("bundled_bun_sha256", "Contents/MacOS/bun"),
        ("build_json_sha256", "Contents/Resources/build.json"),
        ("worker_sha256", "Contents/Resources/app/bun/index.js"),
    ):
        if (
            hashlib.sha256(_file_bytes(_package_file(bundle, relative))).hexdigest()
            != receipt[key]
        ):
            raise ValueError(f"packaged {key} mismatch")
    if receipt["bundled_bun_sha256"] != TOOLS["bundled_bun"]:
        raise ValueError("packaged Bun is not pinned")
    metadata = json.loads(
        _file_bytes(_package_file(bundle, "Contents/Resources/build.json"), 64 * 1024),
        object_pairs_hook=_unique_object,
    )
    if (
        not isinstance(metadata, dict)
        or metadata.get("mainProcess") != "bun"
        or metadata.get("electrobunVersion") != ELECTROBUN_VERSION
        or not isinstance(metadata.get("runtimeVersions"), dict)
        or metadata["runtimeVersions"].get("bun") != BUNDLED_BUN_VERSION
    ):
        raise ValueError("packaged build metadata does not select pinned Bun mode")
    client = _package_file(bundle, "Contents/Resources/app/client")
    if tree_digest(client) != receipt["client_tree_sha256"]:
        raise ValueError("packaged client mismatch")
    return receipt["native_sha256"]
