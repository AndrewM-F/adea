/*
 * Source Control pane (#399): local branch/status read model, stage/unstage,
 * explicit discard behind a confirmation dialog, a CAS local commit with
 * a validated message, fetch, paged history, and a bounded plain-text diff
 * fallback. The layout (a commit box over one Changes list with a stage box per
 * row and one for the list, hover Discard, list keys) is adapted from Terax's
 * source control panel; see NOTICE. The remote section (#423) layers GitHub push, draft-PR creation,
 * PR/check state, and update-branch — every mutation through its plan/commit
 * pair, all provider text rendered as untrusted bounded plain text.
 */
import { browserStorage } from '@adea-ai/state/persisted-storage'
import type {
  DiffHunk,
  GitStatus,
  GitHubCheck,
  GitHubPullRequest,
  GitHubRepository,
  Scope,
} from '@adea-ai/types/dev-runtime'
import type { SandboxGitIndexInput } from '@adea-ai/types/sandbox-guest-operations'
import { chordCaps, matchShortcut } from '../shortcuts'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { createNoticeToast, notify, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import {
  ArrowUp,
  Check,
  ChevronRight,
  CloudUpload,
  Copy,
  Download,
  Ellipsis,
  FileDiff,
  GitPullRequestCreate,
  MessageSquarePlus,
  Minus,
  Plus,
  RefreshCw,
  Undo2,
  X,
} from '@lucide/solid'
import {
  For,
  Loading,
  Show,
  createEffect,
  createMemo,
  createProjection,
  createSignal,
  lazy,
  onCleanup,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { focusWasDropped } from '../focus-return'

import { isMacPlatform } from '../keyboard'

import type { DevRuntimeService } from '../platform'
import { createDebouncedRefresh, createLatest } from '../polling'
import { createChangeWindow } from './change-window'
import {
  branchLabel,
  keepStatusEntries,
  changeEntries,
  changeLabel,
  commitHint,
  listCheckState,
  moveChangeFocus,
  sentenceCase,
  type ChangeEntry,
} from './source-control-model'
import {
  aheadBehindLabel,
  checkStateLabel,
  checksLabel,
  describeError,
  isRemoteElsewhere,
  pullRequestStateLabel,
  remoteWords,
  reviewDecisionLabel,
  summarizeChecks,
  truncateUntrusted,
  type CheckSummary,
  type RemoteProvider,
} from './remote-model'
import {
  createDiffRenderModel,
  type DiffRenderModel,
  type DiffRenderOutcome,
} from './diff-render-model'
import {
  diffKeyAction,
  firstDiffPosition,
  moveDiffFocus,
  type DiffMove,
  type DiffPosition,
} from './diff-navigation'
import {
  cacheStatus,
  emptyStatusCache,
  invalidateStatus,
  refenceStatusCache,
  type StatusCacheSnapshot,
} from '../files/status-cache'
import { executeOperation, type WorktreeContext } from '../files/worktree-context'
import {
  acknowledgeNotes,
  addNote,
  anchorFile,
  anchorLines,
  composeReview,
  editNote,
  effectiveAnchor,
  liveReviewTargets,
  loadReviewNotes,
  numberHunkLines,
  rangeOfLines,
  removeNote,
  replaceAnchor,
  resolveReviewTarget,
  revalidateNote,
  reviewNotesStorageKey,
  saveReviewNotes,
  type ComposedReview,
  type NumberedDiffLine,
  type ReviewDiffSnapshot,
  type ReviewNote,
  type ReviewNoteState,
  type ReviewSessionCandidate,
  type ReviewTarget,
} from './review-notes-model'
import type { AgentEvidence, AttributionFilter, LineAttribution } from './attribution-model'
import {
  AttributionBar,
  ReviewDiffLine,
  ReviewNoteCard,
  ReviewNoteComposer,
  ReviewTray,
} from './review-notes'
import { createWorktreePaneContext } from '../files/worktree-pane-context'
import '../files/files-pane.css'
import { FileTypeIcon } from '../file-icons/file-icon'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { VirtualWindow } from '@adea-ai/ui/components/layout/virtual-window'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@adea-ai/ui/components/ui/context-menu'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'

export type SourceControlPaneProps = Readonly<{
  runtime: DevRuntimeService
  runtimeSessionId?: string
  /**
   * The selected session's worktree, honoured over "the first ready worktree
   * on the node" so commits and staging land in the worktree the session
   * belongs to. `runtimeSessionId` above identifies the session; this is the
   * worktree it resolved to.
   */
  worktreeId?: string
  /**
   * The pane's own branch line with Fetch and Refresh. The Dev sidebar's Files section names the
   * branch in its bar and the Changes header carries the actions, so it turns the line off.
   */
  branchLine?: boolean
  /** Paired checkouts support diff, history and whole-file index operations. */
  indexOnly?: boolean
  /** A paired checkout can commit staged files without exposing local-only actions. */
  allowStagedCommit?: boolean
  /** Some environments expose Git inspection but cannot mutate the index. */
  stageFiles?: boolean
  /**
   * The sessions a review of this worktree's diff may go to (#395): the pane
   * keeps those bound to its worktree that can still take a follow-up. One is
   * the owner by identity; with several, the person chooses.
   */
  reviewSessions?: readonly ReviewSessionCandidate[]
  /** Opens a session the diff attributes lines to (#405). */
  onOpenSession?(runtimeSessionId: string): void
  changeGuestIndex?: (input: SandboxGitIndexInput) => Promise<void>
}>

/** Coalesces a burst of `git.statusInvalidated` pushes into one status read. */
const PUSH_INVALIDATION_DEBOUNCE_MS = 150

type GitStatusReply = GitStatus

const ReviewSendDialog = lazy(() =>
  import('./review-send-dialog').then((module) => ({ default: module.ReviewSendDialog }))
)

/** Where the note composer is open: a run of one hunk's lines (by index in the
 *  flat diff page and line indexes within the hunk), or the whole file. */
type ReviewComposerAt =
  | Readonly<{ kind: 'lines'; hunk: number; from: number; to: number }>
  | Readonly<{ kind: 'file'; path: string }>

/** A DOM text selection inside the diff, as hunk-local line indexes. */
type DiffSelection = Readonly<{ hunk: number; from: number; to: number }>

/** The `[data-review-line]` element a selection boundary sits in. */
function reviewLineOf(node: Node | null): { hunk: number; line: number } | undefined {
  const element = node instanceof Element ? node : node?.parentElement
  const line = element?.closest<HTMLElement>('[data-review-line]')?.dataset.reviewLine
  if (!line) return undefined
  const [hunk, index] = line.split(':').map(Number)
  return Number.isSafeInteger(hunk) && Number.isSafeInteger(index)
    ? { hunk: hunk!, line: index! }
    : undefined
}

/** Map key for a hunk's anchored bar button: group and hunk indexes. */
function hunkButtonKey(position: DiffPosition): string {
  return `${position.group}:${position.hunk}`
}

export function SourceControlPane(props: SourceControlPaneProps): JSX.Element {
  const scope = () => props.runtime.preferenceScope?.()
  // The status cache follows the watcher lane's honesty contract (#399
  // residue): invalidation and failed refreshes turn it UNDEFINED — never a
  // stale listing labeled fresh — and only a successful dispatch through the
  // capability-checked gate repopulates it.
  const [statusCache, setStatusCache] = createSignal<StatusCacheSnapshot<GitStatusReply>>(
    emptyStatusCache(0)
  )
  const status = (): GitStatusReply | undefined => statusCache().value
  const [history, setHistory] = createSignal<readonly HistoryCommit[]>([])
  // Relative times are read against the moment the page loaded, so they never tick mid-read.
  const [historyNow, setHistoryNow] = createSignal(Date.now())
  const [message, setMessage] = createSignal('')
  const [notice, setNotice] = createSignal<string | undefined>()
  createNoticeToast(
    () => {
      const shown = notice()
      return shown ? sentenceCase(shown) : undefined
    },
    { key: 'source-control' }
  )
  // The row whose Discard is waiting on the confirmation dialog.
  const [discardTarget, setDiscardTarget] = createSignal<ChangeEntry | undefined>()
  // The action in flight ("commit", "fetch", "refresh", "stage"): its control shows as busy and
  // the list's stage boxes wait, so two index writes never interleave.
  const [busy, setBusy] = createSignal<string | undefined>()
  const [sections, setSections] = createSignal({
    changes: true,
    review: true,
    remote: true,
    history: true,
  })
  // The fetched diff page stays structural so each hunk can carry its own
  // stage/unstage affordance (#399 residue); the page's grouping and line
  // rendering run OFF the main thread through the diff render worker (#677),
  // with the typed main-thread fallback answering when the worker cannot.
  const [diffHunks, setDiffHunks] = createSignal<readonly DiffHunk[]>([])
  const [diffRendered, setDiffRendered] = createSignal<DiffRenderOutcome | undefined>()
  // Keyboard diff navigation (#677): focus is anchored on the hunk bar
  // buttons themselves (no focus-managed layout element); j/k/n/p move real
  // DOM focus between the buttons and the visual highlight follows.
  const [diffFocus, setDiffFocus] = createSignal<DiffPosition | undefined>()
  // A j/k move updates the two hunks it leaves and enters, not every hunk.
  let focusedHunkKey: string | undefined
  const focusedHunks = createProjection<Record<string, true>>((draft) => {
    const focus = diffFocus()
    const key = focus ? `${focus.group}:${focus.hunk}` : undefined
    if (focusedHunkKey !== undefined && focusedHunkKey !== key) delete draft[focusedHunkKey]
    if (key !== undefined) draft[key] = true
    focusedHunkKey = key
  }, {})
  const isFocusedHunk = (key: string) => focusedHunks[key] === true
  const hunkButtons = new Map<string, HTMLButtonElement>()
  onCleanup(() => hunkButtons.clear())
  function moveKeyboardFocus(move: DiffMove): void {
    const files = diffRendered()?.files
    const current = diffFocus()
    if (!files || !current || files.length === 0) return
    const next = moveDiffFocus(files, current, move)
    if (next === current) return
    setDiffFocus(next)
    hunkButtons.get(hunkButtonKey(next))?.focus()
  }
  const [diffTarget, setDiffTarget] = createSignal<string | undefined>()
  const [diffMode, setDiffMode] = createSignal<'worktree' | 'staged'>('worktree')
  const diffRender = createLatest()
  const diffRenderer: DiffRenderModel = createDiffRenderModel()
  onCleanup(() => diffRenderer.dispose())

  // Review notes (#395): drafts are per worktree, kept in this device's
  // storage so a reload or a session switch never loses them, and checked
  // against the whole working-tree and staged diffs whenever status moves.
  const [notes, setNotesSignal] = createSignal<readonly ReviewNote[]>([])
  const [notesKey, setNotesKey] = createSignal<string | undefined>()
  const [reviewDiff, setReviewDiff] = createSignal<ReviewDiffSnapshot>({})
  const [composer, setComposer] = createSignal<ReviewComposerAt | undefined>()
  const [diffSelection, setDiffSelection] = createSignal<DiffSelection | undefined>()
  const [chosenTarget, setChosenTarget] = createSignal<ReviewTarget | undefined>()
  const [reviewSending, setReviewSending] = createSignal(false)
  const [reviewNotice, setReviewNotice] = createSignal<string | undefined>()
  createNoticeToast(reviewNotice, { key: 'source-control-review', tone: 'info' })
  const [reviewDialog, setReviewDialog] = createSignal<
    Readonly<{ target: ReviewTarget; composed: ComposedReview }> | undefined
  >()
  const reviewDiffRead = createLatest()
  let diffElement: HTMLDivElement | undefined
  let paneElement: HTMLElement | undefined

  // Line attribution (#405): the open diff's added lines, keyed `hunk:line`,
  // marked only from recorded evidence; everything else is unknown.
  const [attribution, setAttribution] = createSignal<ReadonlyMap<string, LineAttribution>>(
    new Map()
  )
  const [attributionFilter, setAttributionFilter] = createSignal<AttributionFilter>('all')
  const [attributionPartial, setAttributionPartial] = createSignal(false)
  const attributionRead = createLatest()
  /** Agent evidence of this worktree's sessions, re-read at most every 15 seconds. */
  let agentEvidence:
    | { key: string; at: number; evidence: readonly AgentEvidence[]; partial: boolean }
    | undefined

  // A save from Adea's editor records its evidence after the file write, so a diff read in
  // between is attributed again once the evidence lands.
  let stopFollowingEvidence: (() => void) | undefined
  onCleanup(() => stopFollowingEvidence?.())
  function followHumanEvidence(model: typeof import('./attribution-model')): void {
    if (stopFollowingEvidence) return
    stopFollowingEvidence = model.onHumanEvidence((key) => {
      const context = worktree()
      const activeScope = scope()
      if (!context || !activeScope) return
      if (key !== model.humanLedgerKey(activeScope, context.worktreeId)) return
      const hunks = diffHunks()
      if (hunks.length > 0) void refreshAttribution(hunks)
    })
  }

  async function refreshAttribution(hunks: readonly DiffHunk[]): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    const isLatest = attributionRead.begin()
    const sessions = (props.reviewSessions ?? [])
      .filter(
        (session) =>
          session.worktreeId === context.worktreeId &&
          session.state !== 'archived' &&
          Number.isSafeInteger(session.generation) &&
          (session.generation ?? 0) >= 1
      )
      .map((session) => ({ runtimeSessionId: session.id, generation: session.generation! }))
    const key = `${context.worktreeId}\u0000${sessions
      .map((session) => `${session.runtimeSessionId}:${session.generation}`)
      .join(',')}`
    const [model, loader] = await Promise.all([
      import('./attribution-model'),
      import('./attribution-evidence'),
    ])
    followHumanEvidence(model)
    if (!agentEvidence || agentEvidence.key !== key || Date.now() - agentEvidence.at > 15_000) {
      const read =
        sessions.length === 0
          ? { evidence: [], partial: false }
          : await loader.loadAgentEvidence({ service: props.runtime, scope: activeScope, sessions })
      agentEvidence = { key, at: Date.now(), ...read }
    }
    const human = model.loadHumanEvidence(
      browserStorage(),
      model.humanLedgerKey(activeScope, context.worktreeId),
      new Date()
    )
    const marks = new Map<string, LineAttribution>()
    for (const [index, hunk] of hunks.entries()) {
      const paths = [hunk.path.relativePath, ...(hunk.oldPath ? [hunk.oldPath.relativePath] : [])]
      for (const [at, line] of hunk.lines.entries()) {
        if (line.kind !== 'add') continue
        marks.set(
          `${index}:${at}`,
          model.attributeLine({
            text: line.text,
            digest: await model.lineDigest(line.text),
            paths,
            agent: agentEvidence.evidence,
            human,
          })
        )
      }
    }
    if (!isLatest() || !sameWorktree(context)) return
    setAttribution(marks)
    setAttributionPartial(agentEvidence.partial)
  }

  /** Whether a hunk has a line the provenance filter keeps. */
  const hunkShown = (index: number): boolean => {
    const filter = attributionFilter()
    if (filter === 'all') return true
    const hunk = diffHunks()[index]
    if (!hunk) return false
    return hunk.lines.some(
      (line, at) =>
        line.kind === 'add' && (attribution().get(`${index}:${at}`)?.kind ?? 'unknown') === filter
    )
  }
  /** The sessions the open diff attributes lines to, with their line counts. */
  const attributedSessions = createMemo(() => {
    const counts = new Map<string, number>()
    for (const mark of attribution().values())
      if (mark.kind === 'agent')
        for (const id of mark.sessions) counts.set(id, (counts.get(id) ?? 0) + 1)
    return [...counts.entries()].map(([id, lines]) => ({
      id,
      lines,
      title: props.reviewSessions?.find((session) => session.id === id)?.title ?? 'A session',
    }))
  })
  const sessionTitle = (id: string) =>
    props.reviewSessions?.find((session) => session.id === id)?.title

  /** Every draft change is written through to storage straight away. */
  function setNotes(next: readonly ReviewNote[]): void {
    setNotesSignal(next)
    const key = notesKey()
    if (key && !saveReviewNotes(browserStorage(), key, next))
      setReviewNotice('Notes could not be saved on this device; they last until the pane closes.')
  }
  const reviewStates = createMemo(() => {
    const snapshot = reviewDiff()
    const states = new Map<string, ReviewNoteState>()
    for (const note of notes()) states.set(note.id, revalidateNote(note, snapshot))
    return states as ReadonlyMap<string, ReviewNoteState>
  })

  /** Reads both whole diffs so every note can be checked, not only the open file's. */
  async function refreshReviewDiff(force = false): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope || (!force && notes().length === 0)) return
    const isLatest = reviewDiffRead.begin()
    try {
      const [working, staged] = await Promise.all(
        (['worktree', 'staged'] as const).map((mode) =>
          exec<{ items: readonly DiffHunk[]; nextCursor?: string }>(
            context,
            activeScope,
            'dev.git.diff',
            { worktreeId: context.worktreeId, mode, limit: 2000 }
          )
        )
      )
      if (!isLatest() || !sameWorktree(context)) return
      setReviewDiff({
        worktree: working!.items,
        staged: staged!.items,
        partial: {
          worktree: working!.nextCursor !== undefined,
          staged: staged!.nextCursor !== undefined,
        },
      })
    } catch {
      // Unread diffs leave every note unchecked: nothing is sent, nothing is moved.
      if (isLatest() && sameWorktree(context)) setReviewDiff({})
    }
  }

  function loadNotesFor(context: WorktreeContext): void {
    const activeScope = scope()
    const key = activeScope ? reviewNotesStorageKey(activeScope, context.worktreeId) : undefined
    setNotesKey(key)
    setNotesSignal(key ? loadReviewNotes(browserStorage(), key, new Date()) : [])
  }

  /** The numbered lines of one hunk of the open diff page. */
  const numberedHunk = (index: number): readonly NumberedDiffLine[] => {
    const hunk = diffHunks()[index]
    return hunk ? numberHunkLines(hunk) : []
  }

  function revisionNow() {
    const current = status()
    return {
      ...(current?.headSha ? { headSha: current.headSha } : {}),
      ...(current?.indexSha ? { indexSha: current.indexSha } : {}),
    }
  }

  /** Opens the composer on the selected lines of a hunk, else on its changed lines. */
  function composeOnHunk(index: number): void {
    const lines = numberedHunk(index)
    if (lines.length === 0) return
    const selected = diffSelection()
    if (selected && selected.hunk === index) {
      setComposer({ kind: 'lines', hunk: index, from: selected.from, to: selected.to })
    } else {
      const changed = lines.flatMap((line, at) => (line.kind === 'context' ? [] : [at]))
      setComposer({
        kind: 'lines',
        hunk: index,
        from: changed[0] ?? 0,
        to: changed[changed.length - 1] ?? lines.length - 1,
      })
    }
    document.getSelection()?.removeAllRanges()
    setDiffSelection(undefined)
  }

  /** Narrows the open composer by side line numbers (the keyboard path). */
  function narrowComposer(start: number, end: number): void {
    const at = composer()
    if (at?.kind !== 'lines') return
    const lines = numberedHunk(at.hunk)
    const range = rangeOfLines(lines.slice(at.from, at.to + 1))
    if (!range) return
    const side = (line: NumberedDiffLine) => (range.side === 'new' ? line.newLine : line.oldLine)
    const low = Math.min(start, end)
    const high = Math.max(start, end)
    const from = lines.findIndex((line) => (side(line) ?? -1) >= low)
    let to = -1
    lines.forEach((line, index) => {
      const number = side(line)
      if (number !== undefined && number <= high) to = index
    })
    if (from < 0 || to < from) return
    setComposer({ kind: 'lines', hunk: at.hunk, from, to })
  }

  /** Closes the composer and goes back to the button that opened it. */
  function closeComposer(): void {
    const at = composer()
    if (!at) return
    const opener = at.kind === 'file' ? 'file' : at.hunk
    paneElement?.querySelector<HTMLElement>(`[data-review-add="${opener}"]`)?.focus()
    setComposer(undefined)
  }

  function addReviewNote(body: string): void {
    const at = composer()
    if (!at || !worktree()) return
    let anchor
    if (at.kind === 'lines') {
      const hunk = diffHunks()[at.hunk]
      if (!hunk) return
      anchor = anchorLines({
        mode: diffMode(),
        hunk,
        lines: numberedHunk(at.hunk).slice(at.from, at.to + 1),
        revision: revisionNow(),
      })
    } else {
      const hunk = diffHunks().find((entry) => entry.path.relativePath === at.path)
      anchor = anchorFile({
        mode: diffMode(),
        path: at.path,
        ...(hunk?.oldPath ? { oldPath: hunk.oldPath.relativePath } : {}),
        revision: revisionNow(),
      })
    }
    if (!anchor) {
      setReviewNotice('A note can cover at most 200 lines.')
      return
    }
    const next = addNote(notes(), {
      id: `note-${crypto.randomUUID()}`,
      body,
      anchor,
      now: new Date(),
    })
    if (!next) {
      setReviewNotice('A review holds at most 50 notes. Send or remove some first.')
      return
    }
    setNotes(next)
    closeComposer()
    setReviewNotice(undefined)
    // The new note is not readable until the write settles, so the read is forced.
    void refreshReviewDiff(true)
  }

  /** Notes drawn under their lines in the open diff, keyed `hunk:line`. */
  const inlineNotes = createMemo(() => {
    const target = diffTarget()
    const placed = new Map<string, ReviewNote[]>()
    const fileNotes: ReviewNote[] = []
    if (!target) return { placed, fileNotes }
    const states = reviewStates()
    const hunks = diffHunks()
    for (const note of notes()) {
      const state = states.get(note.id)
      if (state?.kind === 'stale') continue
      const anchor = effectiveAnchor(note, state)
      if (anchor.path !== target || anchor.mode !== diffMode()) continue
      const range = anchor.range
      if (!range) {
        fileNotes.push(note)
        continue
      }
      hunks.forEach((hunk, index) => {
        if (hunk.path.relativePath !== target) return
        numberHunkLines(hunk).forEach((line, at) => {
          if ((range.side === 'new' ? line.newLine : line.oldLine) !== range.end) return
          const key = `${index}:${at}`
          const bucket = placed.get(key)
          if (bucket) bucket.push(note)
          else placed.set(key, [note])
        })
      })
    }
    return { placed, fileNotes }
  })

  /** Whether a line is in the open composer's range or the current selection. */
  const lineMarked = (hunk: number, line: number): boolean => {
    const at = composer()
    if (at?.kind === 'lines' && at.hunk === hunk && line >= at.from && line <= at.to) return true
    const selected = diffSelection()
    return selected?.hunk === hunk && line >= selected.from && line <= selected.to
  }
  /** The composer, when it opens under this line. */
  const composerAt = (hunk: number, line: number) => {
    const at = composer()
    return at?.kind === 'lines' && at.hunk === hunk && at.to === line ? at : undefined
  }

  // A text selection inside the diff names the lines a new note covers.
  const onSelectionChange = () => {
    const selection = document.getSelection()
    if (!selection || !diffElement || selection.rangeCount === 0) return
    if (!diffElement.contains(selection.anchorNode) || !diffElement.contains(selection.focusNode))
      return
    if (selection.isCollapsed) {
      setDiffSelection(undefined)
      return
    }
    const start = reviewLineOf(selection.anchorNode)
    const end = reviewLineOf(selection.focusNode)
    if (!start || !end || start.hunk !== end.hunk) {
      setDiffSelection(undefined)
      return
    }
    setDiffSelection({
      hunk: start.hunk,
      from: Math.min(start.line, end.line),
      to: Math.max(start.line, end.line),
    })
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('selectionchange', onSelectionChange)
    onCleanup(() => document.removeEventListener('selectionchange', onSelectionChange))
  }

  async function openReviewDialog(): Promise<void> {
    const resolution = reviewResolution()
    if (resolution.kind !== 'resolved') return
    await refreshReviewDiff()
    const current = status()
    const composed = composeReview({
      notes: notes(),
      states: reviewStates(),
      ...(current?.headRef ? { branch: current.headRef } : {}),
      ...(current?.headSha ? { headSha: current.headSha } : {}),
    })
    setReviewDialog({ target: resolution.target, composed })
  }

  /**
   * What a Send review came to, as a toast every time: a retry that ends the same way says so
   * again (the notice signal only toasted a text that changed, so a second attempt said nothing).
   * Only a delivered review is success; anything it did not hand over says why.
   */
  const reviewToast = (tone: 'success' | 'warning' | 'error', text: string) => {
    setReviewNotice(undefined)
    notify(tone, text, { key: 'source-control-review' })
  }

  /** Sends the composed review to the session it was composed for, and only that one. */
  async function sendReviewNow(): Promise<void> {
    const dialog = reviewDialog()
    if (!dialog || reviewSending()) return
    const activeScope = scope()
    const key = notesKey()
    // A Send that cannot start says why, never nothing (omarchy device run, Dec 18).
    if (!dialog.composed.ok) {
      reviewToast('error', 'Review not sent: no note is ready to send.')
      return
    }
    if (!activeScope || !key) {
      reviewToast(
        'error',
        `Review not sent to ${dialog.target.title}: this folder's runtime is not connected.`
      )
      return
    }
    const resolution = reviewResolution()
    if (
      resolution.kind !== 'resolved' ||
      resolution.target.runtimeSessionId !== dialog.target.runtimeSessionId ||
      resolution.target.generation !== dialog.target.generation
    ) {
      setReviewDialog(undefined)
      reviewToast('error', 'The session changed before sending. Check the target and send again.')
      return
    }
    const composed = dialog.composed
    setReviewSending(true)
    try {
      const [
        { sendReview, reviewOutcomeText, REVIEW_SEND_TIMEOUT_MS },
        { createFollowUpQueuePort },
      ] = await Promise.all([import('./review-send'), import('../chat/model/follow-ups')])
      const id = crypto.randomUUID()
      const outcome = await sendReview({
        port: createFollowUpQueuePort(props.runtime, activeScope),
        identity: {
          runtimeSessionId: dialog.target.runtimeSessionId,
          generation: dialog.target.generation,
        },
        text: composed.text,
        messageId: `review-${id}`,
        idempotencyKey: `review-${id}`,
        timeoutMs: REVIEW_SEND_TIMEOUT_MS,
      })
      if (outcome.kind !== 'failed') {
        // Only the acknowledged revisions clear; the draft may have moved on
        // (new notes, edits) or the pane may now show another worktree.
        if (notesKey() === key) setNotes(acknowledgeNotes(notes(), composed.sent))
        else
          saveReviewNotes(
            browserStorage(),
            key,
            acknowledgeNotes(loadReviewNotes(browserStorage(), key, new Date()), composed.sent)
          )
      }
      reviewToast(
        outcome.kind === 'delivered' ? 'success' : outcome.kind === 'queued' ? 'warning' : 'error',
        reviewOutcomeText(outcome, dialog.target.title, composed.sent.length)
      )
      setReviewDialog(undefined)
    } catch (error) {
      reviewToast(
        'error',
        `Review not sent: ${error instanceof Error ? error.message : 'unknown error'}`
      )
    } finally {
      setReviewSending(false)
    }
  }

  // Latest-wins guards: a status or history read that a newer one superseded
  // (a refresh, a burst of push invalidations) publishes nothing, so an older
  // reply never overwrites a newer one or lands on the worktree the person
  // switched away from. Unmount retires them all.
  const statusRead = createLatest()
  const historyRead = createLatest()
  // A burst of `git.statusInvalidated` pushes (a checkout touches many paths)
  // is one status read, held while the window is hidden.
  const scheduleStatusRefresh = createDebouncedRefresh(
    () => refreshStatus(),
    PUSH_INVALIDATION_DEBOUNCE_MS
  )

  // The context follows the selected session's worktree; the pane stays
  // mounted across a session switch and a change first clears what it holds.
  // Status and history are independent reads and run together.
  const { worktree, refresh } = createWorktreePaneContext({
    runtime: props.runtime,
    worktreeId: () => props.worktreeId,
    strict: () => props.runtimeSessionId !== undefined,
    reset: resetForWorktree,
    onInvalidate: scheduleStatusRefresh,
    onError: (reply) => setNotice(describeError(reply)),
    load: async (context) => {
      // A re-resolved context whose generation moved is a re-fence: the old
      // cache dies with its generation before the refresh re-proves state.
      setStatusCache((current) => refenceStatusCache(current, context.generation))
      // Drafts load once per worktree; a re-fence of the same one keeps them.
      if (!notesKey()?.endsWith(`:${encodeURIComponent(context.worktreeId)}`)) loadNotesFor(context)
      await Promise.all([refreshStatus(), loadHistory()])
    },
  })

  // The sessions on this worktree a review can go to; reads the context above.
  const reviewTargets = createMemo(() =>
    liveReviewTargets(props.reviewSessions ?? [], worktree()?.worktreeId)
  )
  const reviewResolution = createMemo(() => resolveReviewTarget(reviewTargets(), chosenTarget()))

  /** Drops everything that belonged to the previous worktree. */
  function resetForWorktree(): void {
    // A status or history read still in flight for the previous worktree must
    // publish nothing: it would land in the cleared pane and, under a shared
    // generation, survive the next worktree's re-fence.
    statusRead.invalidate()
    historyRead.invalidate()
    setStatusCache(emptyStatusCache<GitStatusReply>(0))
    setHistory([])
    setMessage('')
    setNotice(undefined)
    setDiscardTarget(undefined)
    setBusy(undefined)
    diffRender.invalidate()

    setDiffHunks([])
    setDiffRendered(undefined)
    setDiffFocus(undefined)
    setDiffTarget(undefined)
    setDiffMode('worktree')
    hunkButtons.clear()
    // Drafts belong to their worktree and stay in storage; the pane lets go of them.
    reviewDiffRead.invalidate()
    setNotesSignal([])
    setNotesKey(undefined)
    setReviewDiff({})
    setComposer(undefined)
    setDiffSelection(undefined)
    setChosenTarget(undefined)
    setReviewNotice(undefined)
    setReviewDialog(undefined)
    attributionRead.invalidate()
    agentEvidence = undefined
    setAttribution(new Map())
    setAttributionFilter('all')
    setAttributionPartial(false)
  }

  /** Runs one named action at a time; the pane shows it as busy until it settles. */
  async function run(name: string, action: () => Promise<void>): Promise<void> {
    if (busy()) return
    setBusy(name)
    try {
      await action()
    } finally {
      setBusy((current) => (current === name ? undefined : current))
    }
  }

  /** True while the pane is still bound to the worktree a read was issued for. */
  function sameWorktree(context: WorktreeContext): boolean {
    return worktree()?.worktreeId === context.worktreeId
  }

  async function refreshStatus(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    const isLatest = statusRead.begin()
    try {
      const reply = await exec<GitStatusReply>(context, activeScope, 'dev.git.status', {
        worktreeId: context.worktreeId,
        limit: 500,
      })
      if (!isLatest() || !sameWorktree(context)) return
      const place = untrack(() => {
        const path = focusedPath()
        return path === undefined ? -1 : rows().findIndex((row) => row.path === path)
      })
      setStatusCache((current) =>
        cacheStatus(keepStatusEntries(current.value, reply), context.generation)
      )
      // The focused file can leave the list (committed, discarded, reverted): stay in the list.
      if (place >= 0) setTimeout(() => focusWasDropped() && focusChangeRow(place), 0)
      // Status moved: check every draft note against the diffs as they are now.
      void refreshReviewDiff()
    } catch (reply) {
      if (!isLatest() || !sameWorktree(context)) return
      // A failed read publishes nothing: the cache goes undefined (honest
      // miss), never stale-fresh.
      setStatusCache(invalidateStatus)
      setNotice(describeError(reply))
    }
  }

  const exec = <T = unknown,>(
    context: WorktreeContext,
    activeScope: Scope,
    operation: Parameters<typeof executeOperation>[2],
    body: Record<string, unknown>
  ) => executeOperation<T>(props.runtime, activeScope, operation, body, worktreeTarget(context))

  function guestIndexOf(current: GitStatusReply) {
    return {
      worktreeId: current.worktreeId,
      expectedIndexSha: current.indexSha,
      expectedHeadSha: current.headSha ?? 'unborn',
      expectedHeadRef: current.headRef ?? '',
    }
  }

  async function changeStage(action: 'stage' | 'unstage', paths: readonly string[]): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    try {
      if (props.changeGuestIndex) {
        const current = status()
        if (!current || current.worktreeId !== context.worktreeId) return
        await props.changeGuestIndex({ ...guestIndexOf(current), action, paths })
      } else {
        await exec(context, activeScope, action === 'stage' ? 'dev.git.stage' : 'dev.git.unstage', {
          worktreeId: context.worktreeId,
          paths: paths.map(toWorkspacePath(context)),
        })
      }
      await refreshStatus()
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  const stagePaths = (paths: readonly string[]) => changeStage('stage', paths)
  const unstagePaths = (paths: readonly string[]) => changeStage('unstage', paths)

  /** Discards the confirmed row's worktree changes through the plan/commit pair. */
  async function discard(entry: ChangeEntry): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    setNotice(undefined)
    try {
      const plan = await exec<{
        id: string
        digest: string
        blockers: readonly { message: string }[]
      }>(context, activeScope, 'dev.git.discardPlan', {
        worktreeId: context.worktreeId,
        paths: [toWorkspacePath(context)(entry.path)],
      })
      if (plan.blockers.length > 0) {
        setNotice(plan.blockers.map((blocker) => blocker.message).join('; '))
        return
      }
      await exec(context, activeScope, 'dev.git.discardCommit', {
        planId: plan.id,
        planDigest: plan.digest,
      })
      if (diffTarget() === entry.path) closeDiff()
      const place = rows().findIndex((row) => row.path === entry.path)
      await refreshStatus()
      // The dialog gave focus back to a row that is gone now.
      setTimeout(() => focusWasDropped() && focusChangeRow(place), 0)
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  async function commitStaged(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    const current = status()
    if (!context || !activeScope || !current) return
    const trimmed = message().trim()
    if (trimmed.length === 0) {
      setNotice('A commit message is required.')
      return
    }
    try {
      if (props.changeGuestIndex) {
        if (current.worktreeId !== context.worktreeId) return
        await props.changeGuestIndex({
          ...guestIndexOf(current),
          action: 'commit',
          message: trimmed,
        })
      } else {
        await exec(context, activeScope, 'dev.git.commit', {
          worktreeId: context.worktreeId,
          message: trimmed,
          expectedIndexSha: current.indexSha,
          ...(props.indexOnly
            ? {
                expectedHeadSha: current.headSha ?? 'unborn',
                expectedHeadRef: current.headRef ?? '',
              }
            : {}),
        })
      }
      setMessage('')
      setNotice(undefined)
      await Promise.all([refreshStatus(), loadHistory()])
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  /** VS Code's Commit All: stage every change, then commit with the message. */
  async function commitAll(): Promise<void> {
    if (message().trim().length === 0) {
      setNotice('A commit message is required.')
      return
    }
    const unstaged = rows()
      .filter((row) => row.check !== 'checked')
      .map((row) => row.path)
    if (unstaged.length > 0) await stagePaths(unstaged)
    await commitStaged()
  }

  async function fetch(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    try {
      await exec(context, activeScope, 'dev.git.fetch', {
        worktreeId: context.worktreeId,
        remoteName: 'origin',
        prune: true,
      })
      notifySuccess('Fetched origin.', { key: 'source-control-fetch' })
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  async function loadHistory(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    const isLatest = historyRead.begin()
    try {
      const page = await exec<{ items: readonly HistoryCommit[] }>(
        context,
        activeScope,
        'dev.git.history',
        { worktreeId: context.worktreeId, limit: 20 }
      )
      if (!isLatest() || !sameWorktree(context)) return
      setHistoryNow(Date.now())
      setHistory(page.items)
    } catch (reply) {
      if (!isLatest() || !sameWorktree(context)) return
      setNotice(describeError(reply))
    }
  }

  async function showDiff(relativePath: string, mode: 'worktree' | 'staged'): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    if (diffTarget() !== relativePath || diffMode() !== mode) {
      setComposer(undefined)
      setDiffSelection(undefined)
    }
    setDiffTarget(relativePath)
    setDiffMode(mode)
    try {
      const page = await exec<{ items: readonly DiffHunk[] }>(
        context,
        activeScope,
        'dev.git.diff',
        {
          worktreeId: context.worktreeId,
          mode,
          path: toWorkspacePath(context)(relativePath),
          limit: 2000,
        }
      )
      // The pane moved to another worktree while this read was in flight.
      if (worktree() !== context) return
      setDiffHunks(page.items)
      setDiffRendered(undefined)
      setAttribution(new Map())
      void refreshAttribution(page.items)
      const isLatest = diffRender.begin()
      // The heavy grouping/rendering of the page is the worker's job; the
      // pane only states the typed outcome (worker vs main-thread fallback).
      void diffRenderer.render(page.items).then((outcome) => {
        if (!isLatest()) return
        setDiffRendered(outcome)
        setDiffFocus(firstDiffPosition(outcome.files))
        const place = focusHunkAfterRender
        focusHunkAfterRender = undefined
        // The staged hunk took its button along: the hunk now in its place, else Close.
        if (place)
          setTimeout(() => {
            if (!focusWasDropped()) return
            const buttons = [...hunkButtons.values()].filter((button) => button.isConnected)
            const close = paneElement?.querySelector<HTMLElement>('[data-diff-close]')
            ;(buttons[Math.min(place.hunk, buttons.length - 1)] ?? close)?.focus()
          }, 0)
      })
    } catch (reply) {
      if (worktree() !== context) return
      setDiffHunks([])
      setDiffRendered(undefined)
      setDiffFocus(undefined)
      setNotice(describeError(reply))
    }
  }

  /** Where the staged hunk was, so the re-rendered diff can take the focus back there. */
  let focusHunkAfterRender: DiffPosition | undefined

  /** Per-hunk staging (#399 residue): plan/commit a `git apply --cached`
   *  patch over exactly the selected hunk, then re-read status and the open
   *  diff so the pane shows the post-application state. */
  async function stageHunk(
    hunk: DiffHunk,
    direction: 'stage' | 'unstage',
    position: DiffPosition
  ): Promise<void> {
    if (props.indexOnly) return
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    try {
      const plan = await exec<{ id: string; digest: string }>(
        context,
        activeScope,
        'dev.git.hunkStagingPlan',
        {
          worktreeId: context.worktreeId,
          direction,
          hunks: [hunk],
        }
      )
      await exec(context, activeScope, 'dev.git.hunkStagingCommit', {
        planId: plan.id,
        planDigest: plan.digest,
      })
      setNotice(undefined)
      await refreshStatus()
      const target = diffTarget()
      if (target) {
        focusHunkAfterRender = position
        await showDiff(target, direction === 'stage' ? 'worktree' : 'staged')
      }
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  function closeDiff(): void {
    attributionRead.invalidate()
    setAttribution(new Map())
    setAttributionFilter('all')
    setComposer(undefined)
    setDiffSelection(undefined)
    diffRender.invalidate()
    setDiffTarget(undefined)
    setDiffHunks([])
    setDiffRendered(undefined)
    setDiffFocus(undefined)
    hunkButtons.clear()
  }

  // Rows are reconciled by path, so a status re-read (every stage, unstage and watcher push)
  // updates a row in place: the row keeps its DOM node, and with it keyboard focus.
  const rowItems = createProjection<ChangeEntry[]>(
    () => {
      const current = status()
      return current ? [...changeEntries(current)] : []
    },
    [],
    { key: 'path' }
  )
  const rows = (): readonly ChangeEntry[] => rowItems
  const stagedCount = () => rows().filter((row) => row.check !== 'unchecked').length
  const listCheck = () => listCheckState(rows())
  const showsCommit = () => !props.indexOnly || props.allowStagedCommit === true
  const canCommit = () =>
    showsCommit() && stagedCount() > 0 && message().trim().length > 0 && !busy()

  const toggleStage = (row: ChangeEntry) =>
    run('stage', () =>
      row.check === 'checked' ? unstagePaths([row.path]) : stagePaths([row.path])
    )
  const toggleAll = () =>
    run('stage', () =>
      listCheck() === 'checked'
        ? unstagePaths(rows().map((row) => row.path))
        : stagePaths(
            rows()
              .filter((row) => row.check !== 'checked')
              .map((row) => row.path)
          )
    )
  const toggleSection = (section: keyof ReturnType<typeof sections>) =>
    setSections((current) => ({ ...current, [section]: !current[section] }))

  // List keys (adapted from Terax): the arrows walk the rows, S stages or unstages the focused
  // row and D asks to discard it. Enter and Space stay the row button's own (open the diff).
  let list: HTMLUListElement | undefined
  // The row that holds focus, by path: a refresh can move it.
  const [focusedPath, setFocusedPath] = createSignal<string>()
  const changes = createChangeWindow({
    count: () => rows().length,
    pin: () => {
      const path = focusedPath()
      return path === undefined ? -1 : rows().findIndex((row) => row.path === path)
    },
    scroller: '.dev-sc__scroll',
  })
  const mountedRows = createMemo(() => rows().slice(changes.range().start, changes.range().end))
  const rowButtons = () =>
    [...(list?.querySelectorAll<HTMLElement>('[data-sc-row]') ?? [])] as HTMLElement[]
  /** Focuses the changed file at `index`, or the nearest one; with none left, the section's head. */
  function focusChangeRow(index: number): void {
    const row = rows()[Math.min(Math.max(index, 0), rows().length - 1)]
    const button = rowButtons()[mountedRows().findIndex((entry) => entry.path === row?.path)]
    const head = paneElement?.querySelector<HTMLElement>('.dev-sc__section-head button')
    ;(button ?? head)?.focus()
  }
  function onListKeyDown(event: KeyboardEvent): void {
    const listChord =
      matchShortcut(event, 'focus.changes-stage') || matchShortcut(event, 'focus.changes-discard')
    if (!listChord && (event.metaKey || event.ctrlKey || event.altKey)) return
    const buttons = rowButtons()
    const index = buttons.indexOf(event.target as HTMLElement)
    if (index < 0) return
    const row = mountedRows()[index]
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      buttons[moveChangeFocus(buttons.length, index, event.key === 'ArrowDown' ? 1 : -1)]?.focus()
    } else if (props.stageFiles !== false && row && matchShortcut(event, 'focus.changes-stage')) {
      event.preventDefault()
      void toggleStage(row)
    } else if (
      !props.indexOnly &&
      row?.discardable &&
      matchShortcut(event, 'focus.changes-discard')
    ) {
      event.preventDefault()
      setDiscardTarget(row)
    }
  }

  // A plain reactive read: a `<Show>` callback returning a string is evaluated
  // once, so the label kept the first branch after a checkout or a re-read.
  const headerLabel = (): string => {
    const current = status()
    return current ? branchLabel(current) : 'no repository state'
  }
  const hunkDirection = () => (diffMode() === 'staged' ? ('unstage' as const) : ('stage' as const))
  const commitPlaceholder = () => {
    const ref = status()?.headRef
    return ref ? `Message (Enter to commit on "${truncateUntrusted(ref, 60)}")` : 'Commit message'
  }
  const commitShortcut = chordCaps('focus.submit', isMacPlatform() ? '⌘' : 'Ctrl').join(
    isMacPlatform() ? '' : '+'
  )

  const remote = createRemote({
    runtime: props.runtime,
    scope,
    worktree: () => (props.indexOnly ? undefined : worktree()),
    status,
    onRefresh: () => void refresh(),
  })

  return (
    <section class="dev-sc" aria-label="Source control" ref={(element) => (paneElement = element)}>
      {/* The standalone pane names its branch with Fetch and Refresh beside it. Inside the Dev
          sidebar the section bar names the branch and the Changes header carries Refresh (Fetch
          sits in its More actions), so the pane drops this line there. */}
      <Show when={props.branchLine !== false}>
        <div class="dev-sc__header">
          <FileTypeIcon icon="git" class="size-4 shrink-0" />
          <strong class="dev-sc__branch" title={headerLabel()}>
            {headerLabel()}
          </strong>
          <Show when={!props.indexOnly}>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Fetch from origin"
              tooltip="Fetch"
              disabled={busy() === 'fetch'}
              onClick={() => void run('fetch', fetch)}
            >
              <Download aria-hidden="true" />
            </ActionButton>
          </Show>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Refresh status"
            tooltip="Refresh"
            onClick={() => void refresh()}
          >
            <RefreshCw aria-hidden="true" />
          </ActionButton>
        </div>
      </Show>
      <Show when={worktree()} fallback={<p class="dev-empty-state">No worktree ready yet.</p>}>
        <div class="dev-sc__scroll">
          {/* VS Code's Source Control order: the Changes header carries Commit, Create pull
              request, Refresh and More actions; the one-line message and Publish sit inside. */}
          <SectionHead
            label="Changes"
            count={rows().length}
            open={sections().changes}
            onToggle={() => toggleSection('changes')}
          >
            <Show when={showsCommit()}>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Commit"
                data-in-more-actions={props.indexOnly ? undefined : 'commit'}
                tooltip={commitHint(stagedCount(), message().trim().length > 0, commitShortcut)}
                disabled={!canCommit()}
                onClick={() => void run('commit', commitStaged)}
              >
                <Check aria-hidden="true" />
              </ActionButton>
            </Show>
            <Show when={remote.available()}>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={remote.words().createLong}
                tooltip={remote.words().createLong}
                disabled={!remote.canCreate()}
                onClick={() => void remote.createDraftPullRequest()}
              >
                <GitPullRequestCreate aria-hidden="true" />
              </ActionButton>
            </Show>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Refresh changes"
              data-in-more-actions={props.indexOnly ? undefined : 'refresh'}
              tooltip="Refresh"
              onClick={() => void refresh()}
            >
              <RefreshCw aria-hidden="true" />
            </ActionButton>
            <Show when={!props.indexOnly}>
              <GitMoreActions
                canPush={remote.pushAvailable() && remote.canPush()}
                canCommit={canCommit()}
                hasChanges={rows().length > 0}
                allStaged={listCheck() === 'checked'}
                onFetch={() => void run('fetch', fetch)}
                onPush={() => void remote.push()}
                onCommit={() => void run('commit', commitStaged)}
                onCommitAll={() => void run('commit', commitAll)}
                onStageAll={() =>
                  void run('stage', () => stagePaths(rows().map((row) => row.path)))
                }
                onUnstageAll={() =>
                  void run('stage', () => unstagePaths(rows().map((row) => row.path)))
                }
                onRefresh={() => void refresh()}
              />
            </Show>
          </SectionHead>
          <Show when={sections().changes}>
            {/* One line: a longer message scrolls inside the field. Enter or the submit shortcut
                commits. */}
            <Show when={showsCommit()}>
              <div class="dev-sc__commit">
                <Input
                  type="text"
                  size="sm"
                  class="min-w-0 flex-1"
                  aria-label="Commit message"
                  placeholder={commitPlaceholder()}
                  value={message()}
                  onInput={(event) => setMessage(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    const submit =
                      matchShortcut(event, 'focus.submit') ||
                      (event.key === 'Enter' && !event.shiftKey && !event.isComposing)
                    if (!submit) return
                    event.preventDefault()
                    if (canCommit()) void run('commit', commitStaged)
                  }}
                />
              </div>
            </Show>
            <Show when={remote.pushAvailable()}>
              <div class="dev-sc__publish">
                <ActionButton
                  type="button"
                  variant={remote.pushArmed() ? 'default' : 'secondary'}
                  size="sm"
                  class="w-full"
                  tooltip={remote.pushHint()}
                  disabled={!remote.canPush()}
                  onClick={() => void remote.push()}
                >
                  <Show when={remote.pushArmed()} fallback={<CloudUpload aria-hidden="true" />}>
                    <ArrowUp aria-hidden="true" />
                  </Show>
                  {/* A branch with an open pull or merge request is on the remote already. */}
                  {remote.pushArmed()
                    ? 'Confirm push'
                    : remote.pullRequest()
                      ? 'Push'
                      : 'Publish Branch'}
                </ActionButton>
              </div>
            </Show>
            <Show
              when={rows().length > 0}
              fallback={
                <p class="dev-sc__empty">{status() ? 'No changes' : 'Status unavailable'}</p>
              }
            >
              <Show when={props.stageFiles !== false}>
                <div class="dev-sc__stage-all">
                  <Checkbox
                    aria-label={
                      listCheck() === 'checked' ? 'Unstage all changes' : 'Stage all changes'
                    }
                    checked={listCheck() === 'checked'}
                    indeterminate={listCheck() === 'indeterminate'}
                    // Not `disabled`: that would drop the keyboard's place while git works.
                    readOnly={busy() === 'stage'}
                    onChange={() => void toggleAll()}
                  />
                  <span>{listCheck() === 'checked' ? 'All staged' : 'Stage all'}</span>
                </div>
              </Show>
              <VirtualWindow
                class="shrink-0"
                totalSize={changes.totalSize()}
                offset={changes.offset()}
              >
                <ul
                  class="dev-sc__rows"
                  aria-label="Changed files"
                  ref={(element) => {
                    list = element
                    changes.attach(element)
                  }}
                  onKeyDown={onListKeyDown}
                >
                  <For each={mountedRows()}>
                    {(row, index) => (
                      <ChangeRow
                        row={row}
                        position={changes.range().start + index() + 1}
                        count={rows().length}
                        selected={diffTarget() === row.path}
                        busy={busy() === 'stage'}
                        onFocus={(focused) => setFocusedPath(focused ? row.path : undefined)}
                        onDiff={() => void showDiff(row.path, row.diffMode)}
                        onToggleStage={
                          props.stageFiles === false ? undefined : () => void toggleStage(row)
                        }
                        onDiscard={props.indexOnly ? undefined : () => setDiscardTarget(row)}
                      />
                    )}
                  </For>
                </ul>
              </VirtualWindow>
            </Show>
          </Show>
          <Show when={notes().length > 0}>
            <SectionHead
              label="Review"
              count={notes().length}
              open={sections().review}
              onToggle={() => toggleSection('review')}
            />
            <Show when={sections().review}>
              <ReviewTray
                notes={notes()}
                states={reviewStates()}
                resolution={reviewResolution()}
                choices={reviewTargets()}
                sending={reviewSending()}
                onChoose={(target) => setChosenTarget(target)}
                onSend={() => void openReviewDialog()}
                onEdit={(id, body) => setNotes(editNote(notes(), id, body, new Date()))}
                onRemove={(id) => setNotes(removeNote(notes(), id))}
                onOpen={(note) => {
                  const anchor = effectiveAnchor(note, reviewStates().get(note.id))
                  void showDiff(anchor.path, anchor.mode)
                }}
                onDetach={(note) =>
                  setNotes(
                    replaceAnchor(
                      notes(),
                      note.id,
                      anchorFile({
                        mode: note.anchor.mode,
                        path: note.anchor.path,
                        ...(note.anchor.oldPath ? { oldPath: note.anchor.oldPath } : {}),
                        revision: revisionNow(),
                      }),
                      new Date()
                    )
                  )
                }
              />
            </Show>
          </Show>
          <Show when={remote.available()}>
            <SectionHead
              label={remote.words().section}
              open={sections().remote}
              onToggle={() => toggleSection('remote')}
            >
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Refresh remote"
                tooltip="Refresh"
                onClick={() => void remote.reload()}
              >
                <RefreshCw aria-hidden="true" />
              </ActionButton>
            </SectionHead>
            <Show when={sections().remote}>
              <RemoteBody remote={remote} />
            </Show>
          </Show>
          <SectionHead
            label="History"
            open={sections().history}
            onToggle={() => toggleSection('history')}
          >
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Load history"
              tooltip="Refresh"
              onClick={() => void loadHistory()}
            >
              <RefreshCw aria-hidden="true" />
            </ActionButton>
          </SectionHead>
          <Show when={sections().history}>
            <ul class="dev-sc__history" aria-label="Recent commits">
              <For each={history()}>
                {(commit, index) => (
                  <HistoryRow
                    commit={commit}
                    head={index() === 0}
                    first={index() === 0}
                    last={index() === history().length - 1}
                    now={historyNow()}
                  />
                )}
              </For>
            </ul>
          </Show>
        </div>
        <Show when={diffTarget()}>
          {(target) => (
            <div class="dev-sc__diff-dock">
              <div class="dev-sc__section-head">
                <span class="dev-sc__diff-title" title={target()}>
                  {target().slice(target().lastIndexOf('/') + 1)}
                </span>
                <span class="dev-sc__row-dir">
                  {diffMode() === 'staged' ? 'Staged' : 'Working tree'}
                </span>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Add a review note on ${target()}`}
                  tooltip="Add file note"
                  data-review-add="file"
                  onClick={() => setComposer({ kind: 'file', path: target() })}
                >
                  <MessageSquarePlus aria-hidden="true" />
                </ActionButton>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Close diff"
                  tooltip="Close"
                  data-diff-close=""
                  onClick={() => {
                    // The button goes with the dock: back to the row whose diff it was.
                    focusChangeRow(rows().findIndex((row) => row.path === target()))
                    closeDiff()
                  }}
                >
                  <X aria-hidden="true" />
                </ActionButton>
              </div>
              <AttributionBar
                filter={attributionFilter()}
                sessions={attributedSessions()}
                partial={attributionPartial()}
                onFilter={setAttributionFilter}
                onOpenSession={props.onOpenSession}
              />
              <Show
                when={diffRendered()}
                fallback={
                  <LoadingSkeleton label="Rendering diff" shape="lines" count={6} class="m-3" />
                }
              >
                {(rendered) => (
                  <div
                    class="dev-sc__diff"
                    aria-label={`Diff for ${target()}`}
                    ref={(element) => {
                      diffElement = element
                    }}
                    onKeyDown={(event) => {
                      const action = diffKeyAction(event)
                      if (!action || action === 'primary') return
                      // Enter already activates the focused hunk's own button.
                      event.preventDefault()
                      moveKeyboardFocus(action)
                    }}
                  >
                    <Show when={composer()?.kind === 'file'}>
                      <ReviewNoteComposer
                        path={target()}
                        onAdd={addReviewNote}
                        onCancel={closeComposer}
                      />
                    </Show>
                    <For each={inlineNotes().fileNotes}>
                      {(note) => (
                        <ReviewNoteCard
                          note={note}
                          state={reviewStates().get(note.id)}
                          onEdit={(body) => setNotes(editNote(notes(), note.id, body, new Date()))}
                          onRemove={() => setNotes(removeNote(notes(), note.id))}
                        />
                      )}
                    </For>
                    <For each={rendered().files}>
                      {(group, groupIndex) => (
                        <For each={group.hunks}>
                          {(entry, hunkIndex) => {
                            const direction = hunkDirection
                            const label = () =>
                              `${direction() === 'stage' ? 'Stage' : 'Unstage'} hunk ${hunkIndex() + 1} of ${group.path}`
                            return (
                              <div
                                class={cn('dev-sc__diff-hunk', {
                                  'dev-sc__diff-hunk--focused': isFocusedHunk(
                                    `${groupIndex()}:${hunkIndex()}`
                                  ),
                                })}
                                hidden={!hunkShown(entry.index)}
                              >
                                <div class="dev-sc__diff-hunk-bar">
                                  <span class="dev-sc__diff-line--meta">
                                    {`@@ -${diffHunks()[entry.index]?.oldStart ?? '?'},${diffHunks()[entry.index]?.oldLines ?? '?'} +${diffHunks()[entry.index]?.newStart ?? '?'},${diffHunks()[entry.index]?.newLines ?? '?'} @@`}
                                  </span>
                                  <ActionButton
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    class="ms-auto"
                                    aria-label={`Add a review note on hunk ${hunkIndex() + 1} of ${group.path}`}
                                    tooltip={
                                      diffSelection()?.hunk === entry.index
                                        ? 'Add note on selected lines'
                                        : 'Add note on this hunk'
                                    }
                                    data-review-add={entry.index}
                                    onClick={() => composeOnHunk(entry.index)}
                                  >
                                    <MessageSquarePlus aria-hidden="true" />
                                  </ActionButton>
                                  <Show when={!props.indexOnly}>
                                    <ActionButton
                                      type="button"
                                      variant="ghost"
                                      size="icon-xs"
                                      ref={(element: HTMLButtonElement) => {
                                        hunkButtons.set(
                                          hunkButtonKey({ group: groupIndex(), hunk: hunkIndex() }),
                                          element
                                        )
                                      }}
                                      onFocusIn={() => {
                                        if (!isFocusedHunk(`${groupIndex()}:${hunkIndex()}`)) {
                                          setDiffFocus({ group: groupIndex(), hunk: hunkIndex() })
                                        }
                                      }}
                                      aria-label={label()}
                                      tooltip={
                                        direction() === 'stage' ? 'Stage hunk' : 'Unstage hunk'
                                      }
                                      onClick={() => {
                                        const hunk = diffHunks()[entry.index]
                                        if (hunk)
                                          void stageHunk(hunk, direction(), {
                                            group: groupIndex(),
                                            hunk: hunkIndex(),
                                          })
                                      }}
                                    >
                                      <Show
                                        when={direction() === 'stage'}
                                        fallback={<Minus aria-hidden="true" />}
                                      >
                                        <Plus aria-hidden="true" />
                                      </Show>
                                    </ActionButton>
                                  </Show>
                                </div>
                                <For each={entry.lines}>
                                  {(line, lineIndex) => (
                                    <ReviewDiffLine
                                      hunk={entry.index}
                                      line={lineIndex()}
                                      kind={line.kind}
                                      text={line.text}
                                      marked={lineMarked(entry.index, lineIndex())}
                                      notes={inlineNotes().placed.get(
                                        `${entry.index}:${lineIndex()}`
                                      )}
                                      states={reviewStates()}
                                      composer={composerAt(entry.index, lineIndex())}
                                      path={group.path}
                                      numbered={numberedHunk(entry.index)}
                                      onRange={narrowComposer}
                                      onAdd={addReviewNote}
                                      onCancel={closeComposer}
                                      onEdit={(id, body) =>
                                        setNotes(editNote(notes(), id, body, new Date()))
                                      }
                                      onRemove={(id) => setNotes(removeNote(notes(), id))}
                                      attribution={attribution().get(
                                        `${entry.index}:${lineIndex()}`
                                      )}
                                      sessionTitle={sessionTitle}
                                    />
                                  )}
                                </For>
                              </div>
                            )
                          }}
                        </For>
                      )}
                    </For>
                    <Show when={diffHunks().length === 0}>
                      <div class="dev-sc__diff-line--meta">No textual changes</div>
                    </Show>
                  </div>
                )}
              </Show>
            </div>
          )}
        </Show>
      </Show>
      <AlertDialog
        open={discardTarget() !== undefined}
        onOpenChange={(open) => {
          if (!open) setDiscardTarget(undefined)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard changes?</AlertDialogTitle>
            <AlertDialogDescription>{discardTarget()?.path}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              as={Button}
              type="button"
              variant="destructive"
              onClick={() => {
                const target = discardTarget()
                setDiscardTarget(undefined)
                if (target) void run('discard', () => discard(target))
              }}
            >
              Discard
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Show when={reviewDialog()}>
        {(dialog) => (
          <Loading>
            <ReviewSendDialog
              open
              target={dialog().target}
              composed={dialog().composed}
              sending={reviewSending()}
              onSend={() => void sendReviewNow()}
              onClose={() => {
                if (!reviewSending()) setReviewDialog(undefined)
              }}
            />
          </Loading>
        )}
      </Show>
    </section>
  )
}

/** A section's one-line header: a toggle with the section's name and count, then its actions. */
function SectionHead(props: {
  label: string
  count?: number
  open: boolean
  onToggle(): void
  children?: JSX.Element
}): JSX.Element {
  return (
    <div class="dev-sc__section-head">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="min-w-0 flex-1 justify-start"
        aria-expanded={props.open ? 'true' : 'false'}
        onClick={() => props.onToggle()}
      >
        <ChevronRight
          class={cn('dev-sc__chevron', { 'dev-sc__chevron--open': props.open })}
          aria-hidden="true"
        />
        <span class="dev-sc__section-label">{props.label}</span>
        <Show when={props.count}>
          <span class="dev-sc__count">{props.count}</span>
        </Show>
      </Button>
      {props.children}
    </div>
  )
}

/**
 * One changed file: its type icon, name and folder on one line, the status letter, and the stage
 * box. Discard shows on hover or focus; the same actions are in the row's context menu.
 */
function ChangeRow(props: {
  row: ChangeEntry
  /** Its place in the whole list, which can hold more rows than are mounted. */
  position: number
  count: number
  selected: boolean
  busy: boolean
  onFocus(focused: boolean): void
  onDiff(): void
  onToggleStage?(): void
  onDiscard?(): void
}): JSX.Element {
  const staged = () => props.row.check === 'checked'
  return (
    <li
      class="dev-sc__row"
      onFocusIn={() => props.onFocus(true)}
      onFocusOut={() => props.onFocus(false)}
      aria-posinset={props.position}
      aria-setsize={props.count}
      data-status={props.row.code}
      data-selected={props.selected ? '' : undefined}
    >
      <ContextMenu>
        <ContextMenuTrigger class="contents">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            class="min-w-0 flex-1 justify-start"
            data-sc-row=""
            aria-current={props.selected ? 'true' : undefined}
            title={`${sentenceCase(changeLabel(props.row))}: ${props.row.path}`}
            onClick={() => props.onDiff()}
          >
            <FileTypeIcon path={props.row.name} class="size-4" />
            <span class="dev-sc__row-name">{props.row.name}</span>
            <Show when={props.row.directory}>
              <span class="dev-sc__row-dir">{props.row.directory}</span>
            </Show>
          </Button>
          <Show when={props.row.discardable && props.onDiscard}>
            <span class="dev-sc__row-action">
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Discard changes to ${props.row.path}`}
                tooltip="Discard"
                onClick={() => props.onDiscard?.()}
              >
                <Undo2 aria-hidden="true" />
              </ActionButton>
            </span>
          </Show>
          <span class="dev-sc__status" aria-hidden="true">
            {props.row.code}
          </span>
          <Show when={props.onToggleStage}>
            <Checkbox
              aria-label={`${staged() ? 'Unstage' : 'Stage'} ${props.row.path}`}
              checked={staged()}
              indeterminate={props.row.check === 'indeterminate'}
              // Not `disabled`: that would drop the keyboard's place while git works.
              readOnly={props.busy}
              onChange={() => props.onToggleStage?.()}
            />
          </Show>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => props.onDiff()}>
            <FileDiff aria-hidden="true" />
            Open diff
          </ContextMenuItem>
          <Show when={props.onToggleStage}>
            <ContextMenuSeparator />
            <ContextMenuItem disabled={props.busy} onSelect={() => props.onToggleStage?.()}>
              <Show when={staged()} fallback={<Plus aria-hidden="true" />}>
                <Minus aria-hidden="true" />
              </Show>
              {staged() ? 'Unstage' : 'Stage'}
            </ContextMenuItem>
          </Show>
          <Show when={props.row.discardable && props.onDiscard}>
            <ContextMenuItem variant="destructive" onSelect={() => props.onDiscard?.()}>
              <Undo2 aria-hidden="true" />
              Discard changes
            </ContextMenuItem>
          </Show>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void navigator.clipboard?.writeText(props.row.path)}>
            <Copy aria-hidden="true" />
            Copy path
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </li>
  )
}

type CachedRemoteState = Readonly<{
  provider: RemoteProvider
  repository?: GitHubRepository
  remoteElsewhere: boolean
  openPullRequests: readonly RemotePullRequest[]
  loadedAt: number
}>

const REMOTE_CACHE_TTL_MS = 2 * 60_000
/** Scoped per runtime instance so switching projects or toggling sidebar tabs reuses loaded forge state without leaking across sessions or tests. */
const remoteRepoCaches = new WeakMap<DevRuntimeService, Map<string, CachedRemoteState>>()

function remoteCacheFor(runtime: DevRuntimeService): Map<string, CachedRemoteState> {
  let map = remoteRepoCaches.get(runtime)
  if (!map) {
    map = new Map()
    remoteRepoCaches.set(runtime, map)
  }
  return map
}

function remoteCacheKey(scope: Scope, repoId: string): string {
  return `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}\u0000${repoId}`
}

/*
 * Remote (#423): GitHub availability, push (plan/commit with a second-press
 * confirmation), draft-PR creation for the current branch, PR/check state,
 * and update-branch preview + explicit commit. Every provider-derived string
 * passes through `truncateUntrusted` and renders as a Solid text node —
 * check names, PR titles, and error text can never become markup or commands.
 * The state lives in `createRemote` so Push sits beside Commit while the pull
 * request reads in its own section.
 */
function createRemote(input: {
  runtime: DevRuntimeService
  scope(): ReturnType<NonNullable<DevRuntimeService['preferenceScope']>> | undefined
  worktree(): WorktreeContext | undefined
  status(): GitStatusReply | undefined
  onRefresh(): void
}) {
  const props = {
    runtime: input.runtime,
    get scope() {
      return input.scope()
    },
    get worktree() {
      return input.worktree()
    },
    get status() {
      return input.status()
    },
    onRefresh: input.onRefresh,
  }
  const [repository, setRepository] = createSignal<GitHubRepository | undefined>()
  const [openPullRequests, setOpenPullRequests] = createSignal<readonly RemotePullRequest[]>([])
  const pullRequest = createMemo(() => {
    const headRef = props.status?.headRef
    if (headRef === undefined) return undefined
    return openPullRequests().find((pr) => pr.headRef === headRef)
  })
  const [checks, setChecks] = createSignal<readonly GitHubCheck[]>([])
  const [prBase, setPrBase] = createSignal('main')
  const [pushArmed, setPushArmed] = createSignal(false)
  const [updateArmed, setUpdateArmed] = createSignal(false)
  const [remoteNotice, setRemoteNotice] = createSignal<string | undefined>()
  createNoticeToast(
    () => {
      const shown = remoteNotice()
      return shown ? sentenceCase(shown) : undefined
    },
    { key: 'source-control-remote', tone: 'info' }
  )

  const repoCache = remoteCacheFor(props.runtime)

  function rememberRemote(activeScope: Scope, repoId: string): void {
    const repo = untrack(repository)
    const elsewhere = untrack(remoteElsewhere)
    if (!elsewhere && !repo) return
    repoCache.set(remoteCacheKey(activeScope, repoId), {
      provider: untrack(provider),
      ...(repo ? { repository: repo } : {}),
      remoteElsewhere: elsewhere,
      openPullRequests: untrack(openPullRequests),
      loadedAt: Date.now(),
    })
  }

  function upsertPullRequest(pr: RemotePullRequest): void {
    setOpenPullRequests((current) => {
      const index = current.findIndex((item) => item.id === pr.id || item.headRef === pr.headRef)
      if (index === -1) return [pr, ...current]
      return current.map((item, i) => (i === index ? pr : item))
    })
    const activeScope = untrack(() => props.scope)
    const repoId = untrack(() => props.worktree?.repoId)
    if (activeScope && repoId) rememberRemote(activeScope, repoId)
  }

  // Keyed on the repository (not the worktree): switching between sessions'
  // worktrees or toggling back to a recently viewed project reuses cached forge
  // metadata and open pull/merge requests instead of firing a fresh burst,
  // while `pullRequest` reactively follows the active worktree's `headRef`.
  // A remote on any other host keeps local source control and a plain `git push`,
  // with no error.
  const [provider, setProvider] = createSignal<RemoteProvider>('github')
  const [remoteElsewhere, setRemoteElsewhere] = createSignal(false)
  const [remoteKnown, setRemoteKnown] = createSignal(false)
  const remoteAvailable = () => props.worktree?.repoId !== undefined && !remoteElsewhere()
  const words = () => remoteWords[provider()]
  const repoKey = createMemo(() => props.worktree?.repoId)
  const worktreeKey = createMemo(() => props.worktree?.worktreeId)
  // One remote read per repository; a repository switch retires the last.
  const remoteRead = createLatest()
  createEffect(repoKey, (repoId) => {
    const isLatest = remoteRead.begin()
    setRemoteNotice(undefined)
    setChecks([])
    setPushArmed(false)
    setUpdateArmed(false)
    // repoKey decides a reread (main's `on`); the scope is read as it is now.
    const activeScope = untrack(() => props.scope)
    if (repoId === undefined || !activeScope) {
      setRemoteElsewhere(false)
      setRemoteKnown(false)
      setProvider('github')
      setRepository(undefined)
      setOpenPullRequests([])
      return
    }
    const cached = repoCache.get(remoteCacheKey(activeScope, repoId))
    if (cached && Date.now() - cached.loadedAt < REMOTE_CACHE_TTL_MS) {
      setProvider(cached.provider)
      setRepository(cached.repository)
      setRemoteElsewhere(cached.remoteElsewhere)
      setRemoteKnown(true)
      setOpenPullRequests(cached.openPullRequests)
      return
    }
    setRemoteElsewhere(false)
    setRemoteKnown(false)
    setProvider('github')
    setRepository(undefined)
    setOpenPullRequests([])
    void (async () => {
      await loadRepository()
      if (!isLatest()) return
      if (untrack(remoteElsewhere)) {
        rememberRemote(activeScope, repoId)
        return
      }
      if (!untrack(repository)) return
      const loaded = await loadPullRequest()
      if (!isLatest() || !loaded) return
      rememberRemote(activeScope, repoId)
    })()
  })
  // Switching worktrees within the same repository clears only per-worktree state.
  createEffect(worktreeKey, () => {
    setChecks([])
    setPushArmed(false)
    setUpdateArmed(false)
    setRemoteNotice(undefined)
  })
  createEffect(
    () => pullRequest()?.id,
    () => {
      setChecks([])
      setUpdateArmed(false)
    }
  )

  // GitHub first (its remote parse refuses other hosts before `gh` is needed), then GitLab;
  // a remote neither forge claims is "elsewhere".
  async function loadRepository(refresh = false): Promise<void> {
    const isLatest = remoteRead.join()
    const activeScope = props.scope
    const repoId = props.worktree?.repoId
    if (!activeScope || !repoId) return
    const target = { kind: 'repository', id: repoId, generation: 0 }
    for (const forge of ['github', 'gitlab'] as const) {
      try {
        const repo = await executeOperation<GitHubRepository>(
          props.runtime,
          activeScope,
          `dev.${forge}.repository`,
          refresh ? { repoId, refresh: true } : { repoId },
          target
        )
        if (!isLatest()) return
        setProvider(forge)
        setRepository(repo)
        setRemoteElsewhere(false)
        setRemoteKnown(true)
        setRemoteNotice(undefined)
        return
      } catch (reply) {
        if (!isLatest()) return
        if (!isRemoteElsewhere(reply)) {
          // A GitHub remote whose `gh` is missing says so; GitLab is only tried when GitHub
          // disowned the remote.
          setProvider(forge)
          setRepository(undefined)
          setRemoteKnown(true)
          setRemoteNotice(describeError(reply, forge))
          return
        }
      }
    }
    setRepository(undefined)
    setRemoteElsewhere(true)
    setRemoteKnown(true)
    setRemoteNotice(undefined)
  }

  async function loadPullRequest(): Promise<boolean> {
    const isLatest = remoteRead.join()
    const activeScope = props.scope
    const repoId = props.worktree?.repoId
    if (!activeScope || !repoId) return false
    try {
      const page = await executeOperation<{ items: readonly RemotePullRequest[] }>(
        props.runtime,
        activeScope,
        provider() === 'gitlab' ? 'dev.gitlab.pullRequestSummaries' : 'dev.github.pullRequests',
        { repoId, state: 'open', limit: 50 },
        { kind: 'repository', id: repoId, generation: 0 }
      )
      if (!isLatest()) return false
      setOpenPullRequests(page.items)
      return true
    } catch (reply) {
      if (!isLatest()) return false
      setOpenPullRequests([])
      setRemoteNotice(describeError(reply, provider()))
      return false
    }
  }

  async function push(): Promise<void> {
    const activeScope = props.scope
    const context = props.worktree
    const current = props.status
    const repoId = context?.repoId
    const ref = current?.headRef
    const headSha = current?.headSha
    if (!activeScope || !context || !repoId || !ref || !headSha) return
    // Plan first, then an explicit second press on the same button commits.
    if (!pushArmed()) {
      setPushArmed(true)
      setRemoteNotice(`Select Confirm push to push ${ref}.`)
      return
    }
    setPushArmed(false)
    setRemoteNotice(undefined)
    // GitHub pushes through its provider; every other remote (GitLab included) is a plain
    // `git push` to origin, planned and confirmed the same way.
    const viaGitHub = provider() === 'github' && !remoteElsewhere()
    const target = viaGitHub
      ? { kind: 'repository', id: repoId, generation: 0 }
      : worktreeTarget(context)
    try {
      const plan = await executeOperation<{
        id: string
        digest: string
        blockers: readonly { message: string }[]
      }>(
        props.runtime,
        activeScope,
        viaGitHub ? 'dev.github.pushPlan' : 'dev.git.pushPlan',
        viaGitHub
          ? { repoId, worktreeId: context.worktreeId, ref, expectedLocalSha: headSha }
          : { worktreeId: context.worktreeId, ref, expectedLocalSha: headSha },
        target
      )
      if (plan.blockers.length > 0) {
        setRemoteNotice(
          plan.blockers.map((blocker) => truncateUntrusted(blocker.message)).join('; ')
        )
        return
      }
      await executeOperation(
        props.runtime,
        activeScope,
        viaGitHub ? 'dev.github.pushCommit' : 'dev.git.pushCommit',
        { planId: plan.id, planDigest: plan.digest },
        target
      )
      setRemoteNotice(`Pushed ${truncateUntrusted(ref)}.`)
      props.onRefresh()
    } catch (reply) {
      setRemoteNotice(describeError(reply, viaGitHub ? 'github' : 'git'))
    }
  }

  async function createDraftPullRequest(): Promise<void> {
    const activeScope = props.scope
    const repoId = props.worktree?.repoId
    const ref = props.status?.headRef
    if (!activeScope || !repoId || !ref) return
    const base = prBase().trim()
    if (base.length === 0 || base === ref) {
      setRemoteNotice('Choose a base branch other than the head.')
      return
    }
    try {
      const pr = await executeOperation<RemotePullRequest>(
        props.runtime,
        activeScope,
        `dev.${provider()}.createPullRequest`,
        {
          repoId,
          headRef: ref,
          baseRef: base,
          title: truncateUntrusted(ref, 200),
          body: '',
          draft: true,
        },
        { kind: 'repository', id: repoId, generation: 0 }
      )
      upsertPullRequest(pr)
      setRemoteNotice(
        pr.reconciled === true
          ? `An open ${words().noun} already existed.`
          : `Draft ${words().noun} created.`
      )
    } catch (reply) {
      setRemoteNotice(describeError(reply, provider()))
    }
  }

  async function loadChecks(): Promise<void> {
    const activeScope = props.scope
    const pr = pullRequest()
    if (!activeScope || !pr) return
    try {
      const page = await executeOperation<{ items: readonly GitHubCheck[] }>(
        props.runtime,
        activeScope,
        `dev.${provider()}.checks`,
        { pullRequestId: pr.id, limit: 100 },
        { kind: 'pull_request', id: pr.id, generation: 0 }
      )
      setChecks(page.items)
    } catch (reply) {
      setRemoteNotice(describeError(reply, provider()))
    }
  }

  async function updateBranch(): Promise<void> {
    const activeScope = props.scope
    const context = props.worktree
    const pr = pullRequest()
    if (!activeScope || !context || !pr) return
    const gitlab = provider() === 'gitlab'
    if (!updateArmed()) {
      setUpdateArmed(true)
      setRemoteNotice(
        gitlab
          ? `Select Confirm rebase to rebase ${pr.headRef} onto ${pr.baseRef} on GitLab.`
          : `Select Confirm update to merge ${pr.baseRef} into ${pr.headRef}.`
      )
      return
    }
    setUpdateArmed(false)
    setRemoteNotice(undefined)
    if (gitlab) {
      await rebaseMergeRequest(activeScope, pr)
      return
    }
    try {
      const plan = await executeOperation<{
        id: string
        digest: string
        blockers: readonly { message: string }[]
      }>(
        props.runtime,
        activeScope,
        'dev.github.updateBranchPlan',
        {
          pullRequestId: pr.id,
          worktreeId: context.worktreeId,
          expectedGeneration: context.generation,
          strategy: 'merge',
          expectedHeadSha: pr.headSha,
          ...(pr.baseSha !== undefined ? { expectedBaseSha: pr.baseSha } : {}),
        },
        { kind: 'pull_request', id: pr.id, generation: context.generation }
      )
      if (plan.blockers.length > 0) {
        setRemoteNotice(
          plan.blockers.map((blocker) => truncateUntrusted(blocker.message)).join('; ')
        )
        return
      }
      const result = await executeOperation<{ state: string; conflictedPaths?: readonly string[] }>(
        props.runtime,
        activeScope,
        'dev.github.updateBranchCommit',
        { planId: plan.id, planDigest: plan.digest },
        { kind: 'pull_request', id: pr.id, generation: context.generation }
      )
      if (result.state === 'conflicted') {
        setRemoteNotice(
          `The merge conflicted in ${(result.conflictedPaths ?? []).length === 1 ? '1 path' : `${(result.conflictedPaths ?? []).length} paths`}; abort with git merge --abort.`
        )
      } else {
        setRemoteNotice(
          result.state === 'up_to_date'
            ? 'The branch is already up to date.'
            : 'Merged the base into the branch.'
        )
      }
      props.onRefresh()
      await loadPullRequest()
    } catch (reply) {
      setRemoteNotice(describeError(reply, provider()))
    }
  }

  // GitLab updates a merge request branch by rebasing it on the server; the local branch then
  // needs a fetch to match.
  async function rebaseMergeRequest(activeScope: Scope, pr: RemotePullRequest): Promise<void> {
    const target = { kind: 'pull_request', id: pr.id, generation: 0 }
    try {
      const plan = await executeOperation<{
        id: string
        digest: string
        blockers: readonly { message: string }[]
      }>(
        props.runtime,
        activeScope,
        'dev.gitlab.syncBranchPlan',
        { pullRequestId: pr.id, expectedHeadSha: pr.headSha, method: 'rebase' },
        target
      )
      if (plan.blockers.length > 0) {
        setRemoteNotice(
          plan.blockers.map((blocker) => truncateUntrusted(blocker.message)).join('; ')
        )
        return
      }
      const summary = await executeOperation<RemotePullRequest>(
        props.runtime,
        activeScope,
        'dev.gitlab.syncBranchCommit',
        { planId: plan.id, planDigest: plan.digest },
        target
      )
      upsertPullRequest(summary)
      setRemoteNotice('GitLab rebased the branch. Fetch to update your local copy.')
    } catch (reply) {
      setRemoteNotice(describeError(reply, 'gitlab'))
    }
  }

  return {
    available: remoteAvailable,
    // Push needs only a remote: GitHub, GitLab or any other host once the repository is read.
    pushAvailable: () => props.worktree?.repoId !== undefined && remoteKnown(),
    words,
    canCreate: () => {
      const ref = props.status?.headRef
      return pullRequest() === undefined && ref !== undefined && prBase().trim() !== ref
    },
    notice: remoteNotice,
    repository,
    pullRequest,
    checks,
    prBase,
    setPrBase,
    pushArmed,
    updateArmed,
    canPush: () => Boolean(props.status?.headRef && props.status.headSha),
    pushHint: () =>
      !props.status?.headSha
        ? 'No commits to push'
        : !props.status.headRef
          ? 'Check out a branch to push'
          : pushArmed()
            ? `Push ${truncateUntrusted(props.status.headRef)} to origin`
            : 'Push to origin',
    push,
    reload: async () => {
      const activeScope = props.scope
      const repoId = props.worktree?.repoId
      if (activeScope && repoId) repoCache.delete(remoteCacheKey(activeScope, repoId))
      await loadRepository(true)
      if (remoteElsewhere() || !untrack(repository)) {
        if (activeScope && repoId && remoteElsewhere()) rememberRemote(activeScope, repoId)
        return
      }
      const loaded = await loadPullRequest()
      if (activeScope && repoId && loaded) rememberRemote(activeScope, repoId)
    },
    createDraftPullRequest,
    loadChecks,
    updateBranch,
  }
}

/**
 * The Changes header's More actions, in VS Code's order: the sync actions first, then the Commit,
 * Changes and Pull, Push submenus. Only actions this runtime can carry out are listed.
 */
function GitMoreActions(props: {
  canPush: boolean
  canCommit: boolean
  hasChanges: boolean
  allStaged: boolean
  onFetch(): void
  onPush(): void
  onCommit(): void
  onCommitAll(): void
  onStageAll(): void
  onUnstageAll(): void
  onRefresh(): void
}): JSX.Element {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        as={ActionButton}
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="More actions"
        tooltip="More actions"
      >
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent class="min-w-52">
        <DropdownMenuItem disabled={!props.canPush} onSelect={() => props.onPush()}>
          Push
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => props.onFetch()}>Fetch</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Commit</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem disabled={!props.canCommit} onSelect={() => props.onCommit()}>
              Commit Staged
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!props.hasChanges} onSelect={() => props.onCommitAll()}>
              Commit All
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Changes</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem
              disabled={!props.hasChanges || props.allStaged}
              onSelect={() => props.onStageAll()}
            >
              Stage All Changes
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!props.hasChanges} onSelect={() => props.onUnstageAll()}>
              Unstage All Changes
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Pull, Push</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem disabled={!props.canPush} onSelect={() => props.onPush()}>
              Push
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => props.onFetch()}>Fetch</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => props.onRefresh()}>Refresh</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function RemoteBody(props: { remote: ReturnType<typeof createRemote> }): JSX.Element {
  const remote = props.remote
  const checkSummary = (): CheckSummary => summarizeChecks(remote.checks())
  return (
    <>
      <Show
        when={remote.pullRequest()}
        fallback={
          <div class="dev-sc__actions">
            <Input
              aria-label={`Base branch for the new ${remote.words().noun}`}
              placeholder="Base branch"
              value={remote.prBase()}
              onInput={(event) => remote.setPrBase(event.currentTarget.value)}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void remote.createDraftPullRequest()}
            >
              {remote.words().create}
            </Button>
          </div>
        }
      >
        {(pr) => (
          <>
            <div
              class="dev-sc__row dev-sc__row--plain"
              title={(() => {
                const repo = remote.repository()
                return repo ? truncateUntrusted(repo.fullName) : undefined
              })()}
            >
              <span class="dev-sc__row-name">
                {`${remote.words().mark}${pr().number}`} {truncateUntrusted(pr().title)}
              </span>
              <span class="dev-sc__row-dir">
                {pullRequestStateLabel(pr())}
                <Show when={reviewDecisionLabel(pr().reviewDecision)}>
                  {(decision) => <>, {decision()}</>}
                </Show>
              </span>
            </div>
            <Show when={pr().aheadBehind}>
              {(aheadBehind) => (
                <div class="dev-sc__row dev-sc__row--plain">
                  <span class="dev-sc__row-dir">{aheadBehindLabel(aheadBehind())}</span>
                </div>
              )}
            </Show>
            <div class="dev-sc__row dev-sc__row--plain">
              <span class="dev-sc__row-name">{checksLabel(checkSummary())}</span>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Load checks"
                tooltip="Load checks"
                onClick={() => void remote.loadChecks()}
              >
                <RefreshCw aria-hidden="true" />
              </ActionButton>
            </div>
            <For each={remote.checks()}>
              {(check) => (
                <div class="dev-sc__row dev-sc__row--plain">
                  <span class="dev-sc__row-name" title={truncateUntrusted(check.name, 400)}>
                    {truncateUntrusted(check.name)}
                  </span>
                  <span class="dev-sc__row-dir">{checkStateLabel(check)}</span>
                </div>
              )}
            </For>
            <div class="dev-sc__actions">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void remote.updateBranch()}
              >
                {remote.updateArmed() ? remote.words().confirmUpdate : remote.words().update}
              </Button>
            </div>
          </>
        )}
      </Show>
    </>
  )
}

const worktreeTarget = (context: WorktreeContext) => ({
  kind: 'worktree',
  id: context.worktreeId,
  generation: context.generation,
})

function toWorkspacePath(
  context: WorktreeContext
): (relativePath: string) => Record<string, unknown> {
  return (relativePath) => ({
    worktreeId: context.worktreeId,
    rootIdentity: context.rootIdentity,
    relativePath,
  })
}

/** A pull or merge request as either forge reports it: GitHub's full read or GitLab's summary. */
type RemotePullRequest = Pick<
  GitHubPullRequest,
  | 'id'
  | 'number'
  | 'title'
  | 'state'
  | 'draft'
  | 'headRef'
  | 'headSha'
  | 'baseRef'
  | 'reviewDecision'
  | 'aheadBehind'
  | 'reconciled'
> & { readonly baseSha?: string }

type HistoryCommit = Readonly<{
  sha: string
  parents?: readonly string[]
  authorName: string
  authoredAt?: string
  subject: string
}>

/** "4m", "3h", "2d", "5w", then a short date: the History column stays narrow. */
function compactAge(iso: string | undefined, now: number): string {
  const then = iso === undefined ? Number.NaN : Date.parse(iso)
  if (Number.isNaN(then)) return ''
  const minutes = Math.max(0, Math.floor((now - then) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  if (days < 60) return `${Math.floor(days / 7)}w`
  return new Date(then).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/** The author's first letter for the avatar: "A. Mahoney-Fernandes" is "A". */
function authorInitial(name: string): string {
  const letter = /[\p{L}\p{N}]/u.exec(name)?.[0]
  return letter === undefined ? '?' : letter.toUpperCase()
}

/** A stable hue per author, so one person's commits read as one colour down the list. */
function authorTone(name: string): number {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash % 4
}

/**
 * One commit, one 26px row: a graph lane (HEAD filled, merges hollow), the author's avatar, the
 * subject, and a relative time that becomes the short hash on hover. The full subject,
 * author, date and hash are in the row's tooltip.
 */
function HistoryRow(props: {
  commit: HistoryCommit
  head: boolean
  first: boolean
  last: boolean
  now: number
}): JSX.Element {
  const short = () => props.commit.sha.slice(0, 7)
  const merge = () => (props.commit.parents?.length ?? 0) > 1
  const when = () => {
    const at = props.commit.authoredAt
    if (at === undefined || Number.isNaN(Date.parse(at))) return ''
    return new Date(at).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })
  }
  const details = () =>
    [props.commit.subject, [props.commit.authorName, when(), short()].filter(Boolean).join(' · ')]
      .filter(Boolean)
      .join('\n')
  return (
    <li class="dev-sc__commit-row" title={details()} data-sha={props.commit.sha}>
      <span
        class={cn('dev-sc__lane', {
          'dev-sc__lane--up': !props.first,
          'dev-sc__lane--down': !props.last,
        })}
        aria-hidden="true"
      >
        <span
          class={cn('dev-sc__lane-dot', {
            'dev-sc__lane-dot--head': props.head,
            'dev-sc__lane-dot--merge': merge() && !props.head,
          })}
        />
      </span>
      <span
        class="dev-sc__avatar"
        data-tone={authorTone(props.commit.authorName)}
        aria-hidden="true"
      >
        {authorInitial(props.commit.authorName)}
      </span>
      <span class="dev-sc__commit-subject">{props.commit.subject}</span>
      <span class="sr-only">{`, ${props.commit.authorName}${when() ? `, ${when()}` : ''}`}</span>
      <span class="dev-sc__commit-age" aria-hidden="true">
        {compactAge(props.commit.authoredAt, props.now)}
      </span>
      <span class="dev-sc__commit-sha" aria-hidden="true">
        {short()}
      </span>
    </li>
  )
}
