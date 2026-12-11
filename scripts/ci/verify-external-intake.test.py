import importlib.util
import subprocess
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "intake", Path(__file__).with_name("verify-external-intake.py")
)
intake = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(intake)
PROJECT = intake.PROJECT
MR = f"projects/{PROJECT}/merge_requests/7"
MEMBER = f"projects/{PROJECT}/members/all/11"
NOTE = f"{MR}/notes/22"
VERSIONS = f"{MR}/versions?per_page=1"
BRANCH = f"projects/{PROJECT}/repository/branches/main"
AT = "2026-12-11T01:00:00+00:00"


class IntakeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name) / "work"
        self.repo.mkdir()
        self.bare = Path(tmp.name) / "bare"
        self.git("init", "-q", "--initial-branch=main")
        self.git("config", "user.name", "Outside Contributor")
        self.git("config", "user.email", "person@example.invalid")
        self.git("commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "Base")
        self.base = self.git("rev-parse", "HEAD")
        self.head = self.commit(signoff=True)
        self.rows = {
            MR: {"iid": 7, "project_id": PROJECT, "target_project_id": PROJECT,
                 "source_project_id": 8, "target_branch": "main", "state": "opened",
                 "sha": self.head, "diff_refs": {"base_sha": self.base, "head_sha": self.head, "start_sha": self.base},
                 "author": {"id": 12}},
            VERSIONS: [{"id": 9, "base_commit_sha": self.base, "head_commit_sha": self.head,
                        "state": "collected", "created_at": AT, "start_commit_sha": self.base}],
            BRANCH: {"name": "main", "protected": True, "commit": {"id": self.base}},
            MEMBER: {"id": 11, "state": "active", "access_level": 40, "locked": False,
                     "membership_state": "active", "expires_at": None},
            NOTE: {"id": 22, "noteable_type": "MergeRequest", "project_id": PROJECT,
                   "noteable_iid": 7, "author": {"id": 11}, "system": False, "imported": False,
                   "created_at": AT, "updated_at": AT, "body": self.approval()},
        }
        self.gets = []

    def approval(self):
        return f"DCO-Intake: {PROJECT}!7 source 8 version 9 base {self.base} head {self.head}"

    def git(self, *args):
        return subprocess.check_output(
            ["git", "-C", str(self.repo), *args], text=True
        ).strip()

    def commit(self, *, signoff):
        args = ["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "Fork change"]
        if signoff:
            args.append("--signoff")
        self.git(*args)
        return self.git("rev-parse", "HEAD")

    def request(self, path):
        self.gets.append(path)
        return deepcopy(self.rows[path])

    def check(self, request=None):
        self.git("clone", "-q", "--bare", str(self.repo), str(self.bare))
        return intake.verify(self.bare, 7, self.base, self.head, 11, 22, request or self.request)

    def test_approved_exact_diff_and_matching_trailer_in_bare_store(self):
        self.assertEqual(self.check()[:2], (8, 9))
        self.assertEqual(self.gets, [MR, VERSIONS, MEMBER, NOTE] * 2)
        self.assertFalse((self.bare / "worktree").exists())

    def test_note_by_fork_author_cannot_approve(self):
        self.rows[NOTE]["author"]["id"] = 12
        with self.assertRaises(intake.InvalidIntake):
            self.check()

    def test_developer_not_a_maintainer(self):
        self.rows[MEMBER]["access_level"] = 30
        with self.assertRaises(intake.InvalidIntake):
            self.check()

    def test_untrusted_imported_note(self):
        self.rows[NOTE]["imported"] = True
        with self.assertRaises(intake.InvalidIntake):
            self.check()

    def test_same_project_is_not_external_path(self):
        self.rows[MR]["source_project_id"] = PROJECT
        with self.assertRaises(intake.InvalidIntake):
            self.check()

    def test_another_note_scope_rejected(self):
        self.rows[NOTE]["noteable_iid"] = 6
        with self.assertRaises(intake.InvalidIntake):
            self.check()

    def test_new_diff_version_invalidates_note_even_if_sha_reappears(self):
        self.rows[VERSIONS][0]["id"] = 10
        with self.assertRaises(intake.InvalidIntake):
            self.check()

    def test_deleted_or_replaced_approval_during_check_is_rejected(self):
        def changed(path):
            if path == NOTE and NOTE in self.gets:
                raise intake.InvalidIntake("GitLab evidence unavailable")
            return self.request(path)

        with self.assertRaises(intake.InvalidIntake):
            self.check(changed)

    def test_unsigned_commit_rejected_even_if_approved(self):
        self.head = self.commit(signoff=False)
        self.rows[MR]["sha"] = self.head
        self.rows[MR]["diff_refs"]["head_sha"] = self.head
        self.rows[VERSIONS][0]["head_commit_sha"] = self.head
        self.rows[NOTE]["body"] = self.approval()
        with self.assertRaisesRegex(intake.InvalidIntake, "DCO"):
            self.check()

    def prepare_candidate(self):
        self.git("clone", "-q", "--bare", str(self.repo), str(self.bare))
        self.bare_git("update-ref", "refs/heads/main", self.base)
        self.ref = f"refs/adea-intake/7/{self.head}"

    def bare_git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.bare), *args], text=True).strip()

    def stage(self, request=None):
        return intake.stage_candidate(
            self.bare, 7, self.base, self.head, 11, 22, request or self.request
        )

    def assert_no_candidate(self):
        self.assertEqual(self.bare_git("for-each-ref", "--format=%(refname)", "refs/adea-intake"), "")

    def test_staging_preserves_exact_author_and_only_adds_non_branch_ref(self):
        self.prepare_candidate()
        before = self.bare_git("for-each-ref", "--format=%(refname)")
        receipt = self.stage()
        self.assertEqual(receipt["local_candidate_ref"], self.ref)
        self.assertFalse(receipt["validation_performed"])
        self.assertFalse(receipt["merge_authorized"])
        self.assertEqual(receipt["head_sha"], self.head)
        self.assertEqual(self.bare_git("rev-parse", self.ref), self.head)
        self.assertEqual(self.bare_git("show", "-s", "--format=%an", self.ref), "Outside Contributor")
        self.assertEqual(self.bare_git("rev-parse", "refs/heads/main"), self.base)
        self.assertEqual(self.bare_git("for-each-ref", "--format=%(refname)"),
                         f"{self.ref}\n{before}")
        self.assertFalse((self.bare / "worktree").exists())

    def test_unsigned_never_stages_even_if_approved(self):
        self.head = self.commit(signoff=False)
        self.rows[MR]["sha"] = self.head
        self.rows[MR]["diff_refs"]["head_sha"] = self.head
        self.rows[VERSIONS][0]["head_commit_sha"] = self.head
        self.rows[NOTE]["body"] = self.approval()
        self.prepare_candidate()
        with self.assertRaisesRegex(intake.InvalidIntake, "DCO"):
            self.stage()
        self.assert_no_candidate()

    def test_active_protected_target_must_be_reviewed_start_and_base(self):
        self.prepare_candidate()
        for path, key in [(BRANCH, "protected"), (VERSIONS, "start_commit_sha")]:
            with self.subTest(key=key):
                item = self.rows[path][0] if path == VERSIONS else self.rows[path]
                old = item[key]
                item[key] = False if key == "protected" else self.head
                with self.assertRaisesRegex(intake.InvalidIntake, "current protected main"):
                    self.stage()
                item[key] = old
                self.assert_no_candidate()
        self.rows[BRANCH]["commit"]["id"] = self.head
        with self.assertRaisesRegex(intake.InvalidIntake, "current protected main"):
            self.stage()
        self.assert_no_candidate()

    def test_local_target_cas_refuses_stale_or_moved_main(self):
        self.prepare_candidate()
        self.bare_git("update-ref", "refs/heads/main", self.head)
        with self.assertRaisesRegex(intake.InvalidIntake, "ref transaction failed"):
            self.stage()
        self.assert_no_candidate()

    def test_existing_candidate_ref_is_not_changed(self):
        self.prepare_candidate()
        self.bare_git("update-ref", self.ref, self.base)
        with self.assertRaisesRegex(intake.InvalidIntake, "ref transaction failed"):
            self.stage()
        self.assertEqual(self.bare_git("rev-parse", self.ref), self.base)

    def test_late_approval_loss_rolls_back_staged_ref(self):
        self.prepare_candidate()

        def changed(path):
            if path == NOTE and self.gets.count(NOTE) == 2:
                self.assertEqual(self.bare_git("rev-parse", self.ref), self.head)
                raise intake.InvalidIntake("note unavailable")
            return self.request(path)

        with self.assertRaisesRegex(intake.InvalidIntake, "note unavailable"):
            self.stage(changed)
        self.assert_no_candidate()

    def test_late_protected_target_change_rolls_back_staged_ref(self):
        self.prepare_candidate()

        def changed(path):
            if path == BRANCH and BRANCH in self.gets:
                self.assertEqual(self.bare_git("rev-parse", self.ref), self.head)
                self.rows[BRANCH]["commit"]["id"] = self.head
            return self.request(path)

        with self.assertRaisesRegex(intake.InvalidIntake, "current protected main"):
            self.stage(changed)
        self.assert_no_candidate()

    def test_late_local_target_change_rolls_back_staged_ref(self):
        self.prepare_candidate()

        def changed(path):
            if path == BRANCH and BRANCH in self.gets:
                self.bare_git("update-ref", "refs/heads/main", self.head)
            return self.request(path)

        with self.assertRaisesRegex(intake.InvalidIntake, "ref transaction failed"):
            self.stage(changed)
        self.assert_no_candidate()

    def test_no_worktree_or_provider_touch_for_nonbare_store(self):
        self.bare = self.repo
        with self.assertRaisesRegex(intake.InvalidIntake, "dedicated bare"):
            self.stage()
        self.assertEqual(self.gets, [])

    def test_staging_never_invokes_configured_ref_hook(self):
        self.prepare_candidate()
        marker = self.bare / "hook-ran"
        hooks = self.bare / "hooks"
        hook = hooks / "reference-transaction"
        hook.write_text(f"#!/bin/sh\ntouch '{marker}'\n")
        hook.chmod(0o755)
        self.stage()
        self.assertFalse(marker.exists())

    def test_no_provider_writes_or_shell_passthrough(self):
        response = subprocess.CompletedProcess([], 0, stdout='{"id":7}')
        with patch.object(intake.subprocess, "run", return_value=response) as run:
            self.assertEqual(intake.api(MR), {"id": 7})
        self.assertEqual(run.call_args.args[0], [
            "glab", "api", "--hostname", "gitlab.com", "--method", "GET", MR
        ])


if __name__ == "__main__":
    unittest.main()
