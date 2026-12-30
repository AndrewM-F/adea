import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Tree, TreeRow, type TreeItemDescriptor } from '@adea-ai/ui/components/composites/tree'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@adea-ai/ui/components/ui/hover-card'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@adea-ai/ui/components/ui/context-menu'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Archive, House, Pin, Plus, type LucideIcon } from '@lucide/solid'
import {
  For,
  Show,
  createMemo,
  createProjection,
  createSignal,
  onSettled,
  type Accessor,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { NavMenuItem, NavMenuItemId, ViewAdapter } from './adapters'
import { FolderHostMark } from './host-mark'
import {
  groupTree,
  leafGroups,
  reuseGrouping,
  navTimeAgo,
  leafStatusLabel,
  leafNeedsYou,
  projectCollapsedSummary,
  sameProjectRow,
  type LeafStatus,
  type NavGroupMode,
  type NavGrouping,
  type NavHost,
  type NavLeaf,
  type NavProject,
} from './model'
import { LeafStatusIcon, ProjectGlyph } from './nav-icons'
import { NavMenuItems, NavRowMenu } from './nav-row-menu'
import { createRowActions, RowActionPlaceholder, type RowActions } from './row-actions'

export type NavLeafTreeProps = {
  /** The tree's accessible name, e.g. "Adea projects". */
  label: string
  projects: readonly NavProject[]
  adapter: ViewAdapter
  groupBy: NavGroupMode
  selectedLeafId?: string | null
  onSelectLeaf: (leaf: NavLeaf, project: NavProject) => void
  onCreateLeaf?: (project: NavProject) => void
  /** An item of the project row's ⋯ (and right-click) menu, from `adapter.projectRowMenu`. */
  /** `choice` is the submenu entry picked, for an item with choices ("New session in"). */
  onProjectMenuAction?: (id: NavMenuItemId, project: NavProject, choice?: string) => void
  /** `choice` is the value of the submenu entry picked, for an item with choices. */
  onLeafMenuAction?: (
    id: NavMenuItemId,
    leaf: NavLeaf,
    project: NavProject,
    choice?: string
  ) => void
  /** Hover or focus on a leaf: the host may prefetch what selecting it shows. */
  onLeafIntent?: (leaf: NavLeaf) => void
  /** Controlled collapsed projects; omit to let the tree keep its own. */
  collapsedProjectIds?: ReadonlySet<string>
  onProjectExpandedChange?: (projectId: string, expanded: boolean) => void
  portalMount?: HTMLElement
  /** False inside a modal sheet; see `WorkspaceNavProps.tooltips`. */
  tooltips?: boolean
  /** Replaces a leaf row's leading icon when it returns an element; see `WorkspaceNavProps`. */
  leafLeading?: (leaf: NavLeaf, project: NavProject) => JSX.Element | undefined
  /** A mark before a leaf row's name when it returns an element; see `WorkspaceNavProps`. */
  leafMark?: (leaf: NavLeaf, project: NavProject) => JSX.Element | undefined
  /** Replaces a project row's leading icon when it returns an element; see `WorkspaceNavProps`. */
  projectLeading?: (project: NavProject, expanded: boolean) => JSX.Element | undefined
  /** Rows drawn like the Files tree's; see `WorkspaceNavProps`. */
  fileRows?: boolean
  /** Extra host actions on a project row, before the create button; see `WorkspaceNavProps`. */
  projectActions?: (project: NavProject, actions: RowActions) => JSX.Element
  /** A menu after the create button; see `WorkspaceNavProps.projectCreateMenu`. */
  projectCreateMenu?: (project: NavProject) => JSX.Element
  /** The create button's icon on a project row; see `WorkspaceNavProps.projectCreateIcon`. */
  projectCreateIcon?: (project: NavProject) => LucideIcon | undefined
  /**
   * Projects only, with no leaves under them (Dev's horizontal layout, where sessions are tabs):
   * a project row selects instead of expanding, and the selected one is marked.
   */
  projectsOnly?: boolean
  selectedProjectId?: string | null
  onSelectProject?: (project: NavProject) => void
  /** A project row was activated, before it expands, collapses or selects. */
  onProjectActivate?: (project: NavProject) => void
}

const projectKey = (id: string) => `project:${id}`

/**
 * A file-style row's height: 24px (`min-h-6`), matching the Files tree's `TreeRow` (`h-6 min-h-6`)
 * so the Projects and Files sections of the Dev sidebar share one row rhythm. A min height, so a
 * leaf with a second line still grows to fit it.
 */
const FILE_ROW_CLASS = 'min-h-6'

/** A row's name: a label, or in Files-tree rows the plain truncated name a file row shows. */
function RowName(props: { text: string; mono?: boolean; fileRows?: boolean }) {
  return (
    <Show
      when={props.fileRows}
      fallback={
        <Text variant={props.mono ? 'code' : 'label'} data-slot="workspace-nav-name">
          {props.text}
        </Text>
      }
    >
      <span class="min-w-0 truncate" data-slot="workspace-nav-name">
        {props.text}
      </span>
    </Show>
  )
}
/** A leaf's host when it is another machine; this computer's rows carry no mark. */
const remoteHost = (host: NavHost | undefined) =>
  host && host.kind !== 'this-computer' ? host : undefined

const leafKey = (id: string) => `leaf:${id}`
const groupKey = (status: LeafStatus) => `group:${status}`

/** Where a leaf row sits: under its project, or in a flat Status or Recent list. */
type LeafPlacement = 'project' | 'status' | 'recent'

/** Relative times re-read the clock once a minute; "4m" never needs finer. */
const CLOCK_TICK_MS = 60_000

/**
 * The active workspace's projects and sessions as one keyboard tree. Grouping
 * by project keeps the hierarchy: each project is a top-level accordion group
 * whose open state is its own, so opening or selecting one never closes
 * another. Clicking the row toggles it; the row's buttons act on their own.
 * Status and recent groupings flatten the sessions and label each with its
 * project. All data and actions arrive through props.
 */
export function NavLeafTree(props: NavLeafTreeProps) {
  const [ownCollapsed, setOwnCollapsed] = createSignal<ReadonlySet<string>>(new Set())
  const [activeId, setActiveId] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now())
  onSettled(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  })

  /*
   * A right-click opens the row's menu at the pointer, as the Files tree does. The row names its
   * menu while the event bubbles; the tree's one context menu then opens with it. Inside a modal
   * sheet (`portalMount`) the row's own ⋯ menu opens instead, since the context menu portals to
   * the body, outside the sheet's focus trap.
   */
  type RowContextMenu = Readonly<{
    items: readonly NavMenuItem[]
    select: (id: NavMenuItemId, choice?: string) => void
  }>
  let pendingContextMenu: RowContextMenu | undefined
  const [contextMenu, setContextMenu] = createSignal<RowContextMenu>()
  const rowContextMenu = (
    event: MouseEvent,
    items: readonly NavMenuItem[],
    select: (id: NavMenuItemId, choice?: string) => void,
    openRowMenu: () => void
  ) => {
    if (items.length === 0) return
    if (props.portalMount) {
      event.preventDefault()
      openRowMenu()
      return
    }
    pendingContextMenu = { items, select }
  }

  const isProjectExpanded = (id: string) =>
    !props.projectsOnly &&
    (props.collapsedProjectIds
      ? !props.collapsedProjectIds.has(id)
      : !ownCollapsed().has(projectKey(id)))
  const isGroupExpanded = (status: LeafStatus) => !ownCollapsed().has(groupKey(status))

  const setOwn = (key: string, expanded: boolean) =>
    setOwnCollapsed((current) => {
      const next = new Set(current)
      if (expanded) next.delete(key)
      else next.add(key)
      return next
    })

  const setProjectExpanded = (id: string, expanded: boolean) => {
    if (props.collapsedProjectIds === undefined) setOwn(projectKey(id), expanded)
    props.onProjectExpandedChange?.(id, expanded)
  }

  const grouping = createMemo<NavGrouping>((previous) =>
    reuseGrouping(previous, groupTree(props.projects, props.groupBy))
  )
  const projectsById = createMemo(
    () => new Map(props.projects.map((project) => [project.id, project]))
  )

  // Selection is projected per row id so each row tracks only its own key. Reading
  // `selectedLeafId` in every row made a selection change re-run every row's comparator (thousands
  // of subscriptions), though only the previously and newly selected rows change.
  const selectedLeafRows = createProjection<Record<string, true>>((draft) => {
    for (const key of Object.keys(draft)) delete draft[key]
    const id = props.selectedLeafId
    if (id) draft[leafKey(id)] = true
  }, {})
  const selectedProjectRows = createProjection<Record<string, true>>((draft) => {
    for (const key of Object.keys(draft)) delete draft[key]
    const id = props.selectedProjectId
    if (id) draft[projectKey(id)] = true
  }, {})

  type RowStructure = Readonly<{
    items: readonly TreeItemDescriptor[]
    byId: ReadonlyMap<string, TreeItemDescriptor>
  }>

  // The latest visible leaf/project for activation, kept in step with the row projection so a
  // click or keyboard activation stays O(1) without adding leaf objects to the row structure.
  const leafTargets = new Map<string, { leaf: NavLeaf; project: NavProject }>()
  const targetByLeaf = new WeakMap<NavLeaf, { leaf: NavLeaf; project: NavProject }>()
  const visibleLeaf = (leaf: NavLeaf, project: NavProject) => {
    let target = targetByLeaf.get(leaf)
    if (!target || target.project !== project) {
      target = { leaf, project }
      targetByLeaf.set(leaf, target)
    }
    return target
  }

  /**
   * Every visible row in render order. The projection's descriptors are reused when a data-only
   * refresh keeps the same rows, order and expansion, so the tree's navigation index and every
   * row's descriptor reads stay put instead of re-running for the whole tree.
   */
  const rows = createMemo<RowStructure>((previous) => {
    const items: TreeItemDescriptor[] = []
    leafTargets.clear()
    const previousById = previous?.byId
    const add = (
      id: string,
      parentId: string | null,
      level: number,
      expandable: boolean,
      expanded: boolean
    ) => {
      const prior = previousById?.get(id)
      if (
        prior &&
        prior.parentId === parentId &&
        prior.level === level &&
        prior.expandable === expandable &&
        prior.expanded === expanded
      ) {
        items.push(prior)
        return
      }
      items.push({ id, parentId, level, expandable, expanded })
    }
    const current = grouping()
    if (current.mode === 'project') {
      for (const { project, leaves: projectLeaves } of current.projects) {
        const expanded = isProjectExpanded(project.id)
        const id = projectKey(project.id)
        add(id, null, 1, !props.projectsOnly && projectLeaves.length > 0, expanded)
        if (!expanded) continue
        for (const leaf of projectLeaves) {
          const leafRowId = leafKey(leaf.id)
          add(leafRowId, id, 2, false, false)
          leafTargets.set(leafRowId, visibleLeaf(leaf, project))
        }
      }
    } else if (current.mode === 'status') {
      for (const group of current.groups) {
        const id = groupKey(group.status)
        const expanded = isGroupExpanded(group.status)
        add(id, null, 1, true, expanded)
        if (!expanded) continue
        for (const entry of group.items) {
          const project = projectsById().get(entry.projectId)
          if (!project) continue
          const leafRowId = leafKey(entry.leaf.id)
          add(leafRowId, id, 2, false, false)
          leafTargets.set(leafRowId, visibleLeaf(entry.leaf, project))
        }
      }
    } else {
      for (const entry of current.items) {
        const project = projectsById().get(entry.projectId)
        if (!project) continue
        const leafRowId = leafKey(entry.leaf.id)
        add(leafRowId, null, 1, false, false)
        leafTargets.set(leafRowId, visibleLeaf(entry.leaf, project))
      }
    }
    if (
      previous &&
      items.length === previous.items.length &&
      items.every((item, itemIndex) => item === previous.items[itemIndex])
    )
      return previous
    return { items, byId: new Map(items.map((item) => [item.id, item])) }
  })

  // Per-id projection of the row descriptors: a row reads only its own descriptor key, so a
  // reorder or collapse that changes the visible list does not make every row re-read the whole
  // structure.
  const rowDescriptors = createProjection<Record<string, TreeItemDescriptor>>((draft) => {
    const current = rows()
    for (const key of Object.keys(draft)) {
      if (!current.byId.has(key)) delete draft[key]
    }
    for (const [id, item] of current.byId) {
      if (draft[id] !== item) draft[id] = item
    }
  }, {})

  const descriptor = (id: string): TreeItemDescriptor =>
    rowDescriptors[id] ?? { id, parentId: null, level: 1, expandable: false, expanded: false }

  const leafTarget = (id: string) => leafTargets.get(id)

  const expand = (id: string, expanded: boolean) => {
    if (id.startsWith('project:')) setProjectExpanded(id.slice('project:'.length), expanded)
    else if (id.startsWith('group:')) setOwn(id, expanded)
  }

  const activate = (id: string) => {
    const activated = id.startsWith('project:')
      ? projectsById().get(id.slice('project:'.length))
      : undefined
    if (activated) props.onProjectActivate?.(activated)
    if (props.projectsOnly && activated) {
      props.onSelectProject?.(activated)
      return
    }
    const leaf = leafTarget(id)
    if (leaf) {
      props.onSelectLeaf(leaf.leaf, leaf.project)
      return
    }
    const item = rows().byId.get(id)
    if (item?.expandable) {
      expand(id, !item.expanded)
      return
    }
    // A project with nothing to expand opens instead, so a click on it is never dead.
    if (activated) props.onSelectProject?.(activated)
  }

  // A row takes its leaf and project as accessors: the lists below key rows by id, so a leaf
  // whose data changes (a new status, a new activity time) updates its row in place instead of
  // remounting it, which closed an open ⋯ menu and flashed the row on every live update.
  const leafRow = (
    leaf: Accessor<NavLeaf>,
    project: Accessor<NavProject>,
    placement: LeafPlacement
  ): JSX.Element => {
    // The row's key is its leaf id (the keyed list above); keep it cached so descriptor and
    // selection reads are per-row signals rather than a fresh read of the whole tree's rows.
    const rowId = createMemo(() => leafKey(leaf().id))
    const rowItem = createMemo(() => descriptor(rowId()))
    const label = () => props.adapter.leafLabel(leaf(), project())
    const showProject = placement !== 'project'
    // Flat groupings lead every row with its status; only the project
    // hierarchy gives the checkout its own house row.
    const isCheckoutRow = () =>
      !showProject && leaf().kind === 'checkout' && props.adapter.showCheckoutRow
    const recentTime = () =>
      placement === 'recent' && !props.adapter.undatedLeaves
        ? navTimeAgo(leaf().lastActivityAt, now())
        : undefined
    // Named for the noun, like the project menu: "Worktree options for main".
    const menuLabel = () => `${props.adapter.leafNoun(leaf())} options for ${label().text}`
    const menuItems = () => props.adapter.leafMenu(leaf())
    const canArchive = () => menuItems().some((item) => item.id === 'archive' && !item.disabled)
    const [menuOpen, setMenuOpenSignal] = createSignal(false)
    const setMenuOpen = (open: boolean) => {
      setMenuOpenSignal(open)
      if (open) props.adapter.leafMenuOpened?.(leaf())
    }
    // The ⋯ menu mounts on first use of the row (see row-actions).
    const actions = createRowActions()
    // TreeRow reads `leading` and `trailing` twice (to test them and to insert
    // them), so each is built once here and handed over as a value.
    const customLeading = createMemo(() => props.leafLeading?.(leaf(), project()))
    const leading = createMemo(
      () =>
        customLeading() ??
        (isCheckoutRow() ? (
          <House aria-hidden="true" />
        ) : (
          <LeafStatusIcon
            status={leaf().status}
            detail={leaf().statusDetail}
            tooltip={props.tooltips !== false}
          />
        ))
    )
    const mark = createMemo(() => props.leafMark?.(leaf(), project()))
    // The name, led by the host's mark when it gives one (Dev: the session's execution mode).
    const name = () => (
      <Show
        when={mark()}
        fallback={<RowName text={label().text} mono={label().mono} fileRows={props.fileRows} />}
      >
        {(leafMark) => (
          <span class="flex min-w-0 items-center gap-1.5" data-slot="workspace-nav-leaf-marked">
            {leafMark()}
            <RowName text={label().text} mono={label().mono} fileRows={props.fileRows} />
          </span>
        )}
      </Show>
    )
    const trailing = (
      <>
        <Show
          when={isCheckoutRow()}
          fallback={
            <>
              <Show when={customLeading() && leaf().status !== 'idle'}>
                <span class="flex items-center">
                  <LeafStatusIcon
                    status={leaf().status}
                    class="size-3.5"
                    detail={leaf().statusDetail}
                    tooltip={props.tooltips !== false}
                  />
                </span>
              </Show>
              <LeafMeta leaf={leaf()} />
            </>
          }
        >
          <Show when={leaf().status === 'running' || leafNeedsYou(leaf())}>
            <span class="flex items-center">
              <LeafStatusIcon
                status={leaf().status}
                class="size-3.5"
                detail={leaf().statusDetail}
                tooltip={props.tooltips !== false}
              />
            </span>
          </Show>
        </Show>
        <PinMark pinned={leaf().pinned} />
        <LeafUnread leaf={leaf()} />
        {/* Which machine the folder is on, only where nothing else says it: under its project the
            project row's icon (and a session's execution mode icon) already names the machine, and
            this computer is the default, so a flat grouping marks only another machine's rows. It
            stays while the row's actions show. */}
        <Show when={showProject ? remoteHost(leaf().host) : undefined}>
          {(host) => <FolderHostMark host={host()} tooltip={props.tooltips !== false} />}
        </Show>
        {/* A leaf with nothing to offer gets no empty menu trigger. */}
        <Show when={menuItems().length > 0}>
          <span class="workspace-nav-row-actions">
            {/* More options is always the left-most action; the primary one sits to its right. */}
            <NavRowMenu
              label={menuLabel()}
              items={menuItems()}
              open={menuOpen()}
              onOpenChange={setMenuOpen}
              portalMount={props.portalMount}
              tooltips={props.tooltips}
              rowActions={actions}
              onSelect={(id, choice) => props.onLeafMenuAction?.(id, leaf(), project(), choice)}
            />
            <Show when={canArchive()}>
              <Show
                when={actions.mounted()}
                fallback={
                  <RowActionPlaceholder
                    actions={actions}
                    action="archive"
                    tooltip={props.tooltips !== false}
                    aria-label={`Archive ${label().text}`}
                    onActivate={() => props.onLeafMenuAction?.('archive', leaf(), project())}
                  >
                    <Archive aria-hidden="true" />
                  </RowActionPlaceholder>
                }
              >
                <ActionButton
                  variant="ghost"
                  size="icon-xs"
                  tooltip={props.tooltips === false ? undefined : 'Archive'}
                  aria-label={`Archive ${label().text}`}
                  data-slot="workspace-nav-archive"
                  data-row-action="archive"
                  onClick={() => props.onLeafMenuAction?.('archive', leaf(), project())}
                >
                  <Archive aria-hidden="true" />
                </ActionButton>
              </Show>
            </Show>
          </span>
        </Show>
      </>
    )

    return (
      <TreeRow
        class={props.fileRows ? FILE_ROW_CLASS : undefined}
        item={rowItem()}
        selected={selectedLeafRows[rowId()] === true}
        data-leaf-id={leaf().id}
        data-leaf-kind={leaf().kind}
        data-pinned={leaf().pinned ? '' : undefined}
        title={props.adapter.leafSecondary(leaf())}
        onContextMenu={(event) => {
          // A native menu takes the items as they are now; the adapter hears of it all the same.
          if (!props.portalMount && menuItems().length > 0) props.adapter.leafMenuOpened?.(leaf())
          rowContextMenu(
            event,
            menuItems(),
            (id, choice) => props.onLeafMenuAction?.(id, leaf(), project(), choice),
            () => {
              actions.mount()
              setMenuOpen(true)
            }
          )
        }}
        onDoubleClick={() => {
          // Renamed like a tab: a double-click opens the row's Rename, when it has one.
          if (menuItems().some((item) => item.id === 'rename' && !item.disabled))
            props.onLeafMenuAction?.('rename', leaf(), project())
        }}
        onPointerEnter={() => props.onLeafIntent?.(leaf())}
        onPointerOver={actions.onPointerOver}
        onFocusIn={(event: FocusEvent) => {
          props.onLeafIntent?.(leaf())
          actions.onFocusIn(event)
        }}
        onFocusOut={actions.onFocusOut}
        leading={leading()}
        trailing={trailing}
      >
        <Show when={leaf().secondaryLine} fallback={name()}>
          {(line) => (
            <span class="flex min-w-0 flex-col" data-slot="workspace-nav-leaf-lines">
              <span class="truncate">{name()}</span>
              <span class="truncate" data-slot="workspace-nav-leaf-secondary">
                <Text variant="code" tone="muted">
                  {line()}
                </Text>
              </span>
            </span>
          )}
        </Show>
        {/* A checkout row names its folder when the project has more than one. Without a branch the
            folder is the row's name already. */}
        <Show when={isCheckoutRow() && leaf().branchRef && leaf().title}>
          {(folder) => (
            <Text
              variant="caption"
              tone="muted"
              class="ms-1.5"
              data-slot="workspace-nav-leaf-folder"
            >
              {folder()}
            </Text>
          )}
        </Show>
        <Show when={showProject}>
          <Text variant="caption" tone="muted" class="ms-1.5">
            {props.adapter.projectLabel(project()).text}
            <Show when={recentTime()}>
              {(time) => (
                <>
                  <span aria-hidden="true"> · {time().text}</span>
                  <span class="visually-hidden">, {time().label}</span>
                </>
              )}
            </Show>
          </Text>
        </Show>
      </TreeRow>
    )
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger
        class="contents"
        data-workspace-nav-menu=""
        data-projects-only={props.projectsOnly ? '' : undefined}
        onContextMenu={(event: MouseEvent) => {
          const menu = pendingContextMenu
          pendingContextMenu = undefined
          // Outside a row with a menu there is nothing to offer: no menu, and no browser menu.
          if (!menu) event.preventDefault()
          else setContextMenu(menu)
        }}
      >
        <Tree
          aria-label={props.label}
          guides
          visibleItems={rows().items}
          activeId={activeId()}
          onActiveIdChange={setActiveId}
          onExpand={expand}
          onActivate={activate}
          onSelectItem={activate}
        >
          <Show when={grouping().mode === 'project'}>
            {/* Keyed by project id: a project whose sessions changed is a new object, and keying by
                object remounted its row and every session row under it on each live update. */}
            <For each={projectGroups()} keyed={(group) => group.project.id}>
              {(group) => {
                // The project as its own row draws it: a change to one of its sessions alone keeps it.
                const rowProject = createMemo(() => group().project, { equals: sameProjectRow })
                const expanded = () => isProjectExpanded(group().project.id)
                // A project with more than one folder has a checkout row for each.
                const checkouts = () =>
                  props.adapter.showCheckoutRow
                    ? group().leaves.filter((leaf) => leaf.kind === 'checkout')
                    : []
                const rest = () =>
                  props.adapter.showCheckoutRow
                    ? group().leaves.filter((leaf) => leaf.kind !== 'checkout')
                    : group().leaves
                const others = () => rest().filter((leaf) => leaf.group === undefined)
                // Leaves with a group of their own, each under its divider, after the others.
                const labelled = createMemo(() => leafGroups(rest()))
                const createLabel = () => props.adapter.createLeafLabel(group().project)
                const summary = () => projectCollapsedSummary(group().project)
                const needing = () => group().leaves.filter(leafNeedsYou)
                const projectLabel = () => props.adapter.projectLabel(group().project)
                const tooltips = () => props.tooltips !== false
                const rowId = createMemo(() => projectKey(group().project.id))
                const rowItem = createMemo(() => descriptor(rowId()))
                // The project's own buttons mount on first use of the row (see row-actions).
                const actions = createRowActions()
                // A machine row's menu is the adapter's to give: Dev offers only Remove from
                // sidebar there, so a machine this computer can no longer reach can be dropped.
                const menuItems = () =>
                  !props.onProjectMenuAction
                    ? []
                    : (props.adapter.projectRowMenu?.(group().project) ?? [])
                const [menuOpen, setMenuOpen] = createSignal(false)
                const createName = () => `${createLabel()} in ${projectLabel().text}`
                // The host's icon for what the button starts (Dev: a worktree), else the +.
                const createIcon = () => {
                  const Icon = props.projectCreateIcon?.(rowProject()) ?? Plus
                  return <Icon aria-hidden="true" />
                }
                // Built once and handed over as values: TreeRow reads its slots twice.
                const leading = createMemo(
                  () =>
                    props.projectLeading?.(group().project, expanded()) ?? (
                      <ProjectGlyph
                        iconKey={group().project.iconKey}
                        accent={group().project.accent}
                      />
                    )
                )
                // A project with a session that needs the person wears the app's dot on its icon,
                // the one a session tab shows: a quiet mark, not a warning.
                const markedLeading = createMemo(() => (
                  <span
                    class="relative inline-flex shrink-0"
                    data-slot="workspace-nav-project-icon"
                  >
                    {leading()}
                    <Show when={needing().length > 0}>
                      <DotBadge
                        data-slot="workspace-nav-needs-you-dot"
                        placement="corner"
                        class="-end-0.5 -top-0.5"
                      />
                    </Show>
                  </span>
                ))
                const trailing = (
                  <>
                    <Show when={!expanded() && summary()}>
                      <Show
                        when={needing().length > 0 && tooltips()}
                        fallback={
                          <span class="workspace-nav-row-meta" data-meta="summary">
                            <Text variant="caption" tone="muted">
                              {summary()}
                            </Text>
                          </span>
                        }
                      >
                        <NeedsYouCard
                          summary={summary() ?? ''}
                          leaves={needing()}
                          label={(leaf) => props.adapter.leafLabel(leaf, group().project).text}
                          onOpen={(leaf) => props.onSelectLeaf(leaf, group().project)}
                        />
                      </Show>
                    </Show>
                    <PinMark pinned={group().project.pinned} />
                    <span class="workspace-nav-row-actions">
                      {/* More options first, then the row's own actions, then New session. */}
                      <Show when={menuItems().length > 0}>
                        <NavRowMenu
                          label={`${props.adapter.nouns.project} options for ${projectLabel().text}`}
                          items={menuItems()}
                          portalMount={props.portalMount}
                          tooltips={props.tooltips}
                          open={menuOpen()}
                          onOpenChange={setMenuOpen}
                          rowActions={actions}
                          onSelect={(id, choice) =>
                            props.onProjectMenuAction?.(id, group().project, choice)
                          }
                        />
                      </Show>
                      {/* Keyed: the host's actions are built once per function it passes, and
                          again when the project itself (not one of its sessions) changes. */}
                      <Show when={!group().project.machine && props.projectActions} keyed>
                        {(projectActions) => (
                          <Show when={rowProject()} keyed>
                            {(project) => projectActions(project, actions)}
                          </Show>
                        )}
                      </Show>
                      {/* New session is always the row's right-most action. */}
                      <Show when={props.onCreateLeaf && !group().project.machine}>
                        <Show
                          when={actions.mounted()}
                          fallback={
                            <RowActionPlaceholder
                              actions={actions}
                              action="create"
                              tooltip={tooltips()}
                              aria-label={createName()}
                              onActivate={() => props.onCreateLeaf?.(group().project)}
                            >
                              {createIcon()}
                            </RowActionPlaceholder>
                          }
                        >
                          <ActionButton
                            variant="ghost"
                            size="icon-xs"
                            tooltip={tooltips() ? createLabel() : undefined}
                            aria-label={createName()}
                            data-row-action="create"
                            onClick={() => props.onCreateLeaf?.(group().project)}
                          >
                            {createIcon()}
                          </ActionButton>
                        </Show>
                        <Show when={actions.mounted() && props.projectCreateMenu} keyed>
                          {(menu) => (
                            <Show when={rowProject()} keyed>
                              {(project) => menu(project)}
                            </Show>
                          )}
                        </Show>
                      </Show>
                    </span>
                  </>
                )

                return (
                  <>
                    <TreeRow
                      class={props.fileRows ? FILE_ROW_CLASS : undefined}
                      item={rowItem()}
                      selected={
                        props.projectsOnly === true && selectedProjectRows[rowId()] === true
                      }
                      data-project-id={group().project.id}
                      data-pinned={group().project.pinned ? '' : undefined}
                      onContextMenu={(event) =>
                        rowContextMenu(
                          event,
                          menuItems(),
                          (id, choice) => props.onProjectMenuAction?.(id, group().project, choice),
                          () => {
                            actions.mount()
                            setMenuOpen(true)
                          }
                        )
                      }
                      onPointerOver={actions.onPointerOver}
                      onFocusIn={actions.onFocusIn}
                      onFocusOut={actions.onFocusOut}
                      leading={markedLeading()}
                      trailing={trailing}
                    >
                      <RowName text={projectLabel().text} fileRows={props.fileRows} />
                      <Show when={projectLabel().hint}>
                        {(hint) => (
                          <Text variant="caption" tone="muted" class="ms-1.5">
                            {hint()}
                          </Text>
                        )}
                      </Show>
                    </TreeRow>
                    <Show when={expanded()}>
                      <For each={checkouts()} keyed={(leaf) => leaf.id}>
                        {(leaf) => leafRow(leaf, () => group().project, 'project')}
                      </For>
                      <Show when={checkouts().length > 0 && others().length > 0}>
                        <div aria-hidden="true" class="workspace-nav-divider">
                          <span class="truncate text-2xs font-medium tracking-wide text-sidebar-muted-foreground uppercase">
                            {group().project.leafDividerLabel ?? 'Worktrees'}
                          </span>
                          <span class="h-px min-w-4 flex-1 bg-sidebar-border" />
                        </div>
                      </Show>
                      <For each={others()} keyed={(leaf) => leaf.id}>
                        {(leaf) => leafRow(leaf, () => group().project, 'project')}
                      </For>
                      <For each={labelled()} keyed={(entry) => entry.label}>
                        {(entry) => (
                          <>
                            <div
                              aria-hidden="true"
                              class="workspace-nav-divider"
                              data-leaf-group={entry().label}
                            >
                              <span class="truncate text-2xs font-medium tracking-wide text-sidebar-muted-foreground uppercase">
                                {entry().label}
                              </span>
                              <span class="h-px min-w-4 flex-1 bg-sidebar-border" />
                            </div>
                            <For each={entry().leaves} keyed={(leaf) => leaf.id}>
                              {(leaf) => leafRow(leaf, () => group().project, 'project')}
                            </For>
                          </>
                        )}
                      </For>
                    </Show>
                  </>
                )
              }}
            </For>
          </Show>
          <Show when={grouping().mode === 'status'}>
            <For each={statusGroups()} keyed={(group) => group.status}>
              {(group) => {
                const rowId = createMemo(() => groupKey(group().status))
                const rowItem = createMemo(() => descriptor(rowId()))
                // Built once: TreeRow reads its `trailing` slot twice.
                const count = (
                  <Text variant="micro" numeric>
                    {String(group().items.length)}
                  </Text>
                )
                return (
                  <>
                    <TreeRow item={rowItem()} data-status-group={group().status} trailing={count}>
                      <span class="workspace-nav-group-header">{group().label}</span>
                    </TreeRow>
                    <Show when={isGroupExpanded(group().status)}>
                      <For each={group().items} keyed={(entry) => entry.leaf.id}>
                        {(entry) => (
                          <Show when={projectsById().get(entry().projectId)}>
                            {(project) => leafRow(() => entry().leaf, project, 'status')}
                          </Show>
                        )}
                      </For>
                    </Show>
                  </>
                )
              }}
            </For>
          </Show>
          <Show when={grouping().mode === 'recent'}>
            <For each={recentItems()} keyed={(entry) => entry.leaf.id}>
              {(entry) => (
                <Show when={projectsById().get(entry().projectId)}>
                  {(project) => leafRow(() => entry().leaf, project, 'recent')}
                </Show>
              )}
            </For>
          </Show>
        </Tree>
      </ContextMenuTrigger>
      <ContextMenuContent class="max-h-(--available-height) overflow-x-hidden overflow-y-auto">
        <Show when={contextMenu()}>
          {(menu) => (
            <NavMenuItems
              items={menu().items}
              onSelect={menu().select}
              Item={ContextMenuItem}
              Separator={ContextMenuSeparator}
              Sub={ContextMenuSub}
              SubTrigger={ContextMenuSubTrigger}
              SubContent={ContextMenuSubContent}
            />
          )}
        </Show>
      </ContextMenuContent>
    </ContextMenu>
  )

  function projectGroups() {
    const current = grouping()
    return current.mode === 'project' ? current.projects : []
  }

  function statusGroups() {
    const current = grouping()
    return current.mode === 'status' ? current.groups : []
  }

  function recentItems() {
    const current = grouping()
    return current.mode === 'recent' ? current.items : []
  }
}

/** A pinned row's mark; it gives way to the row's actions on hover like the other metadata. */
function PinMark(props: { pinned?: boolean }) {
  return (
    <Show when={props.pinned}>
      <span class="workspace-nav-row-meta flex items-center" data-slot="workspace-nav-pin">
        <Pin aria-hidden="true" class="size-3" />
        <span class="visually-hidden">Pinned</span>
      </span>
    </Show>
  )
}

/**
 * The leaf's unread mark: the app's accent dot, for a count or a manual mark
 * alike. The row's name stays the leaf label; the count is announced as words.
 */
function LeafUnread(props: { leaf: NavLeaf }) {
  const unread = () => props.leaf.unread
  const visible = () => (unread()?.count ?? 0) > 0 || Boolean(unread()?.marked)
  return (
    <Show when={visible()}>
      <span class="inline-flex shrink-0 items-center" data-slot="workspace-nav-unread">
        <DotBadge />
        <span class="visually-hidden">
          {(unread()?.count ?? 0) > 0 ? `${unread()!.count} unread` : 'Marked unread'}
        </span>
      </span>
    </Show>
  )
}

/** The leaf's meta column: diff counts or the pull request number. */
function LeafMeta(props: { leaf: NavLeaf }) {
  return (
    <Show when={props.leaf.diff || props.leaf.pullRequest}>
      <span class="workspace-nav-row-meta" data-meta="changes">
        <LeafChanges leaf={props.leaf} />
      </span>
    </Show>
  )
}

/** Diff counts or the pull request number; words for assistive technology. */
function LeafChanges(props: { leaf: NavLeaf }) {
  return (
    <Show
      when={props.leaf.diff}
      fallback={
        <Show when={props.leaf.pullRequest}>
          {(pullRequest) => (
            <Text variant="caption" tone="muted" numeric>
              <span aria-hidden="true">#{pullRequest().number}</span>
              <span class="visually-hidden">Pull request {pullRequest().number}</span>
            </Text>
          )}
        </Show>
      }
    >
      {(diff) => (
        <Text variant="caption" numeric>
          <span aria-hidden="true">
            <span class="text-success">+{diff().added}</span>{' '}
            <span class="text-destructive">−{diff().removed}</span>
          </span>
          <span class="visually-hidden">
            {diff().added} lines added, {diff().removed} removed
          </span>
        </Text>
      )}
    </Show>
  )
}

/**
 * A collapsed project's "N needs you", with what each of those leaves waits for on hover and a way
 * to open it: hovering the count used to say nothing about what needed the person or where.
 */
function NeedsYouCard(props: {
  summary: string
  leaves: readonly NavLeaf[]
  label: (leaf: NavLeaf) => string
  onOpen: (leaf: NavLeaf) => void
}) {
  return (
    <HoverCard openDelay={200} placement="right-start">
      <HoverCardTrigger
        as="span"
        class="flex min-w-0"
        tabindex={-1}
        data-slot="workspace-nav-needs-you"
      >
        <span class="workspace-nav-row-meta" data-meta="summary">
          <Text variant="caption" tone="muted">
            {props.summary}
          </Text>
        </span>
      </HoverCardTrigger>
      <HoverCardContent class="w-64">
        <div class="flex flex-col gap-1">
          <For each={props.leaves} keyed={(leaf) => leaf.id}>
            {(leaf) => (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="h-auto w-full items-start justify-start text-start"
                data-slot="workspace-nav-needs-you-item"
                onClick={() => props.onOpen(leaf())}
              >
                <DotBadge class="mt-1.5" />
                <span class="flex min-w-0 flex-col">
                  <span class="truncate">
                    <Text variant="label">{props.label(leaf())}</Text>
                  </span>
                  <Text variant="caption" tone="muted">
                    {leaf().statusDetail ?? leafStatusLabel[leaf().status]}
                  </Text>
                </span>
              </Button>
            )}
          </For>
        </div>
      </HoverCardContent>
    </HoverCard>
  )
}
