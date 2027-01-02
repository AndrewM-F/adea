# Retired GitHub Actions fixtures

These snapshots are test fixtures that `scripts/checks/test-suite-boundary.test.ts` and
`scripts/orchestration/orch-graph.ts` name. They are not GitHub Actions workflows: GitLab runs
validation, database migrations and web deployment. Do not move or re-enable them under
`.github/workflows/`. The desktop release workflow there is maintained separately and never runs
on a push or a pull request.
