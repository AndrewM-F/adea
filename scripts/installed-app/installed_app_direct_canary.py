"""Direct canary entry; no execution is admitted without a reviewed one-use record.

Package verification covers selected bytes only. No loaded-image, native phase,
listener or external-egress proof exists here. Tests use harmless owned child
processes. The caller must retain the lease for every unverified descendant.
"""

from __future__ import annotations

import json
import os
import signal
import stat
import subprocess
import sys
import threading
from pathlib import Path

from installed_app_package_receipt import verify_package_receipt
from installed_app_canary_guardian import Guardian
from installed_app_canary_loopback import OwnedLoopbackStub, port_from_target

MAX_EVENTS = 64
MAX_RECEIPT_BYTES = 16 * 1024


def checked_package(
    receipt: Path, receipt_sha256: str, source_head: str, bundle: Path
) -> str:
    """Return the checked native digest; this does not authorize execution."""
    return verify_package_receipt(receipt, receipt_sha256, source_head, bundle)


def child_environment(home: str, data: str, lease, digest: str) -> dict[str, str]:
    """Build a minimal environment from private directories and the held lease."""
    import re

    for path in (home, data):
        if not os.path.isabs(path) or os.path.realpath(path) != path:
            raise ValueError("home and data paths must be canonical absolute paths")
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            held = os.fstat(fd)
            named = os.stat(path, follow_symlinks=False)
            if (
                not stat.S_ISDIR(held.st_mode)
                or held.st_uid != os.geteuid()
                or stat.S_IMODE(held.st_mode) != 0o700
                or (held.st_dev, held.st_ino) != (named.st_dev, named.st_ino)
            ):
                raise ValueError("home and data must be private owned directories")
        finally:
            os.close(fd)
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("invalid native digest")
    # native_bindings validates all four held descriptors and the flock; caller
    # input cannot add or substitute acceptance variables.
    bindings, _ = lease.native_bindings()
    return {
        "HOME": home,
        "XDG_DATA_HOME": data,
        "ADEA_DATA_DIR": data,
        "PATH": "/usr/bin:/bin",
        **bindings,
        "ADEA_INSTALLED_ACCEPTANCE_LIBRARY_SHA256": digest,
    }


class CleanupReceipt:
    """Bounded synthetic lifecycle record; absence must be independently proven.

    No PID is ever probed here, including a previously orphaned process group.
    The holder must keep the lease alive when cleanup cannot be verified.
    """

    def __init__(self, lease):
        self.lease = lease
        self.events = []
        self.verified = False

    def record(self, event: str) -> None:
        allowed = {
            "started",
            "startup_timeout",
            "exited",
            "shutdown_requested",
            "shutdown_timeout",
            "group_absent",
            "group_unverified",
        }
        if event not in allowed or len(self.events) >= MAX_EVENTS:
            raise ValueError("invalid or excessive cleanup event")
        self.events.append(event)

    def finish(self, *, child_reaped: bool, group_absent: bool) -> bool:
        if self.verified:
            raise ValueError("cleanup already completed")
        if child_reaped and group_absent:
            self.record("group_absent")
            self.verified = True
            self.lease.close()
            return True
        self.record("group_unverified")
        return False

    def retain(self, path: Path) -> None:
        """Exclusively create a bounded receipt; never replace existing evidence."""
        data = (
            json.dumps(
                {"events": self.events, "verified": self.verified}, sort_keys=True
            )
            + "\n"
        ).encode()
        if len(data) > MAX_RECEIPT_BYTES:
            raise ValueError("cleanup receipt too large")
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


class OwnedGroupProcessOps:
    """POSIX subprocess operations; group absence cannot yet be established.

    Never probe a group after its leader exits: the numeric ID may have been
    reused. Without a reliable OS ownership/liveness handle this adapter must
    report the group unverified and the caller must retain the lease.
    """

    def spawn(self, launcher, *, env, pass_fds, start_new_session):
        if launcher != sys.executable:
            raise RuntimeError("only the harmless Python test child is permitted")
        return subprocess.Popen(
            [launcher],
            env=env,
            pass_fds=pass_fds,
            start_new_session=start_new_session,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    def wait(self, child, timeout):
        try:
            child.wait(timeout=timeout)
            return True
        except subprocess.TimeoutExpired:
            return False

    def terminate_group(self, child):
        # No portable live-child identity handle has been established. Do not
        # signal by a numeric PID or process group on an uncertain identity.
        raise RuntimeError("owned child identity cannot be established for signaling")

    def group_absent(self, child):
        # No killpg(pid, 0), especially after leader exit or an earlier denial.
        return False


def simulate_owned_group(
    lease,
    launcher: str,
    env: dict[str, str],
    ops,
    receipt: CleanupReceipt,
    *,
    startup_timeout: float,
    shutdown_timeout: float,
) -> bool:
    """Exercise a proposed lifecycle using injected, synthetic process operations.

    This function is not wired to the real entry; production use is not admitted.
    The child is started in its own session, with exactly the held descriptors.
    A single group-absence observation is attempted only while this invocation
    owns the child; unverified groups are never revisited after return.
    """
    if startup_timeout <= 0 or shutdown_timeout <= 0 or not os.path.isabs(launcher):
        raise ValueError("invalid launcher or timeout")
    bindings, descriptors = lease.native_bindings()
    if any(env.get(key) != value for key, value in bindings.items()):
        raise ValueError("environment does not match held lease")
    child = ops.spawn(launcher, env=env, pass_fds=descriptors, start_new_session=True)
    receipt.record("started")
    child_reaped = False
    group_absent = False
    try:
        if ops.wait(child, startup_timeout):
            child_reaped = True
            receipt.record("exited")
        else:
            receipt.record("startup_timeout")
            receipt.record("shutdown_requested")
            ops.terminate_group(child)
            child_reaped = ops.wait(child, shutdown_timeout)
            if child_reaped:
                receipt.record("exited")
            else:
                receipt.record("shutdown_timeout")
        # This is an injected observation, not a real PID probe. A future OS
        # implementation must establish identity and avoid PID reuse races.
        group_absent = ops.group_absent(child)
    except Exception:
        receipt.finish(child_reaped=False, group_absent=False)
        raise
    return receipt.finish(child_reaped=child_reaped, group_absent=group_absent)


class GuardedSyntheticRun:
    """One test lifecycle with durable quarantine; never an admission API.

    Keep this object alive on any uncertain result or exception. A permanent
    quarantine remains after process death even though the flock cannot.
    """

    def __init__(self, parent: str):
        self.guardian = Guardian.arm(parent)
        self.attempted = False
        self.receipt = None
        self.stub = None

    def run_verified(
        self,
        receipt_path,
        receipt_sha256,
        source_head,
        bundle,
        expected_port,
        shell_port,
        home,
        data,
        launcher,
        ops,
        *,
        startup_timeout,
        shutdown_timeout,
    ):
        """Preflight reviewed package and hold its exact loopback port for a test."""
        if self.attempted:
            raise RuntimeError("guarded run already attempted")
        try:
            digest = checked_package(receipt_path, receipt_sha256, source_head, bundle)
            target = bundle
            for part in (
                "Contents",
                "Resources",
                "app",
                "client",
                "adea-desktop-target.json",
            ):
                target = target / part
                if target.is_symlink():
                    raise ValueError("client target path contains a symlink")
            port = port_from_target(target)
            if type(expected_port) is not int or port != expected_port:
                raise ValueError("client target port mismatch")
            if (
                type(shell_port) is not int
                or not 1 <= shell_port <= 65535
                or shell_port == port
            ):
                raise ValueError("shell port must be valid and distinct from stub port")
            self.stub = OwnedLoopbackStub(port)
            if not self.stub.healthy():
                raise RuntimeError("loopback stub unavailable")
            env = child_environment(home, data, self.guardian.lease, digest)
            env["ADEA_SHELL_PORT"] = str(shell_port)
        except BaseException:
            self.attempted = True
            self.receipt = CleanupReceipt(self.guardian.lease)
            self.receipt.record("group_unverified")
            try:
                if self.stub is not None:
                    self.stub.close()
            finally:
                self.receipt.retain(
                    Path(self.guardian.lease.parent)
                    / ("cleanup-" + self.guardian.lease.name + ".json")
                )
            raise
        result = self.run(
            launcher,
            env,
            ops,
            startup_timeout=startup_timeout,
            shutdown_timeout=shutdown_timeout,
        )
        if result:
            self.stub.close()
        return result

    def run(self, launcher, env, ops, *, startup_timeout, shutdown_timeout):
        if self.attempted:
            raise RuntimeError("guarded run already attempted")
        self.attempted = True

        # Defer actual lease release until the receipt has been persisted.
        class Custody:
            def close(self):
                pass

        self.receipt = CleanupReceipt(Custody())
        try:
            result = simulate_owned_group(
                self.guardian.lease,
                launcher,
                env,
                ops,
                self.receipt,
                startup_timeout=startup_timeout,
                shutdown_timeout=shutdown_timeout,
            )
        except BaseException:
            if not self.receipt.events or self.receipt.events[-1] != "group_unverified":
                self.receipt.record("group_unverified")
            raise
        finally:
            path = Path(self.guardian.lease.parent) / (
                "cleanup-" + self.guardian.lease.name + ".json"
            )
            self.receipt.retain(path)
        if result:
            self.guardian.close()
        return result


def run_direct_canary(*_args, **_kwargs):
    """Hard refusal until the exact implementation and artifact are admitted."""
    raise RuntimeError("direct native canary is not admitted; execution is unavailable")


if __name__ == "__main__":
    run_direct_canary()


class _ReviewedChildOps(OwnedGroupProcessOps):
    """Capture bounded output; direct-child signal assumes exclusive wait ownership."""

    LIMIT = 65536

    def __init__(self, launcher):
        self.launcher = launcher
        self.output = {"stdout": bytearray(), "stderr": bytearray()}
        self.truncated = {"stdout": False, "stderr": False}
        self.threads = []
        self.lock = threading.Lock()

    def spawn(self, launcher, *, env, pass_fds, start_new_session):
        if launcher != self.launcher:
            raise ValueError("launcher differs from reviewed bundle")
        env = {**env, "ADEA_INSTALLED_CANARY_ADMITTED": "1"}
        child = subprocess.Popen(
            [launcher],
            env=env,
            pass_fds=pass_fds,
            start_new_session=start_new_session,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        for name in ("stdout", "stderr"):

            def drain(name=name):
                stream = getattr(child, name)
                try:
                    while chunk := stream.read(4096):
                        with self.lock:
                            remaining = self.LIMIT - len(self.output[name])
                            self.output[name].extend(chunk[:remaining])
                            if len(chunk) > remaining:
                                self.truncated[name] = True
                finally:
                    stream.close()

            thread = threading.Thread(target=drain, daemon=True)
            thread.start()
            self.threads.append(thread)
        return child

    def terminate_group(self, child):
        # The supervisor must be the sole waiter and SIGCHLD must not auto-reap.
        # PID identity and descendants remain unverified.
        if (
            signal.getsignal(signal.SIGCHLD) != signal.SIG_DFL
            or child.poll() is not None
        ):
            raise RuntimeError("owned leader identity is unverified")
        child.terminate()

    def persist(self, parent, name):
        for thread in self.threads:
            thread.join(timeout=0.1)
        with self.lock:
            captured = {key: bytes(value) for key, value in self.output.items()}
            truncated = dict(self.truncated)
        marker = b"adea-installed-acceptance-sdk-partition-evidence "
        marker_observed = False
        for data in captured.values():
            for line in data.splitlines(keepends=True):
                if not line.endswith(b"\n") or not line.startswith(marker):
                    continue
                try:
                    value = json.loads(line[len(marker) :])
                    marker_observed |= (
                        isinstance(value, dict)
                        and set(value)
                        == {
                            "contract",
                            "profileId",
                            "sdkViewRenderer",
                            "sdkViewId",
                            "sdkViewPartition",
                            "sdkCreateReturned",
                        }
                        and all(
                            isinstance(value[k], str) and value[k]
                            for k in ("contract", "profileId", "sdkViewPartition")
                        )
                        and value["sdkViewRenderer"] == "native"
                        and type(value["sdkViewId"]) is int
                        and value["sdkViewId"] > 0
                        and value["sdkCreateReturned"] is True
                    )
                except (ValueError, UnicodeDecodeError):
                    pass
        observation = {
            "native_readiness": "unverified",
            "sdk_marker_observed": marker_observed,
            "sdk_marker_authentication": "unverified textual output",
            "truncated": truncated,
            "drainers_alive": any(t.is_alive() for t in self.threads),
        }
        for suffix, data in (
            ("stdout", captured["stdout"]),
            ("stderr", captured["stderr"]),
            ("observation.json", json.dumps(observation).encode()),
        ):
            path = parent / ("startup-" + name + "." + suffix)
            fd = os.open(
                path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600
            )
            with os.fdopen(fd, "wb") as output:
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


class ReviewedRunError(RuntimeError):
    def __init__(self, run, output_error=None):
        super().__init__("reviewed run failed; preserve guardian and quarantine")
        self.run = run
        self.output_error = output_error


def _fresh_run_directories(lease):
    """Create new private run paths under the held parent; never adopt entries."""
    lease.validate()
    paths = []
    for suffix in ("home", "data"):
        name = lease.name + "-" + suffix
        os.mkdir(name, 0o700, dir_fd=lease.parent_fd)
        os.fsync(lease.parent_fd)
        fd = os.open(
            name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=lease.parent_fd
        )
        try:
            held = os.fstat(fd)
            named = os.stat(name, dir_fd=lease.parent_fd, follow_symlinks=False)
            if (
                held.st_uid != os.geteuid()
                or stat.S_IMODE(held.st_mode) != 0o700
                or (held.st_dev, held.st_ino) != (named.st_dev, named.st_ino)
            ):
                raise ValueError("new run directory is not private and owned")
        finally:
            os.close(fd)
        paths.append(os.path.join(lease.parent, name))
    os.fsync(lease.parent_fd)
    return tuple(paths)


def _checked_runner_revision() -> str:
    """Bind the executing runner and imported helpers to clean tracked HEAD."""
    import re

    root = Path(__file__).resolve().parents[2]
    env = {"PATH": "/usr/bin:/bin", "HOME": "/var/empty", "GIT_CONFIG_NOSYSTEM": "1"}

    def git(*args):
        return subprocess.run(
            ["/usr/bin/git", *args],
            cwd=root,
            env=env,
            capture_output=True,
            timeout=10,
            check=True,
        ).stdout

    revision = git("rev-parse", "HEAD").decode("ascii").strip()
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("invalid runner revision")
    git("diff", "--quiet", "HEAD", "--")
    modules = {
        "installed_app_direct_canary": "scripts/installed-app/installed_app_direct_canary.py",
        "installed_app_native_lease": "scripts/installed-app/installed_app_native_lease.py",
        "installed_app_canary_guardian": "scripts/installed-app/installed_app_canary_guardian.py",
        "installed_app_canary_loopback": "scripts/installed-app/installed_app_canary_loopback.py",
        "installed_app_package_receipt": "scripts/installed-app/installed_app_package_receipt.py",
        "installed_app_package_stage": "scripts/installed-app/installed_app_package_stage.py",
    }
    for name, relative in modules.items():
        module = (
            sys.modules.get(name)
            if name != "installed_app_direct_canary"
            else sys.modules[__name__]
        )
        path = root / relative
        if module is None or Path(module.__file__).resolve(strict=True) != path:
            raise ValueError("loaded runner helper path mismatch")
        if path.read_bytes() != git("show", revision + ":" + relative):
            raise ValueError("loaded runner helper bytes differ from HEAD")
    return revision


def run_reviewed_artifact(
    *,
    parent,
    receipt_path,
    receipt_sha256,
    source_head,
    bundle,
    expected_port,
    shell_port,
    startup_timeout,
    shutdown_timeout,
    record_path=None,
    record_sha256=None,
):
    """Require one exact reviewed admission before any guardian or child."""
    if record_path is None or record_sha256 is None:
        raise RuntimeError("exact artifact is not admitted")
    if not bundle.is_absolute() or str(bundle) != str(bundle.resolve(strict=True)):
        raise ValueError("bundle must be canonical")
    if not (0 < startup_timeout <= 60 and 0 < shutdown_timeout <= 60):
        raise ValueError("timeouts must be bounded")
    runner_revision = _checked_runner_revision()
    expected = {
        "runner_revision": runner_revision,
        "bundle": str(bundle),
        "parent": parent,
        "receipt_sha256": receipt_sha256,
        "source_head": source_head,
        "stub_port": expected_port,
        "shell_port": shell_port,
        "startup_timeout": startup_timeout,
        "shutdown_timeout": shutdown_timeout,
    }
    consume_admission(record_path, record_sha256, expected)
    checked_package(receipt_path, receipt_sha256, source_head, bundle)
    launcher = str(bundle / "Contents/MacOS/launcher")
    run = GuardedSyntheticRun(parent)
    ops = _ReviewedChildOps(launcher)
    try:
        home, data = _fresh_run_directories(run.guardian.lease)
        result = run.run_verified(
            receipt_path,
            receipt_sha256,
            source_head,
            bundle,
            expected_port,
            shell_port,
            home,
            data,
            launcher,
            ops,
            startup_timeout=startup_timeout,
            shutdown_timeout=shutdown_timeout,
        )
    except BaseException as error:
        try:
            ops.persist(Path(run.guardian.lease.parent), run.guardian.lease.name)
        except BaseException as output_error:
            raise ReviewedRunError(run, output_error) from error
        raise ReviewedRunError(run) from error
    try:
        ops.persist(Path(run.guardian.lease.parent), run.guardian.lease.name)
    except BaseException as error:
        raise ReviewedRunError(run, error) from error
    return run, result


def consume_admission(record_path: Path, expected_sha256: str, expected: dict) -> None:
    """Consume a matching private record once; this alone never admits execution.

    Cooperative-owner boundary: a same-UID adversary able to replace paths is
    outside this protocol. A consumed marker is permanent, including failures.
    """
    import hashlib
    import re

    if not isinstance(expected_sha256, str) or not re.fullmatch(
        r"[0-9a-f]{64}", expected_sha256
    ):
        raise ValueError("invalid reviewed admission digest")
    fields = {
        "runner_revision",
        "bundle",
        "parent",
        "receipt_sha256",
        "source_head",
        "stub_port",
        "shell_port",
        "startup_timeout",
        "shutdown_timeout",
    }
    if not isinstance(expected, dict) or set(expected) != fields:
        raise ValueError("invalid admission tuple")
    for key, pattern in (
        ("runner_revision", r"[0-9a-f]{40}"),
        ("source_head", r"[0-9a-f]{40}"),
        ("receipt_sha256", r"[0-9a-f]{64}"),
    ):
        if not isinstance(expected[key], str) or not re.fullmatch(
            pattern, expected[key]
        ):
            raise ValueError("invalid admission digest")
    for key in ("bundle", "parent"):
        value = expected[key]
        if (
            not isinstance(value, str)
            or not os.path.isabs(value)
            or os.path.realpath(value) != value
        ):
            raise ValueError("admission paths must be canonical")
    for key in ("stub_port", "shell_port"):
        if type(expected[key]) is not int or not 1 <= expected[key] <= 65535:
            raise ValueError("invalid admission port")
    if expected["stub_port"] == expected["shell_port"]:
        raise ValueError("admission ports must be distinct")
    for key in ("startup_timeout", "shutdown_timeout"):
        if type(expected[key]) is not int or not 1 <= expected[key] <= 60:
            raise ValueError("invalid admission timeout")
    if (
        not record_path.is_absolute()
        or str(record_path.parent) != expected["parent"]
        or str(record_path.parent) != os.path.realpath(record_path.parent)
    ):
        raise ValueError("record parent must be canonical")
    directory = os.open(
        record_path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    )
    try:
        parent_stat = os.fstat(directory)
        if (
            parent_stat.st_uid != os.geteuid()
            or stat.S_IMODE(parent_stat.st_mode) != 0o700
        ):
            raise ValueError("record parent must be private and owned")
        fd = os.open(
            record_path.name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
            dir_fd=directory,
        )
        try:
            held = os.fstat(fd)
            if (
                not stat.S_ISREG(held.st_mode)
                or held.st_uid != os.geteuid()
                or stat.S_IMODE(held.st_mode) != 0o600
                or held.st_nlink != 1
                or held.st_size > 8192
            ):
                raise ValueError("admission record must be private single-link file")
            data = os.read(fd, 8193)
            if len(data) > 8192:
                raise ValueError("admission record too large")
            if hashlib.sha256(data).hexdigest() != expected_sha256:
                raise ValueError("admission record digest mismatch")

            def unique(pairs):
                result = {}
                for key, value in pairs:
                    if key in result:
                        raise ValueError("duplicate admission field")
                    result[key] = value
                return result

            record = json.loads(data, object_pairs_hook=unique)
            if (
                not isinstance(record, dict)
                or record != expected
                or set(record) != fields
            ):
                raise ValueError("admission tuple mismatch")
            named = os.stat(record_path.name, dir_fd=directory, follow_symlinks=False)
            if (named.st_dev, named.st_ino) != (held.st_dev, held.st_ino):
                raise ValueError("admission record changed")
            # A digest-keyed marker blocks renamed or copied identical records.
            consumed = "admission-consumed-" + expected_sha256
            marker = os.open(
                consumed,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=directory,
            )
            try:
                os.write(marker, (expected_sha256 + "\n").encode())
                os.fsync(marker)
            finally:
                os.close(marker)
            os.fsync(directory)
        finally:
            os.close(fd)
    finally:
        os.close(directory)
