# Adea repository docs

Adea's documentation lives at [adea.dev/docs](https://adea.dev/docs/), from
[adea-ai/misc/docs](https://gitlab.com/adea-ai/misc/docs). Write guides, decisions and plans
there, in their own merge request.

This directory keeps only files that a script reads, records that an open audit needs, and runbooks
that are for maintainers only.

| Kind              | Files                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read by code      | `privacy.md` (`scripts/checks/check-privacy.ts`), `specs/` (routed from `AGENTS.md`), `guides/packaged-desktop-acceptance-runbook.md`, `plans/m18-*.json`, `research/dev-view-source-manifest.json`, `railway-production-source-contract.md` (its offline script), and `evidence/` files named by a test or by the `plans/m18-*.json` maps, such as `evidence/installed-desktop-ui-acceptance-2026-10-20*` |
| Licence ledger    | `research/dev-view-donor-audit.md`: where reused code came from, alongside `NOTICE`                                                                                                                                                                                                                                                                                                                        |
| Records           | `guides/chat-certification-evidence-map.md`, which other records link, and `railway-migration-acceptance-inventory.md`                                                                                                                                                                                                                                                                                     |
| Internal runbooks | `database-operations.md`, `control-plane-credentials.md`, `guides/railway-*.md`, `guides/fresh-postgres-acceptance.md`, `guides/hosted-agent-sim.md`, `security/`                                                                                                                                                                                                                                          |

Do not add a page here. If no script reads a fact and no audit needs it, it belongs in the docs
repository or nowhere.
