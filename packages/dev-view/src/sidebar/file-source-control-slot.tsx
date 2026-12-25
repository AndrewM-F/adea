/*
 * The sidebar's Files / Source control section (its bar, its pane and the Files / Git switch),
 * loaded beside the Dev View entry rather than inside it: the entry and its layout renderer stay
 * within their bundle budget (adea#389).
 */
import type { DevUtilityPane, DevUtilityPreference, Scope } from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import type { SessionTool } from '@adea-ai/types/session-execution-routing'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { FolderTree, GitBranch } from '@lucide/solid'
import { Loading, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js'

import { displayBranch } from '../branch-name'
import { createCurrentSignal } from '../current-signal'
import { onGitButlerState } from '../gitbutler/state-events'
import { cachedGitButlerState } from '../gitbutler/worktree-mode'
import type { FilesExternalOpen, FilesOpenRequest, FilesPane } from '../files/files-pane'
import type { LocationChangesPane, LocationFilesPane } from '../locations/folder-panel'
import type { SourceControlPane } from '../source-control/source-control-pane'
import type { ReviewSessionCandidate } from '../source-control/review-notes-model'
import { resolveWorktreeContext } from '../files/worktree-context'
import { locationFolderLabel } from '../locations/location-label'
import type { DevRuntimeService } from '../platform'
import { tildePath } from '../source-control-app/model/local-clones'
import { utilityPaneById } from '../utility-preferences'
import type { DevNavLocationTarget } from './dev-nav-model'
import type { FilesSectionBar } from './files-section-bar'

/**
 * Truthful per-pane provider state: real panes mount where a provider
 * contract exists (browser/devices); panes whose UI surface is owned by
 * another slice name their exact state — never a generic placeholder.
 */
function PaneProviderState(props: {
  title: string
  state?: { granted: boolean; reason?: string }
}) {
  return (
    <div class="dev-pane-state">
      <p class="dev-pane-state__line">
        <Show
          when={props.state}
          fallback={`${props.title} is available once this device’s runtime is running.`}
        >
          <Show
            when={props.state!.granted}
            fallback={`${props.title} is not available on this device.`}
          >
            {`${props.title} is connected.`}
          </Show>
        </Show>
      </p>
    </div>
  )
}

/** A session tool its context cannot run now, by its label (adea#338), with its one action. */
function SessionToolState(props: {
  label: string
  action?: Readonly<{ label: string; run: () => void }> | undefined
}) {
  return (
    <div class="dev-pane-state" data-session-tool-state="">
      <p class="dev-pane-state__line">{props.label}</p>
      <Show when={props.action}>
        {(action) => (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-session-tool-action=""
            onClick={() => action().run()}
          >
            {action().label}
          </Button>
        )}
      </Show>
    </div>
  )
}

/** What the entry lends the Files / Source control section (see `parts`). */
export type FileSourceControlParts = Readonly<{
  Bar: typeof FilesSectionBar
  FilesPane: typeof FilesPane
  SourceControlPane: typeof SourceControlPane
  LocationFilesPane: typeof LocationFilesPane
  LocationChangesPane: typeof LocationChangesPane
}>

export function FileSourceControlSlot(props: {
  panes: readonly DevUtilityPreference[]
  visiblePane: DevUtilityPreference | undefined
  runtime: DevRuntimeService
  manageFileEntries?: boolean
  splitEditor?: boolean
  indexOnly?: boolean
  allowStagedCommit?: boolean
  stageFiles?: boolean
  changeGuestIndex?: Parameters<typeof SourceControlPane>[0]['changeGuestIndex']
  runtimeSessionId: string | undefined
  /**
   * A project is selected: with no worktree known for it, the panes show none rather than another
   * project's.
   */
  projectSelected?: boolean
  /**
   * The selected session's own worktree, so the Files and Source Control
   * panes act on the worktree the session belongs to rather than the first
   * ready one on the node.
   */
  sessionWorktreeId: string | undefined
  /**
   * An approved folder on an SSH machine, when one is selected: Files and Source Control then show
   * that folder, read only, instead of the session's worktree.
   */
  location: DevNavLocationTarget | undefined
  scope: Scope | undefined
  /**
   * Why the selected session cannot run a tool now (offline, starting, a sandbox before its
   * provider), as its label; undefined when it can or no session is selected. The pane shows the
   * label instead of reading any other folder.
   */
  sessionToolLabel?: (tool: SessionTool) => string | undefined
  /** What the person can do about that label (Restart a stopped sandbox), when anything. */
  sessionToolAction?: () => Readonly<{ label: string; run: () => void }> | undefined
  /**
   * A Sandbox session's working folder in its guest, once ready: the bar names it, and nothing
   * reads the host checkout the session started from.
   */
  guestPath?: string | undefined
  /**
   * A Sandbox session whose guest has not answered yet: Files and Source control show loading,
   * and the bar names nothing, until it does (never the host folder, #336 Q08).
   */
  guestPending?: boolean
  /**
   * The open editor file's relative path, when it belongs to the session's
   * worktree — the Files tree marks that row as selected.
   */
  openPath: string | undefined
  /** The focused terminal's folder in the worktree: the Files tree reveals it after a `cd`. */
  followFolder: string | undefined
  externalOpen: FilesExternalOpen | undefined
  capabilityOf(pane: DevUtilityPane): { granted: boolean; reason?: string } | undefined
  onShow(pane: DevUtilityPane): void
  onOpenFile?(file: FilesOpenRequest): void
  onRenamed?(rename: Readonly<{ worktreeId: string; from: string; to: string }>): void
  /** Minimizes the section to its bar at the sidebar's foot. */
  onCollapse(): void
  /**
   * The section's bar and lazy panes, from the entry: the entry also shows the bar minimized, and
   * the panes' chunk lists stay with it rather than repeated in this chunk (adea#389).
   */
  parts: FileSourceControlParts
  /** Files opened recently in the session's worktree, newest first. */
  recentPaths?: readonly string[]
  registerQuickOpen?(open: () => void): () => void
  onAddToAgent?(relativePath: string): boolean
  /** The sessions a Source Control review may be sent to (#395). */
  reviewSessions?: readonly ReviewSessionCandidate[]
  /** Opens a session the Source Control diff attributes lines to (#405). */
  onOpenSession?(runtimeSessionId: string): void
}) {
  const visibleItem = () =>
    props.visiblePane ? utilityPaneById.get(props.visiblePane.pane) : undefined
  // Memos, so a width change (a new preference object per resize step) never re-creates the pane.
  const runtimeReady = createMemo(() => props.runtime.state().status === 'ready')
  const shownPane = createMemo(() => props.visiblePane?.pane)
  // The pane body reads only these memos. Reading the props themselves tracked the signals behind
  // them: a Sandbox session's context is read again every 10 seconds (each read a new object), and
  // `guestPending` reads it, so every read built a new Files pane and the tree reloaded.
  const guestWaiting = createMemo(() => props.guestPending === true)
  const location = createMemo(() => props.location)
  const paneScope = createMemo(() => props.scope, {
    equals: (previous, next) => previous === next || sameScope(previous, next),
  })
  const isFileSourceControlSlot = () =>
    props.panes.some((item) => item.pane === 'files') &&
    props.panes.some((item) => item.pane === 'source_control')
  // The section bar names what the shown pane acts on: Git names the branch, Files names the
  // workspace folder; an approved SSH folder names itself.
  const [branch, setBranch] = createCurrentSignal<string>()
  const [root, setRoot] = createCurrentSignal<string>()
  // The branch Git's own status names. The worktree record above keeps the one it was added with,
  // so after a checkout in a terminal the bar named a branch nothing was committed to.
  const [gitBranch, setGitBranch] = createSignal<{ worktreeId: string; label: string }>()
  let branchRead = 0
  // Memos, so the panes stay mounted while a context resolves: only a new label swaps them.
  const filesLabel = createMemo(() => props.sessionToolLabel?.('files_read'))
  const sourceControlLabel = createMemo(() => props.sessionToolLabel?.('source_control'))
  // A selected session's tools act on its own worktree only, and a selected project's on its own
  // checkout only: none known is nothing to show.
  const sessionScoped = () => props.runtimeSessionId !== undefined || props.projectSelected === true
  createEffect(
    () =>
      [
        props.scope,
        props.sessionWorktreeId,
        runtimeReady(),
        sessionScoped(),
        props.guestPending === true,
      ] as const,
    ([scope, worktreeId, ready, scoped, guestPending]) => {
      const read = ++branchRead
      setBranch(undefined)
      setRoot(undefined)
      if (!scope || !ready || guestPending || (scoped && worktreeId === undefined)) return
      if (untrack(() => props.guestPath) !== undefined) return
      void resolveWorktreeContext(props.runtime, scope, worktreeId)
        .then((context) => {
          // The worktree read names the full ref; the bar names the branch as a person reads it.
          const ref = context?.branchLabel
          if (read !== branchRead) return
          setBranch(ref === undefined ? undefined : displayBranch(ref))
          setRoot(
            context?.canonicalRoot === undefined ? undefined : tildePath(context.canonicalRoot)
          )
        })
        .catch(() => undefined)
    }
  )
  // With worktrees off, a session's first prompt puts it on its own GitButler branch
  // (`adea/<slug>`) after the worktree was read: the bar names that branch, not the checkout's.
  const [sessionBranches, setSessionBranches] = createSignal(
    untrack(() => cachedGitButlerState(props.scope)?.sessionBranches)
  )
  onCleanup(onGitButlerState((state) => setSessionBranches(state.sessionBranches)))
  const sessionBranch = () => {
    const id = props.runtimeSessionId
    return id === undefined
      ? undefined
      : sessionBranches()?.find((entry) => entry.sessionId === id)?.branch
  }
  const barLabel = () => {
    const folder = props.location
    if (folder) return locationFolderLabel(folder)
    if (props.guestPath !== undefined) return shownPane() === 'files' ? props.guestPath : undefined
    if (props.guestPending) return undefined
    const read = gitBranch()
    const current =
      read && (props.sessionWorktreeId ?? read.worktreeId) === read.worktreeId
        ? displayBranch(read.label)
        : branch()
    const shownBranch = sessionBranch() ?? current
    return shownPane() === 'files' ? (root() ?? shownBranch) : shownBranch
  }
  const barIcon = () => (props.location || shownPane() === 'files' ? 'folder' : 'branch')
  const paneBody = (pane: DevUtilityPane) => {
    const folder = location()
    const scope = paneScope()
    if (runtimeReady() && folder && scope && (pane === 'files' || pane === 'source_control')) {
      const label = locationFolderLabel(folder)
      return (
        <Loading fallback={<LoadingBar label="Loading" />}>
          <Show
            when={pane === 'files'}
            fallback={
              <props.parts.LocationChangesPane
                runtime={props.runtime}
                scope={scope}
                rootId={folder.root.id}
                label={label}
              />
            }
          >
            <props.parts.LocationFilesPane
              runtime={props.runtime}
              scope={scope}
              rootId={folder.root.id}
              label={label}
            />
          </Show>
        </Loading>
      )
    }
    const label = pane === 'files' ? filesLabel() : sourceControlLabel()
    if (runtimeReady() && label !== undefined && (pane === 'files' || pane === 'source_control'))
      return <SessionToolState label={label} action={props.sessionToolAction?.()} />
    // A Sandbox session's guest has not answered: nothing is read from the host meanwhile.
    if (guestWaiting() && (pane === 'files' || pane === 'source_control'))
      return <LoadingBar label="Loading" />
    if (pane === 'files') {
      return runtimeReady() ? (
        <props.parts.FilesPane
          runtime={props.runtime}
          manageEntries={props.manageFileEntries}
          splitEditor={props.splitEditor}
          sessionScoped={sessionScoped()}
          projectWithoutCheckout={
            props.projectSelected === true &&
            props.runtimeSessionId === undefined &&
            props.sessionWorktreeId === undefined
          }
          worktreeId={props.sessionWorktreeId}
          openPath={props.openPath}
          followFolder={props.followFolder}
          externalOpen={props.externalOpen}
          onOpenFile={props.onOpenFile}
          onRenamed={props.onRenamed}
          recentPaths={props.recentPaths}
          registerQuickOpen={props.registerQuickOpen}
          onAddToAgent={props.onAddToAgent}
        />
      ) : (
        <PaneProviderState title="Files" state={props.capabilityOf(pane)} />
      )
    }
    if (pane === 'source_control') {
      return runtimeReady() ? (
        <props.parts.SourceControlPane
          runtime={props.runtime}
          runtimeSessionId={props.runtimeSessionId}
          sessionScoped={sessionScoped()}
          worktreeId={props.sessionWorktreeId}
          branchLine={false}
          onBranch={(worktreeId, name) => setGitBranch({ worktreeId, label: name })}
          indexOnly={props.indexOnly}
          allowStagedCommit={props.allowStagedCommit}
          stageFiles={props.stageFiles}
          reviewSessions={props.reviewSessions}
          onOpenSession={props.onOpenSession}
          changeGuestIndex={props.changeGuestIndex}
        />
      ) : (
        <PaneProviderState title="Source control" state={props.capabilityOf(pane)} />
      )
    }
    return (
      <PaneProviderState
        title={utilityPaneById.get(pane)!.title}
        state={props.capabilityOf(pane)}
      />
    )
  }
  // Files / Source control sits under Projects in the sidebar, with the switch along its foot. The
  // sidebar's divider sizes it; the bar along its head minimizes it to the sidebar's foot.
  // A named group, not a landmark: the pane inside is the region of the same name, and two of them
  // read alike in a screen reader's landmark list.
  return (
    <div
      role="group"
      id="dev-utility-panel-left"
      aria-label={visibleItem()?.title ?? 'Files'}
      class="dev-sidebar-files"
    >
      <props.parts.Bar
        expanded
        label={barLabel()}
        icon={barIcon()}
        onToggle={() => props.onCollapse()}
      />
      {/* Positioned, so a pane's loading bar runs along the top of the pane's own area. */}
      <div class="dev-utility-panel__content relative">
        <Loading fallback={<LoadingBar label="Loading pane" />}>{paneBody(shownPane()!)}</Loading>
      </div>
      <div class="dev-sidebar-files__switch">
        <Show
          when={isFileSourceControlSlot()}
          fallback={
            <Heading as="h2" size="subsection" data-utility-panel-title="">
              {visibleItem()?.title}
            </Heading>
          }
        >
          <div class="dev-utility__selector" role="group" aria-label="Files and Source Control">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              class="min-w-0 flex-1"
              aria-label="Files"
              aria-pressed={props.visiblePane?.pane === 'files' ? 'true' : 'false'}
              onClick={() => props.onShow('files')}
            >
              <FolderTree aria-hidden="true" />
              <span class="dev-utility__selector-label">Files</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              class="min-w-0 flex-1"
              aria-label="Git (source control)"
              title="Git (source control)"
              aria-pressed={props.visiblePane?.pane === 'source_control' ? 'true' : 'false'}
              onClick={() => props.onShow('source_control')}
            >
              <GitBranch aria-hidden="true" />
              {/* "Git" fits the narrowest sidebar; the accessible name says both. */}
              <span class="dev-utility__selector-label">Git</span>
            </Button>
          </div>
        </Show>
      </div>
    </div>
  )
}
