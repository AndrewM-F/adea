"""Owned directory lease for the source-only installed-app acceptance candidate.

This module does not launch an app or admit a native profile.  The caller must
supply an already owned, private, canonical parent and retain this lease until
all descendants have stopped.  CEF consumes a path, so these checks do not
protect a later CEF path open against an uncooperative same-UID rename.
"""

from __future__ import annotations

import fcntl
import os
import re
import stat
import subprocess
import uuid
from dataclasses import dataclass


def _identity(st: os.stat_result) -> tuple[int, int]:
    return (st.st_dev, st.st_ino)


def _private_directory(st: os.stat_result) -> bool:
    return (
        stat.S_ISDIR(st.st_mode)
        and st.st_uid == os.geteuid()
        and stat.S_IMODE(st.st_mode) == 0o700
    )


def _directory_flags() -> int:
    return os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


@dataclass
class OwnedNativeLease:
    parent: str
    name: str
    parent_fd: int
    root_fd: int
    cef_fd: int
    lock_fd: int
    parent_id: tuple[int, int]
    root_id: tuple[int, int]
    cef_id: tuple[int, int]
    lock_id: tuple[int, int]
    profile: str
    closed: bool = False

    @property
    def root(self) -> str:
        return os.path.join(self.parent, self.name)

    def validate(self, *, first_launch: bool = True) -> None:
        """Fail closed on changed descriptors, directory entries or lease."""
        if self.closed:
            raise ValueError("native lease is closed")
        if os.path.realpath(self.parent) != self.parent:
            raise ValueError("parent is no longer canonical")
        checks = (
            (
                self.parent_fd,
                os.stat(self.parent, follow_symlinks=False),
                self.parent_id,
            ),
            (
                self.root_fd,
                os.stat(self.name, dir_fd=self.parent_fd, follow_symlinks=False),
                self.root_id,
            ),
            (
                self.cef_fd,
                os.stat("cef", dir_fd=self.root_fd, follow_symlinks=False),
                self.cef_id,
            ),
        )
        for fd, named, expected in checks:
            held = os.fstat(fd)
            if not _private_directory(held) or not _private_directory(named):
                raise ValueError("native lease directory is not private and owned")
            if _identity(held) != expected or _identity(named) != expected:
                raise ValueError("native lease directory was replaced")
        lock = os.fstat(self.lock_fd)
        named_lock = os.stat(
            ".native-lease", dir_fd=self.root_fd, follow_symlinks=False
        )
        if (
            not stat.S_ISREG(lock.st_mode)
            or not stat.S_ISREG(named_lock.st_mode)
            or lock.st_uid != os.geteuid()
            or stat.S_IMODE(lock.st_mode) != 0o600
            or lock.st_nlink != 1
            or _identity(lock) != self.lock_id
            or _identity(named_lock) != self.lock_id
        ):
            raise ValueError("native lease file was replaced or is not owned")
        # A separately opened description must be unable to acquire the lock.
        # Re-locking the held descriptor would silently reacquire a lost lease.
        probe = os.open(
            ".native-lease", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=self.root_fd
        )
        try:
            if _identity(os.fstat(probe)) != self.lock_id:
                raise ValueError("native lease probe opened another file")
            try:
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                fcntl.flock(probe, fcntl.LOCK_UN)
                raise ValueError("native lease is not held")
        finally:
            os.close(probe)
        # The independent probe alone only proves someone holds the lock.
        # Our inherited open description must still own it as well.
        try:
            fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("native lease is held by another owner") from error
        if set(os.listdir(self.root_fd)) != {"cef", ".native-lease"}:
            raise ValueError("native lease root has unexpected entries")
        if first_launch and os.listdir(self.cef_fd):
            raise ValueError("native CEF directory is not empty")

    def inherited_fds(self) -> tuple[int, int, int, int]:
        self.validate()
        return (self.parent_fd, self.root_fd, self.cef_fd, self.lock_fd)

    def native_bindings(self) -> tuple[dict[str, str], tuple[int, int, int, int]]:
        """Describe the exact still-held descriptors for a future owned child.

        This does not spawn a process or change the installed-app admission gate.
        The caller must explicitly preserve these descriptors across exec and
        keep the lease alive until the entire child tree has stopped.
        """
        descriptors = self.inherited_fds()
        return (
            {
                "ADEA_INSTALLED_ACCEPTANCE_ROOT": self.root,
                "ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID": self.profile,
                "ADEA_INSTALLED_ACCEPTANCE_PARENT": self.parent,
                "ADEA_INSTALLED_ACCEPTANCE_PARENT_FD": str(self.parent_fd),
                "ADEA_INSTALLED_ACCEPTANCE_ROOT_FD": str(self.root_fd),
                "ADEA_INSTALLED_ACCEPTANCE_CEF_FD": str(self.cef_fd),
                "ADEA_INSTALLED_ACCEPTANCE_LEASE_FD": str(self.lock_fd),
            },
            descriptors,
        )

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        for fd in (self.lock_fd, self.cef_fd, self.root_fd, self.parent_fd):
            os.close(fd)


def create_native_lease(parent: str) -> OwnedNativeLease:
    """Atomically create and lock a new run directory; never adopt an existing one.

    On failure, descriptors are closed and any partial directory is preserved
    for explicit disposition. This function never removes filesystem paths.
    """
    parent = os.path.abspath(parent)
    if os.path.realpath(parent) != parent:
        raise ValueError("native lease parent must be canonical")
    opened: list[int] = []
    try:
        parent_fd = os.open(parent, _directory_flags())
        opened.append(parent_fd)
        parent_stat = os.fstat(parent_fd)
        if not _private_directory(parent_stat):
            raise ValueError("native lease parent must be private and owned")
        profile = str(uuid.uuid4())
        name = f"adea-acceptance-{profile}"
        os.mkdir(name, mode=0o700, dir_fd=parent_fd)
        root_fd = os.open(name, _directory_flags(), dir_fd=parent_fd)
        opened.append(root_fd)
        os.mkdir("cef", mode=0o700, dir_fd=root_fd)
        cef_fd = os.open("cef", _directory_flags(), dir_fd=root_fd)
        opened.append(cef_fd)
        flags = os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW
        lock_fd = os.open(".native-lease", flags, 0o600, dir_fd=root_fd)
        opened.append(lock_fd)
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lease = OwnedNativeLease(
            parent,
            name,
            parent_fd,
            root_fd,
            cef_fd,
            lock_fd,
            _identity(parent_stat),
            _identity(os.fstat(root_fd)),
            _identity(os.fstat(cef_fd)),
            _identity(os.fstat(lock_fd)),
            profile,
        )
        lease.validate()
        return lease
    except BaseException:
        for fd in reversed(opened):
            os.close(fd)
        raise


def run_with_native_lease(
    parent: str,
    command: list[str],
    *,
    env: dict[str, str] | None = None,
    verified_library_sha256: str | None = None,
) -> int:
    """Own a fresh lease while a cooperative runner executes and wait for it.

    Descendants must preserve the lease descriptor while using the root and
    the runner must wait for its own children. The root is deliberately kept:
    neither a child exit nor an exception is authority to remove its contents.
    This helper does not grant admission to the native application.
    """
    if not command:
        raise ValueError("native runner command is empty")
    if verified_library_sha256 is not None and not re.fullmatch(
        r"[0-9a-f]{64}", verified_library_sha256
    ):
        raise ValueError("invalid verified native library digest")
    lease = create_native_lease(parent)
    child = None
    try:
        bindings, descriptors = lease.native_bindings()
        child_env = dict(os.environ if env is None else env)
        # Never let caller-supplied stale bindings survive into the runner.
        child_env = {
            key: value
            for key, value in child_env.items()
            if not key.startswith("ADEA_INSTALLED_ACCEPTANCE_")
        }
        child_env.update(bindings)
        if verified_library_sha256 is not None:
            child_env["ADEA_INSTALLED_ACCEPTANCE_LIBRARY_SHA256"] = (
                verified_library_sha256
            )
        child = subprocess.Popen(command, env=child_env, pass_fds=descriptors)
        return child.wait()
    finally:
        if child is not None and child.poll() is None:
            child.terminate()
            child.wait()
        lease.close()
