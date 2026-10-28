# Draft installer qualification

This workflow provides **non-promotable, untrusted diagnostic evidence**, not a
release qualification. A reviewed default-branch workflow accepts an open,
same-repository draft PR number and exact expected head SHA. Its planner validates
those inputs against GitHub; platform builds check out the SHA, not a moving
branch. A final metadata read fails if the draft has moved or closed.

Build and install run in separate disposable GitHub-hosted jobs. The verifier
comes from the workflow's main-branch revision and checks the candidate-built
installer and archive. No release-publish job, production secret, or signing
secret is available. GitHub checkout uses read-only permissions without
persisting credentials. Operator review of the exact candidate head is required
before dispatch; do not use this workflow for untrusted forks.

The candidate installer runs as the same operating-system user as the verifier.
It can interfere with files and observations on that runner, and GitHub's
short-lived runner or artifact-service credentials may exist. The separate job
and fixed-category log sanitizer reduce accidental contamination and disclosure;
they are not a security boundary against malicious candidate code. Never use
this report or its artifacts as release attestation. The existing production
qualification, publication gates, and signed artifact checks remain separate.

The workflow currently runs the standard installer smoke only. A draft-specific
rollback driver is not wired into the trusted verifier, and timing the separate
build jobs does not establish the critical path of a candidate's production
workflow. Those require separate reviewed qualification work.
