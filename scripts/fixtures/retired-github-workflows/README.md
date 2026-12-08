# Retired GitHub Actions fixtures

These snapshots are test fixtures, not GitHub Actions workflows. GitLab and the existing
protected Local Release entry points own validation, database migrations and web deployment.
Do not move or re-enable these files under `.github/workflows/`. The desktop release workflow
is maintained separately; it is never an implicit push or pull request workflow.
