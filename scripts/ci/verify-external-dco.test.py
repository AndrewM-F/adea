import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("verify-external-dco.py")
AUTHOR = "Adea Contributor"
EMAIL = "contributor@example.invalid"
MATCHING = f"Signed-off-by: {AUTHOR} <{EMAIL}>"


class ExternalDcoTest(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.repo = Path(self.scratch.name)
        self.git("init", "-q", "--initial-branch=main")
        self.git("config", "user.name", "Intake Maintainer")
        self.git("config", "user.email", "maintainer@example.invalid")
        self.base = self.commit("unsigned protected baseline", author="Maintainer")
        # A bare copy has no working tree, so successes prove metadata-only operation.
        self.bare = self.repo / "objects.git"

    def git(self, *args):
        return subprocess.check_output(
            ["git", "-C", str(self.repo), *args], text=True
        ).strip()

    def commit(self, message, *, author=AUTHOR):
        self.git("commit", "-q", "--allow-empty", "--no-gpg-sign",
                 "--author", f"{author} <{EMAIL}>", "-m", message)
        return self.git("rev-parse", "HEAD")

    def check(self, head, *, base=None):
        self.git("clone", "-q", "--bare", str(self.repo), str(self.bare))
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(self.bare), base or self.base, head],
            capture_output=True, text=True, check=False,
        )

    def test_matching_author_with_different_committer_and_unsigned_base_is_allowed(self):
        head = self.commit(f"Change\n\n{MATCHING}\nSigned-off-by: Reviewer <r@example.invalid>")
        result = self.check(head)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"{self.base}..{head}", result.stdout)
        self.assertEqual(self.git("show", "-s", "--format=%an", head), AUTHOR)

    def test_unsigned_commit_is_rejected(self):
        head = self.commit("Change")
        result = self.check(head)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(head, result.stderr)

    def test_mismatched_author_or_sign_off_is_rejected_without_echoing_identity(self):
        head = self.commit(f"Change\n\n{MATCHING}", author="Different Person")
        result = self.check(head)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Different Person", result.stderr)
        self.assertNotIn(EMAIL, result.stderr)

    def test_malformed_additional_trailer_rejected(self):
        head = self.commit(f"Change\n\n{MATCHING}\nSigned-off-by: no email")
        self.assertNotEqual(self.check(head).returncode, 0)

    def test_body_lookalike_is_not_a_trailer(self):
        head = self.commit(f"Change\n\n{MATCHING}\n\nThis body text follows the fake trailer.")
        self.assertNotEqual(self.check(head).returncode, 0)

    def test_every_commit_must_be_signed_not_just_head(self):
        unsigned = self.commit("Earlier unsigned change")
        head = self.commit(f"Later change\n\n{MATCHING}")
        result = self.check(head)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(unsigned, result.stderr)
        self.assertNotIn(head, result.stderr)

    def test_mutable_ref_is_rejected(self):
        self.commit(f"Change\n\n{MATCHING}")
        self.assertNotEqual(self.check("main").returncode, 0)

    def test_nonancestor_base_is_rejected(self):
        head = self.commit(f"Previous\n\n{MATCHING}")
        self.git("checkout", "-q", "--detach", self.base)
        divergent = self.commit(f"Different\n\n{MATCHING}")
        self.assertNotEqual(self.check(head, base=divergent).returncode, 0)


if __name__ == "__main__":
    unittest.main()
