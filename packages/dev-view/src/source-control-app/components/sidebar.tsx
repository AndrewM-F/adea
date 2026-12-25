/*
 * Left sidebar: the two cross-project shortcuts, then one group per GitHub
 * organization or GitLab group (subgroup when there is one), marked with its
 * provider's logo, listing the Adea projects whose repository lives there
 * (default-branch CI and open count) and then the account's other
 * repositories, not cloned yet. Every group has its own show-more bar: rows
 * below it collapse into the group's "Show N more" (a persistent display
 * preference: hiding is never an unlink, auto-adopted repositories land above
 * the bar, repositories not cloned yet start below it). Dragging a row across
 * its group's bar moves it; the per-row hide/show controls remain the
 * keyboard path. Archived projects collapse at the bottom; Connect account
 * stays in the footer as a menu of providers. It is content inside the shared
 * `WorkspaceSidebar`, so the stored width, the resize handle, the top bar's
 * toggle and the drawer are the same as in every other view.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { cn } from '@adea-ai/app-ui/lib/utils'
import {
  SidebarNavItem,
  SidebarNavRow,
  SidebarNavSection,
} from '@adea-ai/ui/components/layout/sidebar-nav'
import { wideViewportAtLoad } from '@adea-ai/state'
import { WorkspaceSidebar } from '@adea-ai/workspace-nav/workspace-sidebar'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { CloudDownload, Eye, EyeOff, FolderGit2, GitMerge, Inbox, Plus } from '@lucide/solid'
import { For, Show, createEffect, createMemo, createSignal } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { focusReturn } from '../../focus-return'
import { tildePath } from '../model/local-clones'

import {
  reduceDragBar,
  type DragBarEvent,
  type DragBarGesture,
  type DragBarZone,
} from '../model/drag-bar'
import { unregisteredNotice, type TreeOwner, type TreeProject } from '../model/tree'
import { termsFor, type ScmProvider, type Tone } from '../model/types'
import type { SourceControlState } from '../state'
import { GitHostMark, type GitHostId } from './host-mark'

const ciTone: Record<string, Tone> = {
  success: 'success',
  failure: 'danger',
  pending: 'pending',
  none: 'unknown',
}
const ciWord: Record<string, string> = {
  success: 'is passing',
  failure: 'is failing',
  pending: 'is running',
  none: 'has no checks',
}

/** Pointer wiring the sidebar gives each row that sits on one side of the bar. */
type DragRowControls = {
  /** True when the row's just-finished drag consumed its click. */
  takeConsumedClick(): boolean
  /** True while this row is the one being dragged. */
  dragged(): boolean
  onPointerDown(event: PointerEvent): void
  onPointerMove(event: PointerEvent): void
  onPointerUp(event: PointerEvent): void
  onPointerCancel(event: PointerEvent): void
  onLostPointerCapture(event: PointerEvent): void
}

/** The row that takes this one's place once it moves to the other side of the bar. */
function nextRepoRow(from: HTMLElement): () => HTMLElement | undefined {
  const sidebar = from.closest('nav, aside, .dev-sidebar')
  const rows = () => [...(sidebar?.querySelectorAll<HTMLElement>('[data-repo-id]') ?? [])]
  const at = rows().findIndex((row) => row.parentElement?.contains(from))
  return () => rows()[Math.min(Math.max(at, 0), rows().length - 1)]
}

function ProjectRow(props: {
  row: TreeProject
  state: SourceControlState
  /**
   * The row's place relative to the show-more bar: `false` above (the
   * control hides it), `true` below in the collapsed group (the control
   * restores it), `undefined` where hiding does not apply (the archived
   * section is already collapsed, and its rows never drag).
   */
  hidden?: boolean
  /** Pointer drag wiring; absent for rows the bar does not move. */
  drag?: DragRowControls
}): JSX.Element {
  const selected = () => {
    const current = props.state.selection()
    return current?.kind === 'project' && current.repoId === props.row.repoId
  }
  const count = () =>
    props.row.openCount === undefined
      ? undefined
      : `${props.row.openCount}${props.row.openCountMore ? '+' : ''}`
  const hiddenControl = () =>
    props.hidden === undefined
      ? undefined
      : props.hidden
        ? {
            label: `Show ${props.row.name} in the sidebar`,
            icon: <Eye aria-hidden="true" />,
          }
        : {
            label: `Move ${props.row.name} into Show more`,
            icon: <EyeOff aria-hidden="true" />,
          }
  return (
    <SidebarNavRow
      actions={
        props.hidden === undefined ? undefined : (
          <Show when={hiddenControl()}>
            {(control) => (
              <ActionButton
                variant="ghost"
                size="icon-xs"
                tooltip={control().label}
                aria-label={control().label}
                onClick={(event: MouseEvent & { currentTarget: HTMLElement }) => {
                  const moved = focusReturn(nextRepoRow(event.currentTarget))
                  props.state.setRepoHidden(props.row.repoId, props.hidden !== true)
                  moved()
                }}
              >
                {control().icon}
              </ActionButton>
            )}
          </Show>
        )
      }
    >
      <SidebarNavItem
        as="button"
        type="button"
        nested
        active={selected()}
        aria-current={selected() ? 'page' : undefined}
        title={
          props.row.local
            ? `${props.row.remote?.nameWithOwner ?? props.row.name}: cloned at ${tildePath(props.row.local.path)}`
            : props.row.remote
              ? `${props.row.remote.nameWithOwner}: not cloned into ADEA yet`
              : props.row.projectName === props.row.name
                ? undefined
                : `Project ${props.row.projectName}`
        }
        data-scm-remote={props.row.remote && !props.row.local ? '' : undefined}
        data-scm-local={props.row.local ? '' : undefined}
        data-scm-drag-row=""
        data-dragging={props.drag?.dragged() === true ? '' : undefined}
        {...(props.drag
          ? {
              onPointerDown: props.drag.onPointerDown,
              onPointerMove: props.drag.onPointerMove,
              onPointerUp: props.drag.onPointerUp,
              onPointerCancel: props.drag.onPointerCancel,
              onLostPointerCapture: props.drag.onLostPointerCapture,
            }
          : {})}
        onClick={() => {
          // A drag (or an aborted press) consumed the pointer: the row's
          // click must not also move the selection.
          if (props.drag?.takeConsumedClick() === true) return
          props.state.select({
            kind: 'project',
            repoId: props.row.repoId,
            projectId: props.row.projectId,
          })
        }}
        data-repo-id={props.row.repoId}
      >
        <Show
          when={!props.row.remote}
          fallback={
            props.row.local ? (
              <FolderGit2 class="dev-scm-remote-mark" aria-label="On this computer" />
            ) : (
              <CloudDownload class="dev-scm-remote-mark" aria-label="Not cloned yet" />
            )
          }
        >
          <StatusChip
            compact
            tone={props.row.ci ? (ciTone[props.row.ci] ?? 'unknown') : 'unknown'}
            label={
              props.row.ci
                ? `Default branch ${ciWord[props.row.ci]}`
                : 'Default branch status unknown'
            }
          />
        </Show>
        <span class="dev-scm-truncate">{props.row.name}</span>
        <Show when={count()}>
          {(value) => (
            <span
              class="dev-scm-count"
              aria-label={`${value()} open ${termsFor(props.row.provider)[value() === '1' ? 'noun' : 'nouns']}`}
            >
              {value()}
            </span>
          )}
        </Show>
      </SidebarNavItem>
    </SidebarNavRow>
  )
}

/** The Connect account menu: the two providers ADEA reviews pull and merge
 *  requests on, then git-only hosts whose clone and push credentials live in
 *  Settings › Overrides. */
const GIT_ONLY_HOSTS: readonly { id: GitHostId; name: string }[] = [
  { id: 'bitbucket', name: 'Bitbucket' },
  { id: 'codeberg', name: 'Codeberg' },
  { id: 'gitea', name: 'Gitea' },
  { id: 'forgejo', name: 'Forgejo' },
  { id: 'sourcehut', name: 'SourceHut' },
]

function flip(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

function ConnectMenu(props: {
  onConnect(provider: ScmProvider): void
  onGitHosting?: () => void
}): JSX.Element {
  return (
    <DropdownMenu placement="top-start" gutter={4}>
      <DropdownMenuTrigger
        as={Button}
        type="button"
        variant="ghost"
        size="sm"
        class="w-full justify-start"
      >
        <Plus aria-hidden="true" />
        Connect account
      </DropdownMenuTrigger>
      <DropdownMenuContent class="min-w-48">
        <DropdownMenuItem onSelect={() => props.onConnect('github')}>
          <GitHostMark host="github" class="size-4" />
          GitHub
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => props.onConnect('gitlab')}>
          <GitHostMark host="gitlab" class="size-4" />
          GitLab
        </DropdownMenuItem>
        <Show when={props.onGitHosting}>
          {(open) => (
            <>
              <DropdownMenuSeparator />
              <For each={GIT_ONLY_HOSTS}>
                {(host) => (
                  <DropdownMenuItem
                    title="Clone and push credentials, in Settings › Overrides"
                    onSelect={() => open()()}
                  >
                    <GitHostMark host={host.id} class="size-4" />
                    <span class="flex-1">{host.name}</span>
                    <span class="dev-scm-caption">Git only</span>
                  </DropdownMenuItem>
                )}
              </For>
            </>
          )}
        </Show>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function SourceControlSidebar(props: {
  state: SourceControlState
  open: boolean
  onOpenChange(open: boolean): void
  onConnect(provider: ScmProvider): void
  /** Opens Settings › Overrides; absent, the git-only hosts are not listed. */
  onGitHosting?: () => void
}): JSX.Element {
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set())
  const [archivedOpen, setArchivedOpen] = createSignal(false)
  /** Groups whose show-more section is open. */
  const [moreOpen, setMoreOpen] = createSignal<ReadonlySet<string>>(new Set())
  const toggle = (key: string) => setCollapsed((current) => flip(current, key))
  const toggleMore = (key: string) => setMoreOpen((current) => flip(current, key))
  const shortcutActive = (id: 'needs_you' | 'ready') => {
    const current = props.state.selection()
    return current?.kind === 'shortcut' && current.id === id
  }
  /** A group's rows on each side of its bar, split once per change (the
   *  split feeds the rows, the bar's label and its empty state). Called in
   *  the group's own render scope, which owns the memo. */
  const createSplit = (owner: TreeOwner) =>
    createMemo(() => {
      const above: TreeProject[] = []
      const below: TreeProject[] = []
      for (const row of owner.projects)
        (props.state.isRepoHidden(row.repoId) ? below : above).push(row)
      return { above, below }
    })

  // ── The show-more bars' pointer drag ──────────────────────────────────
  // Mechanics mirror the published resize handle: capture on press, decide
  // on move, commit or abort on release — Escape, pointer cancellation and
  // lost capture abort without a drop, and a drag never ends in a click.
  // A row only crosses its own group's bar.
  const [gesture, setGesture] = createSignal<DragBarGesture>()
  const [dragGroup, setDragGroup] = createSignal<string>()
  const [consumedClick, setConsumedClick] = createSignal(false)
  const bars = new Map<string, HTMLElement>()
  const dragging = (group: string) => gesture()?.phase === 'drag' && dragGroup() === group
  const dropArmed = (group: string) => {
    const current = gesture()
    return (
      dragGroup() === group &&
      current !== undefined &&
      current.phase === 'drag' &&
      current.zone !== current.origin
    )
  }
  const handleDragEvent = (event: DragBarEvent) => {
    const outcome = reduceDragBar(gesture(), event)
    setGesture(outcome.gesture)
    if (!outcome.gesture) setDragGroup(undefined)
    if (outcome.consumed) setConsumedClick(true)
    if (outcome.drop) props.state.setRepoHidden(outcome.drop.repoId, outcome.drop.hidden)
  }
  /** One row's drag wiring against its group's bar. */
  const dragControls = (group: string, repoId: string, origin: DragBarZone): DragRowControls => ({
    takeConsumedClick: () => {
      if (!consumedClick()) return false
      setConsumedClick(false)
      return true
    },
    dragged: () => gesture()?.repoId === repoId && dragging(group),
    onPointerDown: (event) => {
      if (event.button !== 0 || !event.isPrimary) return
      const bar = bars.get(group)
      if (!bar) return
      // A fresh press always starts a new gesture: a leftover consumed flag
      // from an earlier drag must not eat this row's click.
      setConsumedClick(false)
      const barRect = bar.getBoundingClientRect()
      setDragGroup(group)
      handleDragEvent({
        type: 'press',
        repoId,
        pointerId: event.pointerId,
        origin,
        y: event.clientY,
        barY: barRect.top + barRect.height / 2,
      })
      const row = event.currentTarget
      if (row instanceof HTMLElement) row.setPointerCapture(event.pointerId)
    },
    onPointerMove: (event) => {
      if (!gesture()) return
      handleDragEvent({
        type: 'move',
        pointerId: event.pointerId,
        y: event.clientY,
      })
    },
    onPointerUp: (event) => {
      handleDragEvent({ type: 'release', pointerId: event.pointerId })
    },
    onPointerCancel: () => {
      handleDragEvent({ type: 'cancel' })
    },
    onLostPointerCapture: () => {
      if (gesture()) handleDragEvent({ type: 'cancel' })
    },
  })
  // Escape aborts an active drag from wherever focus sits; capture phase so
  // nothing else consumes it first.
  const onDragKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') handleDragEvent({ type: 'escape' })
  }
  createEffect(
    () => gesture() !== undefined,
    (active) => {
      if (!active) return
      window.addEventListener('keydown', onDragKey, true)
      return () => window.removeEventListener('keydown', onDragKey, true)
    }
  )

  return (
    <div class={cn('dev-sidebar', { 'dev-sidebar--open': props.open })}>
      <WorkspaceSidebar
        fallbackRootSelector=".dev-scm"
        label="Accounts and projects"
        title="Source control"
        headingAs="h2"
        open={props.open}
        onOpenChange={props.onOpenChange}
        wideViewportAtLoad={wideViewportAtLoad}
        sidebarClass="h-full w-full"
        content={() => (
          <>
            <nav class="flex flex-col gap-1" aria-label="Review shortcuts">
              <SidebarNavItem
                as="button"
                type="button"
                active={shortcutActive('needs_you')}
                aria-current={shortcutActive('needs_you') ? 'page' : undefined}
                onClick={() => props.state.select({ kind: 'shortcut', id: 'needs_you' })}
                trailing={
                  <span class="inline-flex items-center gap-1.5">
                    <Show when={props.state.shortcutCounts().needsYou > 0}>
                      <DotBadge />
                    </Show>
                    <span class="text-xs text-muted-foreground tabular-nums">
                      {props.state.shortcutCounts().needsYou}
                    </span>
                  </span>
                }
              >
                <Inbox aria-hidden="true" />
                <span>Needs you</span>
              </SidebarNavItem>
              <SidebarNavItem
                as="button"
                type="button"
                active={shortcutActive('ready')}
                aria-current={shortcutActive('ready') ? 'page' : undefined}
                onClick={() => props.state.select({ kind: 'shortcut', id: 'ready' })}
                trailing={
                  <span class="text-xs text-muted-foreground tabular-nums">
                    {props.state.shortcutCounts().ready}
                  </span>
                }
              >
                <GitMerge aria-hidden="true" />
                <span>Ready to merge</span>
              </SidebarNavItem>
            </nav>
            <nav class="mt-3 flex flex-col gap-3" aria-label="Accounts and projects">
              <Show
                when={props.state.tree().owners.length > 0}
                fallback={
                  <Show
                    when={props.state.catalogLoaded()}
                    fallback={
                      // No "no projects" line while the catalog is still being read.
                      <Show when={!props.state.catalogError()}>
                        <LoadingSkeleton label="Loading accounts and projects" count={3} />
                      </Show>
                    }
                  >
                    <Show
                      when={
                        props.state.tree().unregistered > 0 ||
                        props.state.tree().unregisteredArchived > 0
                      }
                      fallback={
                        <EmptyDescription>No GitHub or GitLab projects yet.</EmptyDescription>
                      }
                    >
                      <EmptyDescription>
                        {unregisteredNotice(
                          props.state.tree().unregistered,
                          props.state.tree().unregisteredArchived
                        )}
                      </EmptyDescription>
                    </Show>
                  </Show>
                }
              >
                <For each={props.state.tree().owners}>
                  {(owner) => {
                    const rows = createSplit(owner)
                    const above = () => rows().above
                    const below = () => rows().below
                    return (
                      <SidebarNavSection
                        data-scm-group={owner.key}
                        label={owner.owner}
                        headingAs="h3"
                        collapsible
                        open={!collapsed().has(owner.key)}
                        onOpenChange={() => toggle(owner.key)}
                        actionVisibility="always"
                        action={
                          <span class="dev-scm-group-mark" title={owner.providerName}>
                            <GitHostMark host={owner.provider} />
                          </span>
                        }
                      >
                        <For each={above()}>
                          {(row) => (
                            <ProjectRow
                              row={row}
                              state={props.state}
                              hidden={false}
                              drag={dragControls(owner.key, row.repoId, 'above')}
                            />
                          )}
                        </For>
                        <div
                          ref={(element) => bars.set(owner.key, element)}
                          class="dev-scm-dragbar"
                          data-empty={below().length === 0 ? '' : undefined}
                          data-dragging={dragging(owner.key) ? '' : undefined}
                          data-armed={dropArmed(owner.key) ? '' : undefined}
                        >
                          <span class="dev-scm-dragbar__line" data-scm-dragbar-line="" />
                          <Show when={below().length > 0}>
                            <span class="dev-scm-dragbar__more">
                              <Button
                                type="button"
                                variant="ghost"
                                size="2xs"
                                aria-expanded={moreOpen().has(owner.key) ? 'true' : 'false'}
                                onClick={() => toggleMore(owner.key)}
                              >
                                {moreOpen().has(owner.key)
                                  ? 'Show less'
                                  : `Show ${below().length} more`}
                              </Button>
                            </span>
                          </Show>
                        </div>
                        <Show when={moreOpen().has(owner.key)}>
                          <For each={below()}>
                            {(row) => (
                              <ProjectRow
                                row={row}
                                state={props.state}
                                hidden
                                drag={dragControls(owner.key, row.repoId, 'below')}
                              />
                            )}
                          </For>
                        </Show>
                      </SidebarNavSection>
                    )
                  }}
                </For>
              </Show>
              <Show when={props.state.tree().archived.length > 0}>
                <SidebarNavSection
                  label="Archived projects"
                  headingAs="h3"
                  collapsible
                  open={archivedOpen()}
                  onOpenChange={setArchivedOpen}
                  count={props.state.tree().archived.length}
                >
                  <For each={props.state.tree().archived}>
                    {(row) => <ProjectRow row={row} state={props.state} />}
                  </For>
                </SidebarNavSection>
              </Show>
              <Show when={props.state.tree().skipped > 0}>
                <EmptyDescription>
                  {props.state.tree().skipped === 1
                    ? '1 project has no GitHub or GitLab repository.'
                    : `${props.state.tree().skipped} projects have no GitHub or GitLab repository.`}
                </EmptyDescription>
              </Show>
              <Show
                when={
                  props.state.hiddenOrganizations().length > 0 || props.state.openMembershipShown()
                }
              >
                <span class="flex justify-center" data-scm-open-membership="">
                  <Button
                    type="button"
                    variant="ghost"
                    size="2xs"
                    aria-pressed={props.state.openMembershipShown() ? 'true' : 'false'}
                    title="Open-membership organizations: anyone with an Unreal license joins EpicGames"
                    onClick={() =>
                      props.state.setShowOpenMembership(!props.state.openMembershipShown())
                    }
                  >
                    {props.state.openMembershipShown()
                      ? 'Hide EpicGames repos'
                      : `Show ${props.state.hiddenOrganizations().join(', ')} repos`}
                  </Button>
                </span>
              </Show>
            </nav>
          </>
        )}
        footer={() => (
          <ConnectMenu
            onConnect={(provider) => props.onConnect(provider)}
            {...(props.onGitHosting ? { onGitHosting: props.onGitHosting } : {})}
          />
        )}
      />
    </div>
  )
}
