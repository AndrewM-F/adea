# Agent instructions

## Shared instructions

Before contributing, read the [Adea contribution guide](https://adea.dev/docs/handbook/contributing/).

Adea is a local-first agentic development environment: a Solid web app (TanStack Start and Vite)
and an Electrobun desktop shell, with Octy as the lead agent. Bun workspaces, `bun.lock`. GitLab
([gitlab.com/adea-ai/ade/adea](https://gitlab.com/adea-ai/ade/adea)) is the forge; GitHub is a
read-only code mirror. Contributors may report issues on Adea's personal GitHub mirror, but pull
requests are disabled. Open every merge request on GitLab. Nested `AGENTS.md` files and module
specs take precedence for their directory.

## Safety

- Never touch production (Cloudflare, Railway, the production database) without the maintainer's
  explicit go-ahead.
- Never commit secrets, provider keys, `.env` files, or personal paths. Provider keys are never
  stored server-side. GitLab secret push protection blocks fake token fixtures, so build them by
  concatenation; never bypass it.
- Never discard or rewrite someone else's changes, and never bypass hooks, tests, or required
  checks. A skipped check is not a passing check; say why it could not run.

<!-- adea-agent-config:docs:start -->

## Documentation

All Adea documentation lives in `adea-ai/misc/docs` and is published at <https://adea.dev/docs/>.
This repository keeps none of it.

- Do not add a documentation page, ADR, plan or runbook here. Write it in the docs repository, in
  its own merge request, and link it from here.
- The README is for someone deciding whether to download: an overview, the core features with
  screenshots, install steps, then short build and contributing notes that link out. Do not
  commit new images for it: hotlink the site's renders or reuse captures already in the repository.
- A code comment explains why a line is the way it is when the code cannot say it. Anything longer
  is a docs page.
- `docs/` may hold machine-read inputs, dated audit records and internal runbooks only. Its
  `README.md` says which they are and points at <https://adea.dev/docs/>. Do not add a page there.
- If a fact is not read by a machine and is not an audit record, do not write it down. Prefer
  deleting stale documentation to updating it.

<!-- adea-agent-config:docs:end -->

## Adea repository map

Adea's web app uses Solid, TanStack Start and Vite. Start with the existing
module-spec router and shared UI guidance below when changing those subsystems.

| Area                            | Entry points                                                                                          |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Web routes and request handling | `apps/web/src/start/routes`, `apps/web/src/server`                                                    |
| Sessions and authorization      | `packages/auth`, `apps/web/src/server/workspace-authorization.ts`                                     |
| Durable data and migrations     | `packages/db/src/schema/index.ts`, `packages/db/drizzle`, `packages/db/drizzle.config.ts`             |
| Shared UI and app composition   | `packages/ui`, [shared UI design reference](https://adea.dev/docs/reference/adea/)                    |
| Desktop shell                   | `apps/desktop`, [desktop README](apps/desktop/README.md)                                              |
| CI and validation               | `.gitlab-ci.yml` (merge request gates and the desktop release and qualification jobs)                 |
| Production web and database     | [Cloudflare deploy guide](apps/web/CLOUDFLARE.md), [database operations](docs/database-operations.md) |

## Adea commands

Run from the repository root unless a package directory is specified.
`package.json` pins Bun 1.5.0; `bun.lock` owns dependency resolution.

| Task                                 | Command                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| Install                              | `bun install --frozen-lockfile`                                                |
| Web development                      | `bun run dev`                                                                  |
| Format check / write                 | `bun run format:check` / `bun run format:write`                                |
| Lint / types / build                 | `bun run lint` / `bun run typecheck` / `bun run build`                         |
| Unit tests and coverage              | `bun run test:unit`                                                            |
| Integration tests                    | `bun run test:integration`                                                     |
| Browser tests                        | `bun run test:e2e`                                                             |
| Desktop packaged tests               | `bun run test:packaged`                                                        |
| Documentation links and spec routing | `bun test scripts/checks/docs-boundary.test.ts`                                |
| Generate / check DB migrations       | `bun run --cwd packages/db db:generate` / `bun run --cwd packages/db db:check` |
| Apply and verify DB migrations       | `bun run --cwd packages/db db:migrate`                                         |

### Practical development notes

- In constrained runners that cannot initialize Vite+'s filesystem-tracking
  supervisor, `ADEA_TASK_CACHE=off` selects Vite+'s supported uncached mode.
  All task commands, dependencies, validation and commit hooks still run;
  nothing is skipped and no sandbox permissions are changed. Leave it unset
  (or `default`) for normal caching. Cache-qualification tests still require
  an environment that supports the real cache and cannot be waived by this option.

- `test:unit` includes the Vite+ (`vp run`) package tests and the explicit coverage lane;
  running one `bun test` path gives focused evidence for that path.
- The DB schema, SQL, snapshots and journal live together in `packages/db`.
  `db:migrate` and `db:verify` both execute `src/verify-migrations.ts`, use
  `DATABASE_MIGRATION_URL`, apply migrations twice and compare history. Neither
  command is a read-only schema check; `db:check` invokes Drizzle's check command.
- `scripts/ci/test-integration.ts` owns integration setup.
- `test:e2e` runs against the app's Vite dev server by default. CI sets `E2E_SERVER=build`: the
  `e2e-build` job builds the app once (`bun run --cwd apps/web build:e2e`) and every shard serves
  that build in workerd, so no shard boots or warms a dev server. The build is local-only (its
  own output folder and Worker name, no route) and never deployed. To reproduce CI, build it, then
  run with `E2E_SERVER=build`; specs that import modules from the dev server
  (`scripts/e2e/e2e-dev-server-specs.ts`) still run against one, started only when needed.
- Web type checking runs Cloudflare type generation before TypeScript. The web
  build also synchronizes assets and checks UI sources; a plain TypeScript
  invocation does not exercise those build steps.
- Workspace authorization entry points are in the web server and
  `packages/auth`; durable records and grant readers are in `packages/db`.
  Follow those existing implementations and the relevant specs for route work.
- The private app UI package is `@adea-ai/app-ui`; published shared primitives
  come from `@adea-ai/ui`. Existing UI sections below describe their styling
  conventions. The app is Solid, so use its existing component patterns.
- The installed Adea (Dev) app runs `bun run desktop:main` from its own
  base clone at `origin/main` (`Adea (Dev)` beside the checkout, marked
  `adea.devbase`). Work in your own clone. The base clone refuses commits
  and pushes, saves stray edits in the local app data directory and in its
  own Git stash, leaves checked-out branches where they were, and retains
  otherwise-unreferenced commits under `refs/adea-dev/backup/` before advancing.
  An old linked worktree must be clean before conversion.
  `bun run desktop:live` still previews the GitButler workspace.
- Desktop builds on a shared Mac: `bun run desktop:live` in the main checkout
  builds and opens the one Adea (Dev) app
  (`apps/desktop/shell/build.noindex/dev-macos-arm64/Adea (Dev).app`; the
  `Adea (Dev)-dev.app` beside it is a symlink Electrobun launches through).
  Reuse it when you can. If the work needs its own build (another
  checkout, a branch, a scratch copy), give it its own identifier and data
  folder so it never shares the installed Adea's `dev.adea.desktop` data, and
  when the work is done quit it and delete the copy, its `build*/` bundle and
  its data folder. A plain `electrobun dev` build (`Adea-dev.app`) uses the
  installed app's identifier, so do not leave one running or lying around.
- CI runs on the self-hosted GitLab runners, in `.gitlab-ci.yml`. Merge request
  pipelines run static checks, builds and security scans; full suites run in
  nightly qualification. The release and publish jobs run from `main`, and the
  release tag runs the desktop lane.

## Module specs: read the spec before touching the subsystem

The hairiest subsystems have a spec page under `docs/specs/`. If you touch the
code in the left column, read spec Y first. Most questions that come up while
editing are already answered there.

| If you touch                                                                                                                                                                            | Read spec first                                                  | It covers                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/desktop/shell/src/**`, `apps/web/src/lib/desktop-bridge.ts`, `packages/auth/src/desktop.ts`                                                                                       | [docs/specs/desktop-auth.md](docs/specs/desktop-auth.md)         | One cloud origin, the PKCE handoff, the `adea://` callback, credential vaults, session lifecycles                                              |
| `apps/desktop/shell/src/**`, `apps/web/src/lib/desktop-bridge.ts`                                                                                                                       | [docs/specs/local-content.md](docs/specs/local-content.md)       | Encryption and AAD, keyring keys, rotation, trusted-window and workspace authority, threat model                                               |
| `apps/desktop/shell/src/**`, the desktop release lane                                                                                                                                   | [docs/specs/updater.md](docs/specs/updater.md)                   | Release channel, signing keys, approval and version guards, update state machine                                                               |
| `apps/desktop/shell/src/cli/**`, `apps/web/src/components/desktop-auth-complete.tsx`                                                                                                    | [docs/specs/adea-cli.md](docs/specs/adea-cli.md)                 | The headless `adea` CLI: pasted-link sign-in, secret stores, bind policy, relay session approval, serve lifecycle                              |
| `packages/db/src/{event-contract,event-log,transactions}.ts`, `apps/web/src/server/{event-cursor,workspace-event-stream}.ts`, `packages/data/src/events.ts`                             | [docs/specs/workspace-events.md](docs/specs/workspace-events.md) | Durable event log and per-workspace sequences, payload redaction, the authenticated SSE stream (cursor, replay, resync), the realtime client   |
| `packages/db/src/runtime-nodes.ts`, `apps/web/src/server/runtime-node-{proof,request}.ts`, the runtime node routes                                                                      | [docs/specs/runtime-nodes.md](docs/specs/runtime-nodes.md)       | Node identity and pairing, signing vs command-encryption keys, one-time challenges and exchange credentials, rotation, revocation, eligibility |
| `packages/dev-view/src/**`, `packages/types/src/dev-runtime.ts`, `packages/data/src/dev-runtime.ts`, `apps/web/src/lib/desktop-dev-runtime.ts`, `apps/desktop/shell/src/dev-runtime/**` | [docs/specs/dev-runtime.md](docs/specs/dev-runtime.md)           | Dev View projects, worktrees, terminals, files/git, harness sessions, browser/device lanes, resources, usage, archive, and cleanup             |
| `packages/spatial/src/sim-bridge/scene.ts`, `packages/workspace-ui/src/{hosted-agent-sim,hosted-agent-sim-controller,virtual-scene-wire}.ts*`                                           | [docs/specs/sim-bridge-scene.md](docs/specs/sim-bridge-scene.md) | The Agent Sim scene channel: wire entities, snapshot/diff revisions, ack/nack, flow control and recovery, engine measurements                  |
| `packages/db/src/guest-share*.ts`, `apps/web/src/server/**/guest-share*.ts`, `apps/web/src/start/routes/guest.tsx`                                                                      | [guest threat model](docs/specs/guest-access-threat-model.md)    | Guest links: trust boundaries, STRIDE threats, the code that stops each, open gaps                                                             |
| `packages/workspace-ui/src/task-*`, `packages/workspace-ui/src/agent-tasks*`, `apps/web/src/lib/remote-tasks.ts`                                                                        | [docs/specs/tasks.md](docs/specs/tasks.md)                       | What a Task is, the one projection every view reads, and the compatibility keys left from Thread with their sunset                             |
| `packages/types/src/sealed-text.ts`, `packages/db/src/sealed-text.ts`, `packages/api-client/src/client/sealed-names.ts`                                                                 | [docs/specs/sealed-names.md](docs/specs/sealed-names.md)         | Titles, task text and file names Adea stores but cannot read: the format, when a workspace starts, and what a device that cannot open one does |

For installed-app profile work, also read [the native isolation spec](docs/specs/installed-app-native-isolation.md), which defines the SDK evidence limits and native qualification gates.

The [legacy local Agent archive projection](docs/specs/roam-legacy-archive.md) records the read-only migration boundary.

For any Dev Runtime row, also read ADR 0009, the exact
`docs/specs/dev-runtime-operations.json`, the donor audit, the exact
`docs/research/dev-view-source-manifest.json`, the implementation guide, and the
M12 plan before editing; the manifest is the checkout/source/test handoff, not
optional background.

A change to the behaviour a spec describes lands **in the same commit** as the
update to that page. `scripts/checks/check-docs.ts` (run by
`scripts/checks/docs-boundary.test.ts`) fails the build when a spec is orphaned, a
routed spec is missing, or a relative link between docs stops resolving.

## Shared UI enforcement (mandatory)

Use the [shared UI design reference](https://adea.dev/docs/reference/adea/)
when checking visual continuity. It applies to every agent and documents how
the authenticated design artifact relates to the current published components
and product requirements. The artifact does not replace the rules below.

The root `bunfig.toml` `[lint]` table loads `@adea-ai/ui/lint`, the published design system's
plugin, and keeps these selected consumer rules enabled as errors:

- `adea/no-raw-interactive-elements`: `button`, `input`, `textarea`, `select`,
  `option` and `label` are composed from the shared primitives
  (`@adea-ai/ui/components/ui/*`), never written as raw markup. A raw element has
  no keyboard story, no focus behaviour and no token styling; the primitive
  already did that work. When the rule fires, the fix is to use the primitive it
  names, not to suppress the rule.
- `adea/no-primitive-library-imports`: Kobalte and the other primitive libraries
  are the design system's internal affair. Import the exported component.
- `adea/no-interactive-wrappers`: do not rebuild controls out of generic
  elements with click handlers or interactive roles; use the shared primitive.
- `adea/no-class-list`: Solid's `classList` prop hides conditional classes from
  static design-system checks. Use `cn('base', { 'hook--on': condition })` so
  class names stay visible to lint and styling tools. The rule implementation
  belongs to `@adea-ai/ui/lint`; do not duplicate it in app-specific checks.
- `adea/no-inline-styles`: consumer markup, literal spread props, and style
  elements must not bypass shared styling through inline CSS. Use shared
  variants or the documented layout hooks.
- `adea/require-action-button-tooltip`: icon-size actions use shared
  `ActionButton` with a nonblank explanatory tooltip and an accessible name.
  Labelled text buttons may use the shared `Button` directly.
  The published rule checks static tooltip omissions and blank literals;
  dynamic tooltip content and accessible names still require browser checks.
  A passing lint result does not waive either requirement.

The consumer rules apply to every source file; no path-based exceptions remain
in `bunfig.toml`. Do not add path overrides, inline suppressions, or broader
rule allow-lists to bypass shared UI composition. Fix the consumer with a
published primitive or improve the shared library when its contract is missing.
The configuration regression tests exercise the actual published plugin through
Oxlint and prevent these six rules from being disabled or exempted.

### Loading states (one rule app-wide)

- A whole view, page, settings page, dialog body or route that cannot draw
  anything meaningful yet shows `LoadingBar` (`@adea-ai/ui/components/ui/progress`)
  and nothing else: no centred spinner, no empty state, no placeholder copy.
- A region of a view that is already on screen, whose shape is known (a list,
  table, cards, tiles, a block of text), shows `LoadingSkeleton`
  (`@adea-ai/app-ui/components/loading-skeleton`) in that shape.
- The `Spinner` / `LoadingIndicator` is only for an action in flight (inside a
  button, a row's status, a status line) and for a small surface whose shape is
  unknown, such as a popover's answer.
- An empty state ("No X yet") shows only after the read has settled.
- Keep the loading element's accessible label; `LoadingSkeleton` and
  `LoadingIndicator` are `role="status"`, `LoadingBar` is `role="progressbar"`.

## Design-system styling (enforced by `@shadcn/lint`)

`@shadcn/lint` runs in `bun lint` as a plugin of the root `bunfig.toml` `[lint]` table;
`bun run lint` (per-package `bun lint` through `vp run`) enforces it. Fix every
shadcn finding the same way you fix a type error.

Consumer source must not suppress restyling, raw-color, arbitrary-value,
inline-style, or unknown-class rules. The shared lint regression scans actual
source comments so an inline disable cannot silently bypass these checks.

- Design-system components come from `@adea-ai/app-ui/components` for Adea's
  app-local adapters and `@adea-ai/ui/components` for the published shared
  package, alongside `@adea-ai/workspace-ui`. On those components, `class` may set layout only
  (margin, width, positioning). Appearance changes must come from the
  component's own variants or `size` props. Do not pass padding, color,
  typography, or shape classes.
- The project's named CSS hooks (`conventional-*`, `dev-*`, `global-*`,
  `plugin-*`, `plugins-*`, `virtual-*`, `workspace-*`, `visually-hidden`,
  defined in `packages/ui/src/styles/`) belong on plain host elements, not on
  design-system components: `shadcn/no-restyle` rejects them there. When a
  component needs a look it lacks, add the variant to `@adea-ai/ui`; when host
  layout needs to find it, give it a `data-*` hook and key the layout rule on
  that.
  Do not add frame-wide descendant resets for controls, focus rings, or SVG
  dimensions. Shared components own typography, colors, disabled states, focus,
  and icon sizing; a named host container is not permission to override them.
- Colors come from the published semantic tokens (`bg-primary`,
  `text-muted-foreground`, `bg-scrim/*`, …). Canonical palette roles and values
  belong in `@adea-ai/themes`; shared structural tokens and UI projections
  belong in `@adea-ai/ui`. Adea's private styles may define domain aliases
  that reference those tokens, but must not declare a competing palette or
  override published roles. Do not add a color literal to the private theme
  sheet or a new literal-bearing scanner exemption. Never use raw palette
  classes such as `bg-slate-950` or `text-emerald-700`. Even the
  linter-accepted `white`/`black` should go through the scrim tokens
  (`bg-scrim/*`, `text-scrim-foreground`, `border-scrim-edge/*`). They are
  theme-invariant on purpose, not free-form.
- Overlays stack on the named scale `--z-drawer`/`--z-dialog`/`--z-menu`/
  `--z-tooltip` (theme.css); use `z-(--z-*)`, never a one-off `z-[N]`.
- This is a Solid codebase: primitives come from `@adea-ai/ui`, which builds on `@ui-sdk/core`.
  `no-restricted-imports` blocks `react`, `@radix-ui/*`, Base UI, Ark, Zag,
  react-aria, and friends. They will not run here.
- No arbitrary values (`p-[13px]`), no inline `style` props or `<style>`
  elements, no `space-x-*`/`space-y-*` (use `flex` + `gap-*`), use `size-*`
  when width and height are equal.
- `require-static-classes` is an error: every class on a design-system
  component must be statically readable so the other rules can check it.
  To give a Kobalte trigger button styling use its polymorphic
  `as={Button}` + `variant`/`size` props rather than
  `cn(buttonVariants(...), ...)`. For conditional classes use `cn`'s
  object-key form (`cn('base', { 'hook--on': cond })`), never `classList`
  (invisible to the linter) or `` `base--${value}` `` templates. Genuine
  `props.class` forwarding (e.g. `ModalDialog`) gets a scoped
  `oxlint-disable-next-line` comment explaining why.
- `packages/ui/src/components/**` is private `@adea-ai/app-ui` host code, so it
  follows the same restyle, arbitrary-value, inline-style, and static-class
  rules as other consumers. Reusable components come from published
  `@adea-ai/ui`; do not exempt app adapters as design-system source.
- Lint is zero-warning: the `suspicious` category and every shadcn rule are
  errors. Newly injected `__DOUBLE_UNDERSCORE__` globals must be added to the
  `no-underscore-dangle` allow list in `bunfig.toml`. They are external
  contracts (vite defines, shell bridge), so name them deliberately.

## Design canvas sync

This repository's Claude design canvas is the Adea App canvas
(`https://claude.ai/artifact/3HDZ1rsehA5eVz7tSpVidP`). It must match what is on
`main`: any drift between the canvas and the shipped code is a design bug.

When an MR changes anything a user can see (screens, states, layout and copy),
fill in the **Design canvas** section of the MR template: list each changed view
with its verbatim copy and the source files. After the MR merges, the canvas is
republished from `main`. MRs with no user-visible change tick the "No
user-visible change" box instead.

## Tests

Adea's tests live in [adea-ai/misc/test-suite](https://gitlab.com/adea-ai/misc/test-suite), and this
repository's merge request pipelines run no test suites: the nightly test-suite run does.

- Before writing, moving or fixing a test, read test-suite's `AGENTS.md` and its `adea-testing`
  skill (`.agents/skills/adea-testing/SKILL.md`). It decides where a test goes and how to write it.
- End-to-end, integration, smoke, browser, packed, release and script tests go in test-suite under
  `projects/adea/`, at the path they would have here.
- Only a hermetic unit test of one module (no database, server, subprocess, temp tree, browser or
  other repository) may be added here, and only when it helps local development.
- Architecture boundary checks (`scripts/checks/*boundary*.test.ts`) stay here; they are lint, not
  behaviour tests.
- Run moved tests from test-suite with this checkout beside it: `bun run t adea <suite>`
  (`bun run t list` shows the suites).
- A change here that breaks a test in test-suite ships with a test-suite MR in the same push.
- Tests that have not moved yet stay here until their move merges. Change them in place, and never
  skip or delete one to get green.

## Merge requests

GitLab is the forge: issues, merge requests, CI and releases all live at
[gitlab.com/adea-ai/ade/adea](https://gitlab.com/adea-ai/ade/adea). GitHub is a read-only mirror.
Never push branches or open pull requests there.

- Check the open merge requests before you open one. Small fixes, docs and
  chores go as commits on the repo's `chore/batch` merge request.
- Open every merge request as a draft. Drafts get no CI, so push work in
  progress as often as you like.
- Use a Conventional Commits title. Merge requests are squashed, and
  release-please builds the changelog from the squash commit.
- Never mark ready, merge or bundle a `chore(main): release …` merge request. The test-suite
  release round merges it after every check passes. Merged by hand it leaves an unreleased version on
  `main`, and release-please then proposes the wrong next version.
- Before you mark it ready, make sure it has no conflicts with `main` and every
  review thread is resolved. CI should never run twice on the same change.
- After marking ready, run the merge request pipeline and merge when required checks pass.
- If a check fails, fix the cause before retrying.

### Review threads

- Reviewers (people, Codex, GitLab Duo) post each change request as its own
  resolvable thread: a diff-line comment, "Start thread", or a submitted review.
  With glab:
  `glab api --method POST projects/<id>/merge_requests/<iid>/discussions -f body=...`,
  adding `position[...]` from the merge request's `diff_refs` for a line comment.
  `glab mr note` posts a comment that can't be resolved, so don't use it.
- Read every note before you mark a merge request ready, after every push, and
  before you call it done:
  `glab api projects/<id>/merge_requests/<iid>/discussions`. `glab mr view`
  misses them. Codex posts from the maintainer's account, so a note that looks
  like yours may be a review.
- Fix P1, P2 and "blocker" findings. For each thread, fix it and reply with the
  commit, or reply with why not, then resolve it. Never resolve a thread without
  a reply.
- Reviewers sometimes post after the merge. Fix findings that still apply in a
  new merge request.

## Version control

- Use GitButler (`but`) for every version-control write: branching, committing,
  pushing, pulling and merge requests. Don't run `git checkout`, `git switch`,
  `git stash`, `git commit`, `git push`, `git pull` or `git rebase`.
- Work in the repository's main checkout. Run parallel work as separate
  GitButler branches and dependent work as stacked branches. Don't create git
  worktrees unless the maintainer asks for one.
- Before the first `but push` or `but pr new` on a branch, check its upstream
  with `git rev-parse --abbrev-ref <branch>@{upstream}`. If it names the default
  branch (for example `origin/main`), run `git branch --unset-upstream <branch>`
  first so the push creates `origin/<branch>`.
- Leave uncommitted changes you didn't make alone, and don't edit the same
  files until you know whose they are.

<!-- adea-agent-config:policy:start -->

## Policy

The Free plan has no server-side push rules or merge request title validation. CI enforces the same
rules, so a paid plan is not required:

- **Branch:** `type/short-description`, lowercase kebab-case, for example `feat/auth-sso` or
  `chore/batch`. `release-please--`, `renovate/` and `dependabot/` branches are allowed. `main`,
  uppercase, spaces and `..` are rejected by the `branch-name` job.
- **MR title:** `type(scope)!: summary`, for example `feat(auth): add SSO`. `Draft:`/`WIP:`
  prefixes are allowed; `release-please` and Renovate titles match. The `mr-title` job uses the
  same `ADEA_TITLE_REGEX` as the Premium title validation.
- **Commits:** Conventional Commits, for example `fix(voice): stop the timeout`. Merge commits and
  `Revert "..."` are allowed. The `commit-message` job checks every non-merge commit in the MR.
- **Repository shape:** `repo-shape` requires README, AGENTS, LICENSE, Renovate, mise, GitLab
  templates, the ci-templates include and `.gitignore`. A project that intentionally differs sets
  `ADEA_REPO_SHAPE_SKIP` (for example `mise files` on 3d/assets).
- **Files:** `file-policy` rejects tracked files over 5 MB and secret-looking names. Add `files` to
  `ADEA_REPO_SHAPE_SKIP` only for a repository whose large files are the product.

Run `scripts/preflight` before `but push` to catch these locally. `scripts/doctor` checks the
local Git, GitButler and glab setup; `scripts/sync-repos` pulls clean checkouts and repairs broken
GitButler workspaces without touching dirty or unpushed work. `scripts/install-hooks` installs the
same commit-msg and pre-push checks in the global hooks directory (it backs up existing hooks).
The template repository's new-project script creates a project from the template and prints its
settings-registry entry.

<!-- adea-agent-config:policy:end -->

<!-- adea-agent-config:shared:start -->

## Shared agent configuration

The `## Policy` section, this section, the scripts under `scripts/` (with their tests in
`scripts/tests/`) and the `[tasks.*]` entries in `.mise.toml` are managed by this template. Do not
hand-edit them in a project repository. Change them here and let the scheduled
`agent-config-sync` job open a draft `chore/batch` MR; the `agent-config-audit` job reports drift
daily. `mise run agent-config-check` runs the same check locally and needs a GitLab token with
`api` scope.

When you work in an adea-ai repository:

- Use the repository's GitLab pipelines and the shared GitLab templates as the source of truth
  for CI and release automation. Do not use old provider configs or docs from repository history.
- Use `but` for every version-control write. Never run `git commit`, `git push`, `git checkout`,
  `git stash` or `git rebase`, and never create a worktree without the maintainer's approval.
- Treat another agent's uncommitted files and applied branches as theirs. Do not stash, restore,
  unapply, reset or force-push them. If a commit is blocked by their conflict, stop and report the
  branch name and SHA instead of resolving it for them.
- Commit only the files you changed, by explicit file ID from `but diff`. Keep small chores on the
  draft `chore/batch` MR rather than opening one MR per fix.
- Run `mise run preflight` before pushing. A GitButler workspace commit is synthetic and is ignored
  by the identity check; pass `--head <branch>` when you need to check a specific stack.
- Never delete or rewrite documentation in a code repository while its destination in
  `adea-ai/misc/docs` is still an unmerged MR. Create the docs pages, pass `bun run lint` and
  `bun run build`, then open the source-repo cleanup separately.
- Backend code (Effect): before adding a contract, service or helper, search for the canonical one
  and reuse its owner module. Declare dependencies and expected failures, follow the lifecycle
  patterns in <https://adea.dev/docs/handbook/backend-checks/>, and run `mise run backend-check`
  while you edit backend code.
- An exception to a backend rule needs a bounded reason, a tracking issue and a test that covers the
  escape. Type checks do not prove semantic duplication or business correctness.
- UI, client, native host, published SDK and future Rust or GPUI code stay outside the blanket Effect
  rules. Do not add Effect or `@effect/*` to them; their own `.adea/backend-checks.json` says so.

<!-- adea-agent-config:shared:end -->
