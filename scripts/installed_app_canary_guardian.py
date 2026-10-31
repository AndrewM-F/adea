"""Durable pre-spawn quarantine and lease custody; does not start processes.

An armed root is never reusable, including after the guardian dies. A marker is
not proof that descendants exited, nor does it keep a flock alive after death.
This module supplies no cleanup or admission authority.
"""

from __future__ import annotations

import json
import os
import re
import stat

from installed_app_native_lease import create_native_lease

MARKER = re.compile(r"quarantine-(adea-acceptance-[0-9a-f-]{36})\.json\Z")
ROOT = re.compile(r"adea-acceptance-[0-9a-f-]{36}\Z")


class Guardian:
    """Hold the lease only after the permanent quarantine record is durable."""

    def __init__(self, lease):
        self.lease = lease

    @classmethod
    def arm(cls, parent: str) -> "Guardian":
        lease = create_native_lease(parent)
        try:
            marker = f"quarantine-{lease.name}.json"
            payload = (
                json.dumps(
                    {"version": 1, "root": lease.name, "state": "permanent-quarantine"},
                    sort_keys=True,
                )
                + "\n"
            ).encode()
            fd = os.open(
                marker,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=lease.parent_fd,
            )
            try:
                with os.fdopen(fd, "wb", closefd=False) as stream:
                    stream.write(payload)
                    stream.flush()
                os.fsync(fd)
            finally:
                os.close(fd)
            os.fsync(lease.parent_fd)
            lease.validate()
            return cls(lease)
        except BaseException:
            # Neither marker nor root is deleted on failure; no worker may start.
            lease.close()
            raise

    def close(self) -> None:
        # Closing custody never clears the durable quarantine.
        self.lease.close()


def quarantined_roots(parent: str) -> set[str]:
    """Treat markers and incomplete root creation as quarantined on restart."""
    if not os.path.isabs(parent) or os.path.realpath(parent) != parent:
        raise ValueError("parent must be canonical")
    fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        held = os.fstat(fd)
        named = os.stat(parent, follow_symlinks=False)
        if (
            held.st_uid != os.geteuid()
            or stat.S_IMODE(held.st_mode) != 0o700
            or (held.st_dev, held.st_ino) != (named.st_dev, named.st_ino)
        ):
            raise ValueError("parent must be private, owned and unchanged")
        roots = set()
        for name in os.listdir(fd):
            if match := MARKER.fullmatch(name):
                roots.add(match.group(1))
            elif ROOT.fullmatch(name):
                roots.add(name)
        return roots
    finally:
        os.close(fd)
