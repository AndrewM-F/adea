# @adea-ai/workspace-nav

The shared Workspace › Project › Leaf sidebar of
[ADR 0011](https://adea.dev/docs/decisions/adea/adr-043-unified-workspace-projects/). Both
`@adea-ai/dev-view` and `@adea-ai/workspace-ui` consume it, so it depends only
on `@adea-ai/ui`, `@adea-ai/app-ui`, `@adea-ai/types`, `solid-js`,
`@solidjs/web` and `@lucide/solid`.

The package has no root entry point; import from these subpaths:

- `./model` is pure data with no Solid: the `NavTree` types,
  `sortProjectLeaves` (checkout first, then most recent), `projectSummary`,
  `groupTree` for the Project, Status and Recent groupings, and
  `stabilizeNavTree`, which keeps unchanged projects and leaves identical
  across refreshes.
- `./adapters` holds `createViewAdapter(options)`, the Dev sidebar's nouns,
  labels, icons and row menus as data. The checkout menu never offers archive
  or delete; "Switch branch…" stays behind `branchSwitching`.
- `./breadcrumbs` holds `breadcrumbsFor(tree, selection, adapter)`: the top
  bar's Workspace › Project › Leaf path as data, with each earlier crumb's
  default-leaf target (absent when it would reopen what is shown).
  `@adea-ai/workspace-ui/workspace-breadcrumbs` renders it in the title slot.
- `./workspace-nav` holds `WorkspaceNav`, which is presentational: all data and callbacks arrive through
  props. It composes the published `Tree`, dropdown-menu, `ActionButton` and
  `Badge` primitives. Row hooks live in `@adea-ai/app-ui/workspace-nav.css`.
- `./workspace-sidebar` holds `WorkspaceSidebar`, the resizable contextual
  sidebar frame that Dev, Agent, Virtual and Source control use.
- `./sidebar-width`, `./project-icon`, `./project-identity-fields` (the project
  dialogs), `./nav-row-menu` (a row's options menu), `./nav-icons` and
  `./host-mark` (which machine a row is on) are the smaller pieces other
  surfaces reuse.
- `./row-actions` mounts a row's action buttons, tooltips and menus on first
  use. Until a mouse moves over the row or focus enters it, each action is a
  look-alike `Button` placeholder with the same name and popup state; pressing
  one mounts the real control and hands the press over (a menu opens). The
  project and leaf rows here and the Agent sidebar's conversation rows use it.
  `TreeRow` and `SidebarNavRow` read their slot props twice, so rows pass slot
  content as a value built once, never as inline JSX.

Only Dev view mounts `WorkspaceNav`, through `@adea-ai/dev-view`'s `DevWorkspaceSidebar`
(projection: `sidebar/dev-nav-model.ts`). Agent and Virtual view list
conversations with `@adea-ai/workspace-ui`'s `AgentSidebar` instead. The
Projects heading's group-by and add-project actions are always visible. The active workspace paints its
accent over its own subtree. Behaviour is covered by
`tests/unit` and `apps/web/e2e/workspace-nav.spec.ts`
(fixture harness).
