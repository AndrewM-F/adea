#!/usr/bin/env python3
"""Cross-origin frame probe for the Electrobun native bridges (#1834).

Serves a main page on 127.0.0.1:<main-port> that embeds a child page served from
localhost:<child-port> (a different origin). Both pages report which Electrobun
bridge globals exist in their own V8 context. The app under test (the installed
canary, started by the guarded step, with this URL as its cloud) must show the
bridges in the main frame and none in the cross-origin frame.

This script never launches an app. It only serves, collects and judges.
"""

from __future__ import annotations

import argparse
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BRIDGES = (
    "__electrobunEventBridge",
    "__electrobunHostBridge",
    "__electrobunBunBridge",
    "__electrobunInternalBridge",
)
# The window is not sandboxed, so the main frame needs at least the event bridge
# and the internal bridge that window dragging relies on.
MAIN_REQUIRED = ("__electrobunEventBridge", "__electrobunInternalBridge")

_PAGE = """<!doctype html><meta charset="utf-8"><title>bridge probe %(frame)s</title>
<body>%(body)s<script>
(function () {
  var names = %(names)s, seen = {};
  names.forEach(function (n) { seen[n] = typeof window[n]; });
  var q = new URLSearchParams({
    frame: "%(frame)s", framed: String(window.top !== window),
    origin: location.origin, seen: JSON.stringify(seen)
  });
  new Image().src = "http://127.0.0.1:%(main)d/report?" + q.toString();
})();
</script>
"""


def evaluate(reports: dict) -> tuple[str, list[str]]:
    """Return (verdict, reasons). Verdict is PASS, FAIL or MISSING."""
    main, child = reports.get("main"), reports.get("child")
    if main is None or child is None:
        gone = [name for name, rep in (("main", main), ("child", child)) if rep is None]
        return "MISSING", [f"no report from the {name} frame" for name in gone]
    reasons = []
    if main.get("framed") is not False:
        reasons.append("the main page was itself framed")
    if child.get("framed") is not True:
        reasons.append("the child page did not run inside a frame")
    if main.get("origin") == child.get("origin"):
        reasons.append("main and child share an origin, so the probe proves nothing")
    for name in MAIN_REQUIRED:
        if main["seen"].get(name) == "undefined" or name not in main["seen"]:
            reasons.append(f"main frame lacks {name}")
    for name in BRIDGES:
        if child["seen"].get(name) != "undefined":
            reasons.append(f"cross-origin frame has {name} ({child['seen'].get(name)})")
    return ("FAIL" if reasons else "PASS"), reasons


def make_handler(main_port: int, child_port: int, reports: dict, lock: threading.Lock):
    names = json.dumps(list(BRIDGES))

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _send(self, status, body=b"", kind="text/html; charset=utf-8"):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            url = urlparse(self.path)
            if url.path == "/report":
                q = {k: v[0] for k, v in parse_qs(url.query).items()}
                try:
                    report = {
                        "framed": q["framed"] == "true",
                        "origin": q["origin"],
                        "seen": json.loads(q["seen"]),
                        "user_agent": self.headers.get("User-Agent", ""),
                    }
                    frame = q["frame"]
                    if frame not in ("main", "child"):
                        raise ValueError(frame)
                except (KeyError, ValueError):
                    return self._send(400)
                with lock:
                    reports[frame] = report
                return self._send(204)
            on_main = self.server.server_port == main_port
            if on_main and url.path == "/":
                body = (
                    f'<iframe id="child" width="400" height="200" '
                    f'src="http://localhost:{child_port}/child"></iframe>'
                )
                frame = "main"
            elif not on_main and url.path == "/child":
                body, frame = "child frame", "child"
            else:
                return self._send(404)
            page = _PAGE % {"frame": frame, "body": body, "names": names, "main": main_port}
            return self._send(200, page.encode())

    return Handler


def run_probe(main_port: int, child_port: int, timeout: float, receipt: Path | None) -> dict:
    reports: dict = {}
    lock = threading.Lock()
    handler = make_handler(main_port, child_port, reports, lock)
    servers = [ThreadingHTTPServer(("127.0.0.1", port), handler) for port in (main_port, child_port)]
    for server in servers:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with lock:
                if "main" in reports and "child" in reports:
                    break
            time.sleep(0.2)
        with lock:
            snapshot = dict(reports)
    finally:
        for server in servers:
            server.shutdown()
            server.server_close()
    verdict, reasons = evaluate(snapshot)
    result = {
        "verdict": verdict,
        "reasons": reasons,
        "main_url": f"http://127.0.0.1:{main_port}/",
        "child_origin": f"http://localhost:{child_port}",
        "reports": snapshot,
    }
    if receipt is not None:
        receipt.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    return result


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--main-port", type=int, default=18080)
    parser.add_argument("--child-port", type=int, default=18081)
    parser.add_argument("--timeout", type=float, default=600.0)
    parser.add_argument("--receipt", type=Path)
    args = parser.parse_args(argv)
    if args.main_port == args.child_port or not all(
        1024 <= p <= 65535 for p in (args.main_port, args.child_port)
    ):
        parser.error("ports must be distinct and in 1024-65535")
    print(f"load http://127.0.0.1:{args.main_port}/ in the app under test", flush=True)
    result = run_probe(args.main_port, args.child_port, args.timeout, args.receipt)
    print(json.dumps(result, sort_keys=True))
    print(f"{result['verdict']} cross-origin frame bridge probe: " + "; ".join(result["reasons"]))
    return {"PASS": 0, "FAIL": 1, "MISSING": 2}[result["verdict"]]


if __name__ == "__main__":
    sys.exit(main())
