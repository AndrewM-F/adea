# Application UI

This private package owns Adea's branding, persisted appearance adapter, and
host surface styles. Reusable controls come from the published
`@adea-ai/ui` package. Import its component subpaths directly; do not add another
local primitive or a forwarding barrel here. Scene branding and Three.js runtime
behavior stay in their owning packages. The Solid stack is recorded in
[decision 0007](https://adea.dev/docs/decisions/adea/adr-039-solid-tanstack-start/).

The root lint configuration (`[lint]` in `bunfig.toml`) also enforces the published consumer rules for
inline CSS and icon actions. Use shared `ActionButton` with a nonblank tooltip
and `aria-label` for icon-size actions; labelled text buttons may use `Button`.
Use component variants and documented layout hooks instead of inline style
props, literal style spreads, or style elements. The real Oxlint CLI regression
in `scripts/checks/shared-ui-lint-config.test.ts` checks that these rules remain active.
The tooltip rule cannot prove dynamic tooltip content or an accessible name;
verify both in browser coverage rather than treating lint as an exception.

The branded `WorkspaceLogo` accepts only its layout class, image/presentation
role, and decorative `aria-hidden` state. It does not forward activation
handlers, tab stops, or arbitrary SVG props. Compose a shared control around
the mark when an action needs branding.

The package holds only what the host adds: `ChoiceGroup`, `LoadingIndicator`,
`LoadingSkeleton`, `MessageScroller`, `WorkspaceIdentityMark`, `WorkspaceLogo`,
the workspace accent roles, and helpers for toasts (`lib/notify`), side sheets,
app icons and read-aloud. Everything else (menus, dialogs, tooltips, sheets,
forms, badges, empty states, skeletons) is imported from `@adea-ai/ui` at the
caller, which keeps its own domain validation, state and layout hooks.
`lib/utils` re-exports the shared class merger, so token-derived size overrides
follow the shared design-system contract.

`VersionDialog` lives in `apps/web`. It composes the framework's
`ApplicationUpdateSurface` (`@adea-ai/app-framework/update-surface`) and maps
native update snapshots without owning the generic renderer or release-note
formatter.

## Theming contract: the published palette is the color authority

Components and consumer styles use semantic color roles from the published
`@adea-ai/ui/theme.css` and the published catalogue sheet
`@adea-ai/ui/theme-variants.css`. Local shell and
status styles may alias those roles or derive translucent colors from them;
they do not declare color literals or override shared palette roles. The shell
stylesheet owns layout and host surface policy, while theme selection and every
light/dark palette come from the published `@adea-ai/themes` catalogue.

```css
/* Alias a shared semantic role when the consumer needs a local name. */
.notice {
  --notice-color: var(--info);
  color: var(--notice-color);
  border-color: color-mix(in srgb, var(--notice-color) 45%, transparent);
}
```

`scripts/checks/ui/check-theme-colors.ts` enforces the rule across `packages/ui`,
`packages/workspace-ui`, `packages/workspace-nav`, `packages/dev-view`, and `apps/web/src`;
`scripts/checks/theme-color-boundary.test.ts` also checks that every source stylesheet
under a `src` directory in `packages` or `apps` is covered by a configured scan root,
including nested hosts such as `apps/desktop/shell/src`,
and that each configured root still exists and contains eligible source. A new
CSS-bearing package therefore fails closed until its source root is reviewed.

The rule is a gate with a burn-down, not a rewrite:

- Files in `BASELINE` may carry an exact number of literals, each entry with a
  reason. Adding a literal fails the build, and so does removing one without
  updating the count, so the list only shrinks.
- `GENERATED_THEME_FILES` is empty: the generated catalogue projection ships in
  the published `@adea-ai/ui` package, so no file in this repository is exempt.
  App-authored sheets are scanned normally.
- CSS named colors are checked in color-bearing declaration values and custom
  properties. CSS-wide/semantic keywords, quoted strings, URLs, comments, and
  TS/TSX class-name strings are not treated as palette values.

Why it is worth a gate: with it, restyling is a token swap and dark mode is a
second set of declarations. Without it, every hardcoded value is a small rewrite
that nobody schedules.

The built-in palettes are the complete published `@adea-ai/themes` catalogue,
carried by the exact `@adea-ai/ui` version pinned in this package's manifest and
led by the `adea-light`/`adea-dark` pair. Every theme passes the host's 4.5:1
editor floor; no palette is waived. The stylesheet that paints each palette
before hydration is the published `@adea-ai/ui/theme-variants.css`. The
app-authored theme sheet contains host aliases, branding hooks, and surface
policy.
A scanner regression rejects palette literals in consumer properties and
direct overrides of shared color roles.

Adea runs the published ThemeProvider (ADR 0014) through the host seams that
`@adea-ai/app-framework` ships: `appearance-preferences` (the stored V2
document, its keys and legacy migration, and the boot script rendered from the
same schema), `custom-theme-library` (imported themes and their own recovery
key), `appearance-host` (the provider configuration plus the V2
`update`/`preview` seam the appearance editor writes through) and
`theme-registry`, which keeps the theme catalogue in the lazy editor chunk
rather than start-up. This package keeps no copies of them. Shell code
reads the shared context (`useOptionalTheme` from
`@adea-ai/ui/components/theme/lazy`), and a workspace accent is derived by its
`accentRolesFor`. The pre-paint script resolves the saved theme attribute
without embedding palette data. Native surface capability and reduced
transparency are provider options. Unknown or removed catalogue IDs resolve to
the default of the same appearance and the original stored record is preserved.

The account menu comes from the framework (`@adea-ai/app-framework/app-utilities`). Scene settings and movement controls belong to the Agent Sim engine, which depends on the published UI rather than this package. The app keeps only the `data-agent-hq-on-screen-controls` hook that positions those controls. Don't add an account drawer, scene settings or generic controls here.

The appearance adapter opts into published `@adea-ai/ui/fonts.css` so every offered non-System family has a self-hosted face. System remains the default for UI, content, and code; browser evidence must show it downloads no font assets and that selecting a bundled family loads that actual face. The host does not copy font files or declarations.

The application loads `@adea-ai/ui/appearance-font-settings.css` after shared
`theme.css` to project the UI, Content, and Code typography roles before first
paint. This opt-in role stylesheet is separate from optional `fonts.css` font
faces, so generic shared component consumers keep their existing CSS cost.
