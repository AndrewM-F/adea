# Adea repository docs

Adea's documentation lives at [adea.dev/docs](https://adea.dev/docs/), from
[adea-ai/misc/docs](https://gitlab.com/adea-ai/misc/docs). Guides, specs, decisions and the
product README live there. Write new ones there, in their own merge request.

This directory holds three kinds of file, and nothing else.

| Kind             | What it is                                                                                                        | Files                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine input    | A file a script, test or CI job reads. Change it only with the code that reads it                                 | `privacy.md` (parsed by `scripts/check-privacy.ts`), `specs/*.md` and `specs/dev-runtime-operations.json` (the module contracts `AGENTS.md` routes to), `guides/packaged-desktop-acceptance-runbook.md`, `plans/m18-evidence-manifest.json`, `plans/m18-readiness-*.json`, `research/dev-view-source-manifest.json`, `evidence/ai-elements-coverage.md`, `evidence/installed-desktop-ui-acceptance-2026-10-20/installed-app-acceptance.json` |
| Audit record     | Evidence bound to the head or date it records, kept for the open certification and release issues                 | `evidence/`, `plans/m18-*`, `research/dev-view-donor-audit.md`, `architecture/diagram-sources.md`, `guides/chat-certification-evidence-map.md`                                                                                                                                                                                                                                                                                               |
| Internal runbook | Operational detail that must not be published: production topology, credentials, threat models and recovery steps | `database-operations.md`, `control-plane-credentials.md`, `railway-*.md`, `guides/railway-*.md`, `guides/fresh-postgres-acceptance.md`, `guides/hosted-agent-sim.md`, `security/`                                                                                                                                                                                                                                                            |

`decisions/0008-build-bundler-vite-vs-bun.md` stays because `scripts/build-bundler-boundary.test.ts`
asserts against it and the README links to it. Its canonical copy is
[ADR-040](https://adea.dev/docs/decisions/adea/adr-040-build-and-bundler-ownership/); update both if
the decision changes.

Do not add a page here. If a fact is not read by a script and not part of an audit, it belongs in
the docs repository.
