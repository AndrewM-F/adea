import '@adea-ai/app-ui/workspace-nav.css'

import { useOptionalTheme } from '@adea-ai/ui/components/theme/lazy'
import { workspaceAccentRoles } from '@adea-ai/app-ui/components/workspace-accent'
import { paintAccentRoles } from '@adea-ai/ui/lib/accent-roles'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@adea-ai/ui/components/ui/tooltip'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { ChevronDown, FolderPlus, ListFilter, type LucideIcon } from '@lucide/solid'
import {
  For,
  Show,
  createEffect,
  createMemo,
  children as resolveChildren,
  createSignal,
  createUniqueId,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { createViewAdapter, type NavMenuItemId, type ViewAdapter } from './adapters'
import {
  activeWorkspace,
  emptyWorkspaceHint,
  navGroupModes,
  type NavGroupMode,
  type NavLeaf,
  type NavProject,
  type NavTree,
} from './model'
import { NavLeafTree } from './nav-leaf-tree'
import type { RowActions } from './row-actions'

export { describeWorkspaceCreationContext } from './workspace-creation-context'
export type { WorkspaceCreationContext } from './workspace-creation-context'

export type WorkspaceNavProps = {
  tree: NavTree
  adapter?: ViewAdapter
  /** Show "Switch branch…" on checkout menus when the default adapter is used. */
  branchSwitching?: boolean
  groupBy: NavGroupMode
  onGroupByChange: (mode: NavGroupMode) => void
  selectedLeafId?: string | null
  onSelectLeaf: (leaf: NavLeaf, project: NavProject) => void
  /** Adds a project to the selected workspace; the heading's button hides without it. */
  onCreateProject?: () => void
  /**
   * The create affordance stays mounted while its action is unavailable (a
   * runtime scope still resolving, a workspace still preparing) — a disabled
   * control reads as "not yet", an absent one as "never".
   */
  createDisabled?: boolean
  /** Why adding is unavailable; shown in the tooltip and read by assistive tech while disabled. */
  createDisabledReason?: string
  /** An item of a project row's ⋯ menu (`adapter.projectRowMenu`); also its right-click menu. */
  onProjectMenuAction?: (id: NavMenuItemId, project: NavProject, choice?: string) => void
  onCreateLeaf?: (project: NavProject) => void
  /** `choice` is the value of the submenu entry picked, for an item with choices. */
  onLeafMenuAction?: (
    id: NavMenuItemId,
    leaf: NavLeaf,
    project: NavProject,
    choice?: string
  ) => void
  /** Hover or focus on a leaf, for prefetching what selecting it shows. */
  onLeafIntent?: (leaf: NavLeaf) => void
  /** Controlled collapsed projects of the selected workspace. */
  collapsedProjectIds?: ReadonlySet<string>
  onProjectExpandedChange?: (projectId: string, expanded: boolean) => void
  /** Host status and errors above the projects. */
  quickActions?: JSX.Element
  /** The host's footer (archive shelf). */
  footer?: JSX.Element
  portalMount?: HTMLElement
  /**
   * False inside a modal sheet: a focus tooltip there registers a top-most
   * dismissable layer that swallows the Escape meant to close the sheet.
   * Accessible names still carry every action.
   */
  tooltips?: boolean
  /** The navigation landmark's name. */
  label?: string
  /**
   * Host content at the top of the Projects section, under its heading and above the projects
   * (Dev: the "New worktree" row).
   */
  projectsLeading?: JSX.Element
  /** `projectsLeading` draws every project there is, so none in the tree is no empty workspace. */
  projectsElsewhere?: boolean
  /**
   * Replaces a leaf row's leading icon (status, or the checkout's house) when it returns an
   * element; undefined keeps the default.
   */
  leafLeading?: (leaf: NavLeaf, project: NavProject) => JSX.Element | undefined
  /**
   * A mark before a leaf row's name, after its leading icon, when it returns an element (Dev: the
   * session's execution mode, as its horizontal tab leads with it); undefined draws the name alone.
   */
  leafMark?: (leaf: NavLeaf, project: NavProject) => JSX.Element | undefined
  /**
   * Replaces a project row's leading icon when it returns an element (Dev: the Files tree's folder,
   * open while the project is expanded); undefined keeps the project glyph.
   */
  projectLeading?: (project: NavProject, expanded: boolean) => JSX.Element | undefined
  /**
   * Rows drawn like the Files tree's, with regular-weight names in the interface font, at the
   * Agent view sidebar's 36px row height so both sidebars list their rows at one size.
   */
  fileRows?: boolean
  /**
   * Extra host actions on each project row (not machines), shown before the create button. They
   * get the row's deferred actions: render a `RowActionPlaceholder` (or a `NavRowMenu` with
   * `rowActions`) until `actions.mounted()`, so the row builds no control nobody has used.
   */
  projectActions?: (project: NavProject, actions: RowActions) => JSX.Element
  /**
   * A menu beside the create button, after it, making New session a split button (Dev: the
   * execution modes, adea#325). Built only once the row's actions are mounted.
   */
  projectCreateMenu?: (project: NavProject) => JSX.Element
  /**
   * The icon of a project row's create button, when it is not the + (Dev: the worktree icon
   * where the project's new sessions start in a worktree). The button still starts a session.
   */
  projectCreateIcon?: (project: NavProject) => LucideIcon | undefined
  /**
   * Projects only (Dev's horizontal layout, where a project's sessions are tabs): the rows list
   * no leaves and select a project; grouping is by project, so its menu is hidden.
   */
  projectsOnly?: boolean
  selectedProjectId?: string | null
  onSelectProject?: (project: NavProject) => void
  /**
   * A project row was clicked (or activated from the keyboard), whatever it then does: expand,
   * collapse or select. Dev points its Files section at the project's folder.
   */
  onProjectActivate?: (project: NavProject) => void
}

/**
 * WorkspaceNav.
 *
 * The shared contextual sidebar: everything in it belongs to the selected
 * workspace. The workspace itself is chosen from the top bar's switcher, so the
 * sidebar lists no other workspaces, no cross-workspace counts and no "needs
 * you" strip. From the top it holds the host's quick actions, the Projects
 * section (each project an independent accordion group of sessions, in the
 * chosen grouping) and the host's footer. Conversations live in Agent view.
 * Presentational only: every datum and action arrives through props.
 */
export function WorkspaceNav(props: WorkspaceNavProps) {
  const adapter = createMemo(
    () => props.adapter ?? createViewAdapter({ branchSwitching: props.branchSwitching })
  )
  const workspace = createMemo(() => activeWorkspace(props.tree))
  const projects = () => workspace()?.projects ?? []
  const groupLabel = () =>
    navGroupModes.find((entry) => entry.mode === props.groupBy)?.label ?? 'Project'
  const headingId = `workspace-nav-heading-${createUniqueId()}`
  // Each slot is the host's JSX, built on every read: resolved once, the `when`
  // that decides whether to draw it and the draw itself share one copy.
  const quickActions = resolveChildren(() => props.quickActions)
  const projectsLeading = resolveChildren(() => props.projectsLeading)
  const footer = resolveChildren(() => props.footer)

  // The selected workspace themes its own subtree: project rows, selection and
  // focus rings follow its accent; a null accent inherits the app's.
  const theme = useOptionalTheme()
  const [host, setHost] = createSignal<HTMLElement>()
  createEffect(
    () => ({ element: host(), roles: workspaceAccentRoles(workspace()?.accent ?? null, theme) }),
    ({ element, roles }) => {
      if (element) paintAccentRoles(element, roles)
    }
  )

  return (
    <nav
      ref={setHost}
      aria-label={props.label ?? 'Workspace'}
      data-slot="workspace-nav"
      data-workspace-id={workspace()?.id}
      class="flex min-w-0 flex-col gap-3"
    >
      <Show when={quickActions()}>
        <div class="flex flex-col gap-0.5">{quickActions()}</div>
      </Show>
      <section
        aria-labelledby={headingId}
        data-slot="workspace-nav-projects"
        class="flex min-w-0 flex-col gap-0.5"
      >
        {/* The heading's actions stay visible: grouping and adding a project
            are primary affordances, not hover extras. */}
        <div class="flex min-w-0 items-center gap-1 py-1 ps-2 pe-1.5">
          {/* The heading keeps its width; a narrow sidebar clips the grouping's label instead. */}
          <Text as="h2" variant="overline" id={headingId} class="shrink-0">
            Projects
          </Text>
          <span
            class="flex min-w-0 flex-1 items-center justify-end gap-0.5"
            data-slot="workspace-nav-actions"
          >
            <Show when={!props.projectsOnly}>
              <DropdownMenu placement="bottom-end" gutter={4}>
                {/* The current grouping is visible text, not only a tooltip. */}
                <DropdownMenuTrigger
                  as={Button}
                  variant="ghost"
                  size="xs"
                  aria-label={`Group by, currently ${groupLabel()}`}
                  data-slot="workspace-nav-group-by"
                  class="min-w-0 shrink"
                >
                  <ListFilter aria-hidden="true" />
                  <span class="truncate">{groupLabel()}</span>
                  <ChevronDown aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent hideArrow portalMount={props.portalMount}>
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Group by</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={props.groupBy}
                      onChange={(value) => props.onGroupByChange(value as NavGroupMode)}
                    >
                      <For each={navGroupModes}>
                        {(entry) => (
                          <Tooltip>
                            <TooltipTrigger
                              as={DropdownMenuRadioItem}
                              value={entry.mode}
                              closeOnSelect
                            >
                              {entry.label}
                            </TooltipTrigger>
                            <TooltipContent>{entry.description}</TooltipContent>
                          </Tooltip>
                        )}
                      </For>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </Show>
            <Show when={props.onCreateProject}>
              <ActionButton
                variant="ghost"
                size="icon-xs"
                disabled={props.createDisabled}
                tooltip={
                  props.tooltips === false
                    ? undefined
                    : props.createDisabled && props.createDisabledReason
                      ? props.createDisabledReason
                      : adapter().createProjectLabel
                }
                aria-label={adapter().createProjectLabel}
                aria-description={props.createDisabled ? props.createDisabledReason : undefined}
                data-slot="workspace-nav-add-project"
                onClick={() => props.onCreateProject?.()}
              >
                <FolderPlus aria-hidden="true" />
              </ActionButton>
            </Show>
          </span>
        </div>
        <Show when={projectsLeading()}>
          <div class="flex min-w-0 flex-col" data-slot="workspace-nav-projects-leading">
            {projectsLeading()}
          </div>
        </Show>
        <Show
          when={projects().length > 0}
          fallback={
            <Show when={!props.projectsElsewhere}>
              <p class="px-2 py-1" data-slot="workspace-nav-empty">
                <Text variant="caption" tone="muted">
                  {emptyWorkspaceHint(
                    adapter().nouns.project,
                    Boolean(props.onCreateProject) && props.createDisabled !== true
                  )}
                </Text>
              </p>
            </Show>
          }
        >
          <NavLeafTree
            label={`${workspace()?.name ?? 'Workspace'} ${adapter().nouns.project.toLowerCase()}s`}
            projects={projects()}
            adapter={adapter()}
            groupBy={props.projectsOnly ? 'project' : props.groupBy}
            selectedLeafId={props.selectedLeafId}
            projectsOnly={props.projectsOnly}
            selectedProjectId={props.selectedProjectId}
            onSelectProject={props.onSelectProject}
            onProjectActivate={props.onProjectActivate}
            onSelectLeaf={props.onSelectLeaf}
            onCreateLeaf={props.onCreateLeaf}
            onProjectMenuAction={props.onProjectMenuAction}
            onLeafMenuAction={props.onLeafMenuAction}
            onLeafIntent={props.onLeafIntent}
            collapsedProjectIds={props.collapsedProjectIds}
            onProjectExpandedChange={props.onProjectExpandedChange}
            portalMount={props.portalMount}
            tooltips={props.tooltips}
            leafLeading={props.leafLeading}
            leafMark={props.leafMark}
            projectLeading={props.projectLeading}
            fileRows={props.fileRows}
            projectActions={props.projectActions}
            projectCreateMenu={props.projectCreateMenu}
            projectCreateIcon={props.projectCreateIcon}
          />
        </Show>
      </section>
      <Show when={footer()}>{footer()}</Show>
    </nav>
  )
}
