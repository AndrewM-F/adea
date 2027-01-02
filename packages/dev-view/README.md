# `@adea-ai/dev-view`

Shared SolidJS Dev View shell and platform-neutral layout/runtime seams.

The package owns only presentation, ephemeral selection, strict binary layout
operations, and versioned layout preferences. Privileged worktree, terminal,
file, Git, browser, device, agent, credential, and cleanup operations remain
behind the authenticated Dev Runtime contracts in `@adea-ai/types/dev-runtime`.
The default service is intentionally unavailable; it never fabricates runtime
data or treats the generic desktop invoke bridge as authorization.

The contextual sidebar is the shared `@adea-ai/workspace-nav` accordion
([ADR-043](https://adea.dev/docs/decisions/adea/adr-043-unified-workspace-projects/)), mounted by `sidebar/dev-workspace-sidebar.tsx`: the host's cloud
projects joined by id with the register's local bindings, each bound project
listing its checkout and worktrees (`dev.worktree.list`) with observed harness
status and batched diff counts. The pure projection is `sidebar/dev-nav-model.ts`;
runtime reads live in `sidebar/dev-nav-runtime.ts`, and mutations and dialogs
load on first use (`sidebar/dev-nav-actions.ts`, `sidebar/dev-nav-dialogs.tsx`).
"Add project" opens the add surface, which loads its form on first open; the
repository registry sits behind Project settings. Archived sessions are listed in
Settings › Archived sessions, which reads them through the `./archived-sessions`
entry; a missing archive timestamp reads "Archive time unavailable". A provider
without an authenticated runtime scope shows an unavailable or empty projection, never
invented projects or sessions.

Normative design and implementation constraints are in:

- [`../../docs/specs/dev-runtime.md`](../../docs/specs/dev-runtime.md)
- [`../../docs/specs/dev-runtime-operations.json`](../../docs/specs/dev-runtime-operations.json)
- [`../../AGENTS.md`](../../AGENTS.md)
- [`../../docs/research/dev-view-source-manifest.json`](../../docs/research/dev-view-source-manifest.json)
