#!/usr/bin/env python3
"""Verify an explicitly allowed Adea fork review without checking out or running fork code."""

import argparse
import datetime as dt
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path


PROJECT = 88672280
SHA = re.compile(r"[0-9a-f]{40}\Z")
dco_spec = importlib.util.spec_from_file_location(
    "external_dco", Path(__file__).with_name("verify-external-dco.py")
)
dco = importlib.util.module_from_spec(dco_spec)
dco_spec.loader.exec_module(dco)


class InvalidIntake(Exception):
    """Maintainer approval or immutable source evidence is missing."""


def api(path):
    result = subprocess.run(
        ["glab", "api", "--hostname", "gitlab.com", "--method", "GET", path],
        capture_output=True, encoding="utf-8", timeout=20, check=False,
    )
    if result.returncode != 0:
        raise InvalidIntake("GitLab evidence unavailable")
    return json.loads(result.stdout)


def positive(value):
    if type(value) is not int or value <= 0:
        raise InvalidIntake("expected a positive numeric GitLab ID")
    return value


def exact(value):
    if not isinstance(value, str) or not SHA.fullmatch(value):
        raise InvalidIntake("expected a full GitLab SHA")
    return value


def timestamp(value):
    instant = dt.datetime.fromisoformat(value)
    if instant.tzinfo is None:
        raise InvalidIntake("expected a timestamp with timezone")
    return instant


def snapshot(request, iid, base, head, approver, note_id):
    endpoint = f"projects/{PROJECT}/merge_requests/{iid}"
    mr = request(endpoint)
    source = positive(mr["source_project_id"])
    if (
        mr["iid"] != iid or mr["project_id"] != PROJECT or mr["target_project_id"] != PROJECT
        or source == PROJECT or mr["target_branch"] != "main" or mr["state"] != "opened"
        or mr["sha"] != head or mr["diff_refs"]["base_sha"] != base
        or mr["diff_refs"]["head_sha"] != head or mr["author"]["id"] == approver
    ):
        raise InvalidIntake("original open fork MR does not match the reviewed source")
    versions = request(f"{endpoint}/versions?per_page=1")
    if not isinstance(versions, list) or len(versions) != 1:
        raise InvalidIntake("latest immutable diff version unavailable")
    version = versions[0]
    version_id = positive(version["id"])
    if (
        version["base_commit_sha"] != base or version["head_commit_sha"] != head
        or version["state"] != "collected"
    ):
        raise InvalidIntake("latest collected diff version changed")
    member = request(f"projects/{PROJECT}/members/all/{approver}")
    if (
        member["id"] != approver or member["state"] != "active"
        or member["locked"] is not False or member["membership_state"] != "active"
        or member["access_level"] not in (40, 50)
        or (member.get("expires_at") and dt.date.fromisoformat(member["expires_at"])
            <= dt.datetime.now(dt.timezone.utc).date())
    ):
        raise InvalidIntake("approver is not a current Adea maintainer")
    note = request(f"{endpoint}/notes/{note_id}")
    expected = f"DCO-Intake: {PROJECT}!{iid} source {source} version {version_id} base {base} head {head}"
    if (
        note["id"] != note_id or note["noteable_type"] != "MergeRequest"
        or note["project_id"] != PROJECT or note["noteable_iid"] != iid
        or note["author"]["id"] != approver or note["system"] is not False
        or note["imported"] is not False
        or note["body"].strip() != expected or note["updated_at"] != note["created_at"]
        or timestamp(note["created_at"]) < timestamp(version["created_at"])
    ):
        raise InvalidIntake("no unchanged maintainer authorization for this exact diff")
    return source, version_id, note["created_at"]


def verify(repo, iid, base, head, approver, note_id, request=api):
    positive(iid)
    positive(approver)
    positive(note_id)
    exact(base)
    exact(head)
    start = snapshot(request, iid, base, head, approver, note_id)
    failures = dco.verify(repo, base, head)
    if failures:
        raise InvalidIntake(f"{len(failures)} reviewed commit(s) failed the matching-author DCO check")
    if start != snapshot(request, iid, base, head, approver, note_id):
        raise InvalidIntake("approval or reviewed diff changed while checking commits")
    return start


def candidate_git(repo, *args, input_text=None):
    # A dedicated bare object store is administered by the maintainer. Ignore ambient Git
    # overrides as well, and never let candidate ref updates invoke hooks or network helpers.
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_NO_LAZY_FETCH="1", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null")
    result = subprocess.run(
        ["git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null",
         "-c", "protocol.allow=never", "-C", str(repo), *args],
        input=input_text, capture_output=True, text=True, encoding="utf-8",
        env=env, timeout=20, check=False,
    )
    if result.returncode != 0:
        raise InvalidIntake("candidate object-store check or ref transaction failed")
    return result.stdout.strip()


def current_target(request, iid, base, head, version_id):
    endpoint = f"projects/{PROJECT}/merge_requests/{iid}"
    mr = request(endpoint)
    versions = request(f"{endpoint}/versions?per_page=1")
    branch = request(f"projects/{PROJECT}/repository/branches/main")
    # Only a fast-forward candidate preserves the contributor's exact head and the exact
    # reviewed range. A moved target requires the contributor to rebase and fresh review.
    if (
        mr["state"] != "opened" or mr["sha"] != head
        or mr["diff_refs"]["start_sha"] != base
        or len(versions) != 1 or versions[0]["id"] != version_id
        or versions[0]["start_commit_sha"] != base
        or branch["name"] != "main" or branch["protected"] is not True
        or branch["commit"]["id"] != base
    ):
        raise InvalidIntake("reviewed diff is not based on the current protected main")


def stage_candidate(repo, iid, base, head, approver, note_id, request=api):
    """Keep a reviewed exact head under a local non-branch ref; never approve or merge it."""
    if candidate_git(repo, "rev-parse", "--is-bare-repository") != "true":
        raise InvalidIntake("candidate staging requires a dedicated bare Git object store")
    approval = verify(repo, iid, base, head, approver, note_id, request)
    source, version, _ = approval
    current_target(request, iid, base, head, version)
    ref = f"refs/adea-intake/{iid}/{head}"
    candidate_git(
        repo, "update-ref", "--no-deref", "--stdin",
        input_text=f"start\nverify refs/heads/main {base}\ncreate {ref} {head}\nprepare\ncommit\n",
    )
    try:
        # Catch ref or approval changes during staging. A reference is never a durable
        # authorization: a future runner must revalidate independently before admission.
        if snapshot(request, iid, base, head, approver, note_id) != approval:
            raise InvalidIntake("reviewed approval changed while staging candidate")
        current_target(request, iid, base, head, version)
        candidate_git(
            repo, "update-ref", "--no-deref", "--stdin",
            input_text=f"start\nverify refs/heads/main {base}\nverify {ref} {head}\nprepare\ncommit\n",
        )
    except Exception:
        candidate_git(repo, "update-ref", "--no-deref", "-d", ref, head)
        raise
    return {
        "schema": "adea-dco-candidate/v1",
        "project_id": PROJECT, "source_project_id": source, "merge_request_iid": iid,
        "diff_version_id": version, "base_sha": base, "head_sha": head,
        "approver_id": approver, "approval_note_id": note_id, "local_candidate_ref": ref,
        "validation_performed": False, "merge_authorized": False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path, help="trusted bare Git object store")
    parser.add_argument("iid", type=int, help="original Adea fork MR")
    parser.add_argument("base", help="exact reviewed diff base")
    parser.add_argument("head", help="exact reviewed source commit")
    parser.add_argument("approver", type=int, help="independently chosen maintainer user ID")
    parser.add_argument("note_id", type=int, help="GitLab ID of the explicit approval note")
    parser.add_argument(
        "--stage-candidate", action="store_true",
        help="retain the verified head under a local intake ref, never a branch or merge approval",
    )
    args = parser.parse_args()
    try:
        if args.stage_candidate:
            print(json.dumps(stage_candidate(
                args.repo, args.iid, args.base, args.head, args.approver, args.note_id
            ), sort_keys=True))
            return 0
        verify(args.repo, args.iid, args.base, args.head, args.approver, args.note_id)
    except InvalidIntake as error:
        print(f"Adea intake not verified: {error}", file=sys.stderr)
        return 1
    except (KeyError, TypeError, ValueError, OSError, subprocess.TimeoutExpired, dco.VerificationError):
        print("Adea intake not verified: incomplete or invalid authenticated evidence", file=sys.stderr)
        return 1
    print(f"Adea intake metadata and DCO verified for !{args.iid} at {args.head}; not a merge authorization")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
