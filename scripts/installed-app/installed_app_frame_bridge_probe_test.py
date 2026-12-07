"""Judgement and serving controls for the cross-origin frame bridge probe."""

import json
import socket
import tempfile
import threading
import unittest
import urllib.parse
import urllib.request
from pathlib import Path

from installed_app_frame_bridge_probe import BRIDGES, evaluate, run_probe


def seen(**overrides):
    return {name: overrides.get(name, "undefined") for name in BRIDGES}


MAIN = {
    "framed": False,
    "origin": "http://127.0.0.1:1",
    "seen": seen(__electrobunEventBridge="object", __electrobunInternalBridge="object"),
}
CHILD = {"framed": True, "origin": "http://localhost:2", "seen": seen()}


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class EvaluateTests(unittest.TestCase):
    def test_pass_when_only_the_main_frame_has_bridges(self):
        self.assertEqual(evaluate({"main": MAIN, "child": CHILD}), ("PASS", []))

    def test_fail_when_the_child_frame_has_any_bridge(self):
        for name in BRIDGES:
            child = {**CHILD, "seen": seen(**{name: "object"})}
            verdict, reasons = evaluate({"main": MAIN, "child": child})
            self.assertEqual(verdict, "FAIL")
            self.assertTrue(any(name in reason for reason in reasons))

    def test_fail_when_the_main_frame_lacks_the_internal_bridge(self):
        main = {**MAIN, "seen": seen(__electrobunEventBridge="object")}
        self.assertEqual(evaluate({"main": main, "child": CHILD})[0], "FAIL")

    def test_fail_when_the_probe_is_not_cross_origin_or_not_framed(self):
        same = {**CHILD, "origin": MAIN["origin"]}
        self.assertEqual(evaluate({"main": MAIN, "child": same})[0], "FAIL")
        top = {**CHILD, "framed": False}
        self.assertEqual(evaluate({"main": MAIN, "child": top})[0], "FAIL")

    def test_missing_reports_are_not_a_pass(self):
        self.assertEqual(evaluate({"main": MAIN})[0], "MISSING")
        self.assertEqual(evaluate({})[0], "MISSING")


class ServeTests(unittest.TestCase):
    def test_pages_embed_a_cross_origin_child_and_collect_reports(self):
        main_port, child_port = free_port(), free_port()
        with tempfile.TemporaryDirectory() as directory:
            receipt = Path(directory) / "receipt.json"
            box = {}
            thread = threading.Thread(
                target=lambda: box.update(
                    result=run_probe(main_port, child_port, 15, receipt)
                )
            )
            thread.start()
            page = fetch(f"http://127.0.0.1:{main_port}/", retries=50)
            self.assertIn(f"http://localhost:{child_port}/child", page)
            self.assertIn("window.top !== window", page)
            child = fetch(f"http://127.0.0.1:{child_port}/child")
            self.assertIn('frame: "child"', child)
            self.assertIn("new Image().src", child)
            for frame, body in (("main", MAIN), ("child", CHILD)):
                query = urllib.parse.urlencode(
                    {
                        "frame": frame,
                        "framed": str(body["framed"]).lower(),
                        "origin": body["origin"],
                        "seen": json.dumps(body["seen"]),
                    }
                )
                # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected - test helper fetching its own loopback server
                urllib.request.urlopen(f"http://127.0.0.1:{main_port}/report?{query}")
            thread.join(20)
            self.assertEqual(box["result"]["verdict"], "PASS")
            self.assertEqual(json.loads(receipt.read_text())["verdict"], "PASS")

    def test_timeout_without_reports_is_missing(self):
        with tempfile.TemporaryDirectory() as directory:
            result = run_probe(
                free_port(), free_port(), 0.3, Path(directory) / "r.json"
            )
            self.assertEqual(result["verdict"], "MISSING")


def fetch(url, retries=1):
    for attempt in range(retries):
        try:
            # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected - test helper fetching its own loopback server
            return urllib.request.urlopen(url).read().decode()
        except OSError:
            if attempt == retries - 1:
                raise
            threading.Event().wait(0.1)


if __name__ == "__main__":
    unittest.main()
