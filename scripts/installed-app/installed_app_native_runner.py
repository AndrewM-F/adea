"""Lease-owning parent for the existing, fail-closed acceptance entry.

This entry does not open the native admission gate or remove the native hard
stop. The Bun runner must wait for all children that use its lease, and those
children must retain the inherited descriptors while using the root.
"""

from __future__ import annotations

import argparse
import os
import shutil
from pathlib import Path

from installed_app_native_lease import run_with_native_lease
from installed_app_package_receipt import verify_package_receipt


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lease-parent", required=True)
    parser.add_argument("--app-bundle", required=True)
    parser.add_argument("--profile-parent", required=True)
    parser.add_argument("--artifact", required=True)
    parser.add_argument("--receipt", required=True)
    parser.add_argument("--receipt-sha256", required=True)
    parser.add_argument("--source-head", required=True)
    args = parser.parse_args()
    verified_digest = verify_package_receipt(
        Path(args.receipt), args.receipt_sha256, args.source_head, Path(args.app_bundle)
    )
    bun = shutil.which("bun")
    if bun is None:
        raise RuntimeError("Bun is unavailable")
    entry = Path(__file__).resolve().with_name("installed-app-acceptance.ts")
    return run_with_native_lease(
        args.lease_parent,
        [
            bun,
            str(entry),
            "--app-bundle",
            os.path.abspath(args.app_bundle),
            "--profile-parent",
            os.path.abspath(args.profile_parent),
            "--artifact",
            os.path.abspath(args.artifact),
        ],
        verified_library_sha256=verified_digest,
    )


if __name__ == "__main__":
    raise SystemExit(main())
