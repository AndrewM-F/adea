import http.client
import json
import os
import tempfile
import unittest
from pathlib import Path

from installed_app_canary_loopback import OwnedLoopbackStub, port_from_target


class CanaryLoopbackTest(unittest.TestCase):
    def test_target_requires_exact_numeric_loopback_origin(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "target.json"
            target.write_text(
                json.dumps({"mode": "local", "cloudOrigin": "http://127.0.0.1:1234"})
            )
            self.assertEqual(port_from_target(target), 1234)
            for origin in (
                "http://localhost:1234",
                "https://127.0.0.1:1234",
                "http://127.0.0.2:1234",
                "http://127.0.0.1:0",
                "http://127.0.0.1:65536",
                "http://127.0.0.1:1234/path",
            ):
                target.write_text(json.dumps({"mode": "local", "cloudOrigin": origin}))
                with self.subTest(origin=origin), self.assertRaises(ValueError):
                    port_from_target(target)
            target.write_text(
                '{"mode":"local","mode":"local","cloudOrigin":"http://127.0.0.1:1234"}'
            )
            with self.assertRaises(ValueError):
                port_from_target(target)
            target.write_text(
                json.dumps(
                    {
                        "mode": "local",
                        "cloudOrigin": "http://127.0.0.1:1234",
                        "extra": 1,
                    }
                )
            )
            with self.assertRaises(ValueError):
                port_from_target(target)

    def test_target_rejects_symlinks_and_hardlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "target.json"
            target.write_text('{"mode":"local","cloudOrigin":"http://127.0.0.1:1234"}')
            link = Path(directory) / "link"
            link.symlink_to(target)
            with self.assertRaises((ValueError, OSError)):
                port_from_target(link)
            link.unlink()
            os.link(target, link)
            with self.assertRaises(ValueError):
                port_from_target(target)

    def test_listener_refuses_requests_and_rejects_competing_owner(self):
        with OwnedLoopbackStub(0) as stub:
            self.assertTrue(stub.healthy())
            with self.assertRaises(OSError):
                OwnedLoopbackStub(stub.port)
            connection = http.client.HTTPConnection("127.0.0.1", stub.port, timeout=2)
            connection.request("GET", "/anything")
            response = connection.getresponse()
            self.assertEqual(response.status, 503)
            self.assertEqual(response.read(), b"")
            connection.close()
        self.assertFalse(stub.healthy())


if __name__ == "__main__":
    unittest.main()
