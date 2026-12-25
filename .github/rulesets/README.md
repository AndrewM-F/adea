# Branch ruleset

`code-foundry-main.json` is the definition of the `code-foundry-main` ruleset for
the GitHub repository `adea-ai/adea`. It does not gate merges: every merge request
is reviewed and merged on GitLab, and the GitHub mirror takes no pull requests. The
GitHub workflows that reported its required checks are retired, so these checks
never report there. `scripts/fixtures/retired-github-workflows/` keeps some of those
workflows as test fixtures.

## Policy

- Targets `refs/heads/main`; enforcement `active`; **no bypass actors**
  (owners and codeowners included).
- `pull_request`: squash and rebase merges; stale reviews dismissed on push;
  review threads must resolve. The review _count_ stays `0`.
- No deletion, no non-fast-forward pushes.
- `required_status_checks` (all GitHub Actions, `integration_id` 15368):
  `Validation / Gate`, `Review Policy / Gate`, `Visual gate` and `Host gate`.

## Apply

Updating the live ruleset needs repository admin:

```bash
gh api -X PUT repos/adea-ai/adea/rulesets/22403584 \
  --input .github/rulesets/code-foundry-main.json
```

Verify with:

```bash
gh api repos/adea-ai/adea/rulesets/22403584 \
  --jq '.rules[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context'
```
