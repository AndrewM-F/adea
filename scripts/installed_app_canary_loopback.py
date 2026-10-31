"""Owned loopback-only refusal stub for a future native canary.

This owns one IPv4 listener and never connects outward. It is a cloud-proxy
boundary only: it cannot restrict WebKit, CEF or any other process's network.
It does not admit or start the application.
"""

from __future__ import annotations

import json
import os
import re
import socket
import stat
import threading
from pathlib import Path


_ORIGIN = re.compile(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})\Z")


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate canary client target field")
        result[key] = value
    return result


def port_from_target(path: Path) -> int:
    """Require the package's reviewed target to name a numeric loopback port."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        entry = os.fstat(fd)
        if (
            not stat.S_ISREG(entry.st_mode)
            or entry.st_nlink != 1
            or entry.st_size > 4096
        ):
            raise ValueError("canary client target must be a regular file")
        with os.fdopen(fd, "r") as target:
            fd = -1
            data = json.load(target, object_pairs_hook=_unique_object)
    finally:
        if fd != -1:
            os.close(fd)
    if not isinstance(data, dict) or set(data) != {"mode", "cloudOrigin"}:
        raise ValueError("invalid canary client target")
    origin = data.get("cloudOrigin")
    match = _ORIGIN.fullmatch(origin) if isinstance(origin, str) else None
    if data.get("mode") != "local" or match is None:
        raise ValueError("canary client target must use numeric IPv4 loopback")
    port = int(match.group(1))
    if port > 65535:
        raise ValueError("invalid canary loopback port")
    return port


class OwnedLoopbackStub:
    """Keep the exact target port bound; all requests receive a fixed refusal."""

    def __init__(self, port: int):
        if type(port) is not int or not 0 <= port <= 65535:
            raise ValueError("invalid loopback port")
        self._socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._stop = threading.Event()
        self._failure: OSError | None = None
        try:
            # Do not enable SO_REUSEPORT or attach to an existing listener.
            self._socket.bind(("127.0.0.1", port))
            self._socket.listen(8)
            self._socket.settimeout(0.2)
        except BaseException:
            self._socket.close()
            raise
        self.port = self._socket.getsockname()[1]
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                connection, peer = self._socket.accept()
            except socket.timeout:
                continue
            except OSError as error:
                if self._stop.is_set():
                    return
                self._failure = error
                return
            with connection:
                if peer[0] != "127.0.0.1":
                    continue
                connection.settimeout(0.5)
                try:
                    connection.recv(4096)
                    connection.sendall(
                        b"HTTP/1.1 503 Service Unavailable\r\n"
                        b"Content-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                except OSError:
                    pass

    def healthy(self) -> bool:
        return (
            not self._stop.is_set()
            and self._failure is None
            and self._thread.is_alive()
        )

    def close(self) -> None:
        self._stop.set()
        self._socket.close()
        self._thread.join(timeout=2)
        if self._thread.is_alive():
            raise RuntimeError("canary loopback stub did not stop")
        if self._failure is not None:
            raise RuntimeError("canary loopback stub failed") from self._failure

    def __enter__(self) -> "OwnedLoopbackStub":
        return self

    def __exit__(self, *_args: object) -> None:
        self.close()
