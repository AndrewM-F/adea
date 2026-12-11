#!/usr/bin/env python3
"""Verify DCO trailers in an exact, maintainer-selected external commit range."""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

COMMIT_LIMIT = 1000
OBJECT_ID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
IDENTITY = re.compile(r"[^<>\x00-\x1f\x7f]+ <[^\s<>@]+@[^\s<>@]+>\Z")


class VerificationError(Exception):
    """The external change cannot be verified."""


def verify(repo: Path, base: str, head: str) -> list[str]:
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_NO_LAZY_FETCH="1", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null")

    def git(*args: str, input_text: str | None = None) -> str:
        result = subprocess.run(
            ["git", "--no-replace-objects", "-c", "protocol.allow=never", "-C", str(repo), *args],
            input=input_text, capture_output=True, text=True, encoding="utf-8", errors="strict", env=env,
            timeout=15, check=False,
        )
        if result.returncode != 0:
            raise VerificationError(f"could not complete Git {args[0]} check")
        return result.stdout

    if not (OBJECT_ID.fullmatch(base) and OBJECT_ID.fullmatch(head)):
        raise VerificationError("supply the full immutable base and head commit IDs")
    if git("rev-parse", "--is-shallow-repository").strip() != "false":
        raise VerificationError("complete commit ancestry is required; use a non-shallow repository")
    for ref in (base, head):
        if git("cat-file", "-t", ref).strip() != "commit" or git("rev-parse", ref).strip() != ref:
            raise VerificationError("base and head must be exact commit objects")
    git("merge-base", "--is-ancestor", base, head)
    commits = git("rev-list", f"--max-count={COMMIT_LIMIT + 1}", f"{base}..{head}").splitlines()
    if not commits or len(commits) > COMMIT_LIMIT:
        raise VerificationError(f"expected 1–{COMMIT_LIMIT} contribution commits")

    failures = []
    for sha in commits:
        author, body = git(
            "show", "--no-show-signature", "--no-notes", "--no-ext-diff", "-s",
            "--format=%an <%ae>%x00%B", sha,
        ).split("\x00", 1)
        trailers = git("interpret-trailers", "--parse", "--no-divider", input_text=body)
        signoffs = []
        for trailer in trailers.splitlines():
            key, separator, value = trailer.partition(":")
            if separator and key.casefold() == "signed-off-by":
                signoffs.append(value.strip())
        if (
            not IDENTITY.fullmatch(author)
            or not all(IDENTITY.fullmatch(signoff) for signoff in signoffs)
            or author not in signoffs
        ):
            failures.append(sha)
    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path, help="trusted local Git object store, no checkout needed")
    parser.add_argument("base", help="exact GitLab merge request diff base commit")
    parser.add_argument("head", help="exact GitLab merge request head commit")
    args = parser.parse_args()
    try:
        errors = verify(args.repo, args.base, args.head)
    except (VerificationError, UnicodeError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        print(f"Could not verify DCO: {type(error).__name__}", file=sys.stderr)
        if isinstance(error, VerificationError):
            print(str(error), file=sys.stderr)
        return 1
    if errors:
        for sha in errors:
            print(f"{sha}: missing matching author DCO trailer or malformed sign-off", file=sys.stderr)
        return 1
    print(f"DCO trailers verified for {args.base}..{args.head}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
