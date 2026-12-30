/*
 * Copyright (c) 2026 Adea contributors.
 *
 * Runtime resources (#424, machine-wide resources): one sheet for memory,
 * CPU, ports, and storage. The sheet anatomy is the published panel shape
 * (#1082's two-toned bands): a pinned title header band (title, coverage,
 * refresh and settings), the scrolling body (overview, attention banner,
 * tabs, drill-in views), and a pinned action footer that holds the clean-up
 * section — so the body scrolls between them like the appearance menu.
 *
 * The sheet decides nothing about ownership or protection: every destructive
 * action is a host plan/commit pair shown in a confirmation first, rows the
 * host did not mark actionable have no action, and an unobserved value stays
 * unknown rather than zero. Unavailable capability renders as typed states.
 */
import type {
  JanitorItem,
  JanitorMeasurePage,
  JanitorScanReport,
  ResourcePreferences,
  ResourcePreferencesInput,
  ResourceSnapshot,
  UsageRecord,
  Worktree,
  WorktreeStorageRecord,
} from '@adea-ai/types/dev-runtime'
import '@adea-ai/app-ui/dev-view.css'
import { createNoticeToast, notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { Empty, EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import {
  ChevronDown,
  Cpu,
  HardDrive,
  Network,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  TriangleAlert,
} from '@lucide/solid'
import {
  For,
  Loading,
  createEffect,
  createMemo,
  createProjection,
  createSignal,
  Match,
  onCleanup,
  Show,
  snapshot as storeSnapshot,
  Switch,
  untrack,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@adea-ai/ui/components/ui/collapsible'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'

import { createReadResource } from '../source-control-app/resource'
import type { DevRuntimeService } from '../platform'
import { createLatest, createPoll } from '../polling'
import { buildDevCommand } from '../browser/command'
import { pathBrowseFor } from '../path-picker/path-browser'
import { HeroSize, SegmentBar, Sparkline, Swatch } from './resources-charts'
import { CleanupReview } from './resources-cleanup'
import { ServerDetail } from './resources-detail'
import { usageCards } from './resources-model'
import { applyResourceSnapshot, resourceSnapshotRequest } from './resources-metrics'
import { ServersTab } from './resources-servers'
import { ResourceSettings } from './resources-settings'
import { restoreSheetFocus } from './resources-focus'
import { StorageTab } from './resources-storage'
import { commandError, StopDialog, type StopIntent } from './resources-stop-dialog'
import { UsageTab } from './resources-usage'
import {
  adeaMemory,
  type AdeaMemoryRow,
  attentionIssues,
  attentionSummary,
  cleanupCandidates,
  copyServerGroupsForProjection,
  FALLBACK_PREFERENCES,
  formatPercent,
  formatSize,
  isAdeaRow,
  isResourcePreferences,
  memoryBreakdown,
  preferencesInput,
  reviewFlags,
  serverGroups,
  storageRows,
  storageTotals,
  type OwnedServerRow,
  type ServerGroup,
  type ServerRow,
  worktreeTitle,
} from './resources-view-model'
import './resources-pane.css'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'

export type ResourcesPaneProps = {
  runtime: DevRuntimeService
  /**
   * The sheet is already open on its pending shape: the panel takes its place without fading in a
   * second time, which read as the sheet closing and opening again.
   */
  replacesPending?: boolean
  /** Where focus goes when the sheet closes, when that is not its opener (the Dev terminal). */
  restoreFocusTo?: HTMLElement | undefined
  /** Closes the sheet for its host, when the panel did not load. */
  onClose?: () => void
  runtimeSessionId?: string
  /** Opens a link outside the app (the desktop shell's external-link
   * handoff); without it the browser opens a new tab. */
  openExternal?: (url: string) => Promise<void> | void
  /** The host's native folder picker (desktop only). With it the Junk &
   * leftovers tab offers "Choose folder…" beside the typed path. */
  pickFolder?: () => Promise<string | null | undefined>
  /** Focuses a runtime session in the Dev view; with it, server details
   * offer "Go to session". `projectId` is absent when the server's worktree
   * is not registered, and the Dev view then looks in the active project. */
  onOpenSession?: (target: { runtimeSessionId: string; projectId?: string }) => void
}

// Titles of every worktree this page has listed, so a server whose worktree
// was since deleted still names its branch. Bounded by the worktrees a
// runtime lists; it lives as long as the page.
const rememberedWorktreeTitles = new Map<string, string>()

// The janitor tab rides its own lazy chunk inside the pane's chunk, for the
// same reason the pane does: a heavy tab must not move bytes into the routes
// that share the module graph.
const JanitorTab = lazy(() =>
  import('./resources-janitor').then((module) => ({ default: module.JanitorTab }))
)

type View =
  | { kind: 'main' }
  | { kind: 'detail'; rowId: string }
  | { kind: 'cleanup' }
  | { kind: 'settings' }

type Page<T> = { items?: readonly T[]; nextCursor?: string }

/** The worktrees, and the ones a process names that the list proved are gone. */
type WorktreeList = Readonly<{ items: readonly Worktree[]; missing: ReadonlySet<string> }>

const processWorktreeIds = (snapshot: ResourceSnapshot | undefined): string[] =>
  (snapshot?.processes ?? []).flatMap((record) =>
    record.worktreeId === undefined ? [] : [record.worktreeId]
  )

const MAX_CPU_POINTS = 30

/** One line per part of ADEA's memory: its name, how many processes (muted),
 * and its size at the end. */
function AdeaMemoryRows(props: { rows: readonly AdeaMemoryRow[]; note?: string }) {
  return (
    <ul class="dev-resources__list">
      <For each={props.rows}>
        {(row) => (
          <li class="dev-resources__memory-row" data-component={row.component}>
            <span class="dev-resources__memory-label">{row.label}</span>
            <span class="dev-resources__row-detail">· {row.count}</span>
            <span class="dev-resources__spacer" />
            <span
              class="dev-resources__server-memory"
              {...(props.note ? { title: props.note } : {})}
            >
              {formatSize(row.bytes)}
            </span>
          </li>
        )}
      </For>
    </ul>
  )
}

/** An outcome of the pane's own actions, as a toast. */
const showNotice = (message: string) => notifySuccess(message, { key: 'resources-notice' })

export function ResourcesPane(props: ResourcesPaneProps) {
  const runtime = () => props.runtime
  const scope = () => runtime().preferenceScope?.()
  // The Junk & leftovers folder field's typeahead.
  const browseFolders = pathBrowseFor((command) => runtime().execute(command), scope)
  const serviceReady = () => runtime().state().status === 'ready'

  async function execute<T>(
    operation: Parameters<typeof buildDevCommand>[0]['operation'],
    body: Record<string, unknown>,
    resource?: { kind: string; id: string; generation: number }
  ): Promise<T> {
    const activeScope = scope()
    if (!activeScope) throw new Error('unauthenticated')
    const reply = await runtime().execute(
      buildDevCommand({ operation, scope: activeScope, body, ...(resource ? { resource } : {}) })
    )
    if (!reply.ok) throw reply
    return reply.value as T
  }

  const [view, showView] = createSignal<View>({ kind: 'main' })
  // The views share one scroller: each opens at its top, and the list comes back where it was.
  let body: HTMLElement | undefined
  let listScroll = 0
  const setView = (next: View) => {
    if (view().kind === 'main') listScroll = body?.scrollTop ?? 0
    showView(next)
  }
  createEffect(view, ({ kind }) => {
    if (body) body.scrollTop = kind === 'main' ? listScroll : 0
  })
  const [tab, setTab] = createSignal<'servers' | 'storage' | 'usage' | 'janitor'>('servers')
  const [actionError, setActionError] = createSignal<string>()
  createNoticeToast(actionError, { key: 'resources-action' })
  const [stopIntent, setStopIntent] = createSignal<StopIntent>()

  // ── Data ──────────────────────────────────────────────────────────────
  // Reads never suspend and never throw. A suspending read (a first load, or
  // `.latest` before the first answer) throws to the nearest Loading, which
  // is the sheet's: the whole panel was swapped for its pending shape and back,
  // so the sheet looked like it closed while loading and reopened. The pane
  // shows its own loading rows and `sample.error` instead, and a re-read
  // keeps the shown value.
  // Once a host refuses the delta fields, stay on full snapshots for this
  // pane instead of paying a rejected request on every poll.
  let deltaMetricsSupported = true
  const [sample, { refetch: refetchSnapshot }] = createReadResource<
    ResourceSnapshot | undefined,
    boolean
  >(serviceReady, async (ready, { value }) => {
    if (!ready) return undefined
    const request = resourceSnapshotRequest(value)
    if (!deltaMetricsSupported || value === undefined || request.since === undefined) {
      return execute<ResourceSnapshot>('dev.resources.snapshot', {})
    }
    try {
      const incoming = await execute<ResourceSnapshot>('dev.resources.snapshot', request.body)
      return applyResourceSnapshot(value, incoming, request)
    } catch (error) {
      // A host that predates the delta fields rejects them as unknown body
      // keys: resync with the full snapshot and use full reads from now on.
      const failure = commandError(error)
      if (
        failure.code === 'invalid_state' &&
        /body\.(?:metricsSince|metricsEpoch): unknown key/.test(failure.message)
      ) {
        deltaMetricsSupported = false
        return execute<ResourceSnapshot>('dev.resources.snapshot', {})
      }
      throw error
    }
  })
  // A sample that fails keeps the one before it: emptying the sheet closed the clean-up review and
  // ticked again what the person had left out.
  const snapshot = createMemo<ResourceSnapshot | undefined>((shown) => sample() ?? shown)
  createNoticeToast(
    () =>
      sample.error && snapshot() ? `Not updated: ${commandError(sample.error).message}` : undefined,
    { key: 'resources-sample' }
  )
  const [usageRead, { refetch: refetchUsage }] = createReadResource(serviceReady, async (ready) => {
    if (!ready) return undefined
    const { items = [] } = await execute<Page<UsageRecord>>('dev.resources.usage', { limit: 500 })
    // A record is stale when it had already expired as it was read, not by when it is drawn.
    return { items, readAt: Date.now() }
  })
  // As with the sample, a read that fails keeps the rows of the one before it.
  type UsageRead = Readonly<{ items: readonly UsageRecord[]; readAt: number }>
  const usage = createMemo<UsageRead | undefined>((shown) => usageRead() ?? shown)
  const [storedPreferences, { mutate: setStoredPreferences }] = createReadResource(
    serviceReady,
    async (ready) => {
      if (!ready) return undefined
      try {
        const value = await execute<unknown>('dev.resources.preferences', {})
        return isResourcePreferences(value) ? value : undefined
      } catch {
        return undefined
      }
    }
  )
  // A process's worktree counts as deleted only when a list read after the process was seen, to its
  // end, does not name it: a list that failed, was cut short or is older proves nothing.
  const [worktreeList, { refetch: refetchWorktrees }] = createReadResource<
    WorktreeList | undefined,
    boolean
  >(serviceReady, async (ready, { value }) => {
    if (!ready) return undefined
    const asked = processWorktreeIds(snapshot())
    try {
      const items: Worktree[] = []
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        const page: Page<Worktree> = await execute('dev.worktree.list', {
          limit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        })
        items.push(...(page.items ?? []))
        if (cursor !== undefined) cursors.add(cursor)
        cursor = page.nextCursor
      } while (cursor !== undefined && !cursors.has(cursor))
      for (const item of items) rememberedWorktreeTitles.set(item.id, worktreeTitle(item))
      const listed = new Set(items.map((item) => item.id))
      return { items, missing: new Set(asked.filter((id) => !listed.has(id))) }
    } catch {
      return value
    }
  })
  const worktrees = () => worktreeList()?.items
  // A memo, so a list that lands without an answer does not ask for the next one by itself.
  const unprovenSample = createMemo(() => {
    const list = worktreeList()
    const listed = new Set(list?.items.map((item) => item.id))
    return processWorktreeIds(snapshot()).some((id) => !listed.has(id) && !list?.missing.has(id))
      ? snapshot()
      : undefined
  })
  // One read per sample, until every worktree a process names is listed or known to be gone.
  createEffect(unprovenSample, (unproven) => {
    if (unproven && !untrack(() => worktreeList.loading)) void refetchWorktrees()
  })
  const [storageWanted, setStorageWanted] = createSignal(false)
  const [storage, { refetch: refetchStorage }] = createReadResource<
    readonly WorktreeStorageRecord[] | undefined,
    boolean
  >(
    () => (serviceReady() && storageWanted() ? true : undefined),
    async (_wanted, { value }) => {
      try {
        const page = await execute<Page<WorktreeStorageRecord>>('dev.resources.worktreeStorage', {
          limit: 500,
        })
        return Array.isArray(page?.items) ? page.items : value
      } catch {
        return value
      }
    }
  )

  // The janitor scans lazily too: only while its tab is open, and its sizes
  // are a second, bounded request the tab asks for per visible window.
  const [janitorWanted, setJanitorWanted] = createSignal(false)
  // The scan streams in two phases so the sheet never waits on a big home:
  // the fixed junk locations first, then repositories, worktrees and stale
  // folders (stoppable). A newer scan supersedes an older one.
  const [janitorReport, setJanitorReport] = createSignal<JanitorScanReport>()
  const [janitorFailure, setJanitorFailure] = createSignal<unknown>()
  const [janitorSearching, setJanitorSearching] = createSignal<'repositories' | 'stopping'>()
  const janitorScan = createLatest()
  let janitorScanned = false
  async function scanJanitor(): Promise<void> {
    janitorScanned = true
    const latestScan = janitorScan.begin()
    setJanitorFailure(undefined)
    setJanitorSearching(undefined)
    try {
      const junk = await execute<JanitorScanReport>('dev.resources.janitorScan', { phase: 'junk' })
      if (!latestScan()) return
      setJanitorReport(junk)
    } catch (failure) {
      if (latestScan()) setJanitorFailure(failure)
      return
    }
    setJanitorSearching('repositories')
    try {
      const full = await execute<JanitorScanReport>('dev.resources.janitorScan', {
        phase: 'repositories',
      })
      if (latestScan()) setJanitorReport(full)
    } catch {
      // The junk list stays; the note below says the search did not finish.
      if (latestScan()) {
        setJanitorReport((report) =>
          report ? { ...report, discovery: { repositoriesChecked: 0, truncated: true } } : report
        )
      }
    } finally {
      if (latestScan()) setJanitorSearching(undefined)
    }
  }
  async function stopJanitorSearch(): Promise<void> {
    if (janitorSearching() !== 'repositories') return
    setJanitorSearching('stopping')
    try {
      // The running request settles with whatever was found; this just asks.
      await execute<JanitorScanReport>('dev.resources.janitorScan', { phase: 'stop' })
    } catch {
      // The search still ends on its own bounds.
    }
  }
  createEffect(
    () => serviceReady() && janitorWanted(),
    (wanted) => {
      // The scan starts when the janitor becomes wanted; what it reads is not a dependency.
      if (wanted && !janitorScanned) void untrack(scanJanitor)
    }
  )
  const refetchJanitor = () => void scanJanitor()
  const [janitorMeasured, setJanitorMeasured] = createSignal<ReadonlyMap<string, JanitorItem>>(
    new Map()
  )
  const janitorItems = createMemo(() => {
    const report = janitorReport()
    if (!report) return []
    const measured = janitorMeasured()
    return report.items.map((item) => measured.get(item.id) ?? item)
  })
  async function measureJanitor(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    try {
      const page = await execute<JanitorMeasurePage>('dev.resources.janitorMeasure', { ids })
      setJanitorMeasured((current) => {
        const next = new Map(current)
        for (const item of page.items) next.set(item.id, item)
        return next
      })
    } catch {
      // Sizes stay unknown — never fabricated.
    }
  }

  const preferences = (): ResourcePreferencesInput => {
    const stored = storedPreferences()
    return stored ? preferencesInput(stored) : FALLBACK_PREFERENCES
  }

  // Storage is measured lazily: ask for it when the tab or the review needs it.
  createEffect(
    () => ({
      storage: tab() === 'storage' || view().kind === 'cleanup',
      janitor: tab() === 'janitor',
    }),
    (wanted) => {
      if (wanted.storage) setStorageWanted(true)
      if (wanted.janitor) setJanitorWanted(true)
    }
  )

  // Visible sampling: poll while the sheet is open and the page is visible. The
  // next sample waits for this one to settle, so a slow read never stacks up.
  createPoll(
    async () => {
      if (sample.loading || stopIntent()) return
      const records = storage()
      await Promise.all([
        refetchSnapshot(),
        // A read that failed, or a worktree made since, still needs its size.
        storageWanted() && (records === undefined || totals().partial)
          ? refetchStorage()
          : undefined,
      ])
    },
    () => (serviceReady() ? Math.max(2, preferences().sampling.visibleSeconds) * 1000 : false),
    { immediate: false }
  )

  // The host answers within two seconds, with old figures while a slow source is still being read:
  // the tab asks again as its figures expire, until they are current.
  createPoll(
    () =>
      untrack(() => {
        const now = Date.now()
        const expired = usage()?.items.some((record) => Date.parse(record.expiresAt ?? '') <= now)
        return expired && !usageRead.loading ? refetchUsage() : undefined
      }),
    () =>
      serviceReady() && tab() === 'usage'
        ? Math.max(2, preferences().sampling.visibleSeconds) * 1000
        : false
  )

  const refresh = () => {
    void refetchSnapshot()
    void refetchUsage()
    void refetchWorktrees()
    if (storageWanted()) void refetchStorage()
  }

  // ── Derived ───────────────────────────────────────────────────────────
  const current = () => snapshot()
  const groups = createMemo(() =>
    serverGroups({
      snapshot: current(),
      worktrees: worktrees() ?? [],
      missingWorktreeIds: worktreeList()?.missing ?? new Set(),
      alerts: preferences().alerts,
      ...(props.runtimeSessionId ? { currentSessionId: props.runtimeSessionId } : {}),
      rememberedWorktreeTitles,
    })
  )
  // What the Servers tab draws: the same groups, reconciled by id into a store,
  // so a poll that only moved numbers updates those cells in place instead of
  // remounting every section and row every couple of seconds (which also lost
  // focus, hover and the reader's place in the list).
  // Only the group and row wrappers are copied: the large immutable
  // history/cpu arrays and points are shared with the model, whose objects
  // (held by the stop/restart intent) the projection never mutates.
  const drawnGroups = createProjection<ServerGroup[]>(
    () => copyServerGroupsForProjection(groups()),
    [],
    { key: 'id' }
  )
  /** The model's own row for a drawn one, so an action never holds a store proxy. */
  const modelRow = (row: ServerRow): ServerRow =>
    rows().find((candidate) => candidate.id === row.id) ?? storeSnapshot(row)
  const machine = () => current()?.machine
  const memory = createMemo(() => memoryBreakdown(groups(), machine()))
  const adea = createMemo(() => adeaMemory(machine()))
  const storageList = createMemo(() => storageRows(worktrees() ?? [], storage() ?? []))
  const totals = createMemo(() => storageTotals(storageList(), current()?.retainedData ?? []))
  const candidates = createMemo(() =>
    preferences().cleanup.mode === 'off'
      ? []
      : cleanupCandidates({
          groups: groups(),
          worktrees: worktrees() ?? [],
          storage: storageList(),
          preferences: preferences(),
        })
  )
  const attention = createMemo(() => attentionSummary(candidates(), groups()))
  const issues = createMemo(() => attentionIssues(candidates(), groups()))
  const flags = createMemo(() => reviewFlags(groups()))
  const rows = createMemo(() => groups().flatMap((group) => group.rows))
  // A server started in an ADEA terminal is ADEA's here as it is for memory and CPU.
  const adeaPortCount = () =>
    (current()?.ports.filter((port) => port.owner === 'adea').length ?? 0) +
    rows()
      .filter((row) => row.kind === 'foreign' && isAdeaRow(row))
      .reduce((sum, row) => sum + row.ports.length, 0)
  const listenerCount = () =>
    (current()?.ports.filter((port) => port.state === 'observed').length ?? 0) +
    (current()
      ?.foreign?.filter((record) => record.listeningPorts.length > 0)
      .reduce((sum, record) => sum + record.listeningPorts.length, 0) ?? 0)
  const otherPortCount = () => Math.max(0, listenerCount() - adeaPortCount())
  const diskUsedBytes = () => {
    const total = Number(machine()?.diskTotalBytes)
    const free = Number(machine()?.diskFreeBytes)
    return Number.isFinite(total) && Number.isFinite(free) && total > 0
      ? Math.max(0, total - free)
      : undefined
  }
  const adeaCpu = createMemo(() => {
    const values = rows()
      .filter(isAdeaRow)
      .map((row) => row.cpuPercent)
      .filter((value): value is number => value !== undefined)
    return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : undefined
  })
  const [cpuHistory, setCpuHistory] = createSignal<readonly number[]>([])
  createEffect(
    () => machine()?.cpuPercent,
    (value) => {
      if (value === undefined) return
      setCpuHistory((points) => [...points, value].slice(-MAX_CPU_POINTS))
    }
  )
  const foreignNote = () => {
    const snap = current()
    if (!snap) return undefined
    if (preferences().coverage === 'adea') return 'ADEA’s processes only.'
    if (snap.foreign === undefined) return 'Other processes aren’t available here.'
    return undefined
  }
  const detailRow = () => {
    const selected = view()
    if (selected.kind !== 'detail') return undefined
    return rows().find((row) => row.id === selected.rowId)
  }

  // The view on screen (a detail whose row is gone shows the main one) and the rows it lists.
  let content: HTMLDivElement | undefined
  let lastFocused: Element | undefined
  const shownView = createMemo(() => {
    const wanted = view()
    if (wanted.kind !== 'detail') return wanted.kind
    return detailRow() ? `detail:${wanted.rowId}` : 'main'
  })
  createEffect(
    () => ({
      view: shownView(),
      rows: rows()
        .map((row) => row.id)
        .join('\n'),
    }),
    (next, previous) => {
      if (!previous || !content) return
      if (previous.view !== next.view) restoreSheetFocus(content, previous.view)
      // A poll drops rows at any time: it moves the keys only when they were on one of them.
      else if (lastFocused && !lastFocused.isConnected) restoreSheetFocus(content)
    }
  )

  // ── Actions ───────────────────────────────────────────────────────────
  const openPreview = (url: string) => {
    if (props.openExternal) {
      void Promise.resolve(props.openExternal(url)).catch((caught: unknown) =>
        setActionError(
          caught instanceof Error
            ? `Could not open the preview: ${caught.message}`
            : 'Could not open the preview.'
        )
      )
      return
    }
    if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer')
  }
  const openSession = (row: OwnedServerRow) => {
    const runtimeSessionId = row.record.runtimeSessionId
    if (!runtimeSessionId) return
    props.onOpenSession?.({
      runtimeSessionId,
      ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
    })
  }

  const openStop = (row: ServerRow) => {
    setActionError(undefined)
    setStopIntent({ mode: 'stop', row })
  }
  const openRestart = (row: ServerRow) => {
    setActionError(undefined)
    setStopIntent({ mode: 'restart', row })
  }
  const actionDone = (message: string, stopped: boolean) => {
    setStopIntent(undefined)
    if (stopped) showNotice(message)
    else notifyError(message, { key: 'resources-notice' })
    void refetchSnapshot()
  }

  let saveTimer: ReturnType<typeof setTimeout> | undefined
  const [savingSettings, setSavingSettings] = createSignal(false)
  const [settingsError, setSettingsError] = createSignal<string>()
  const [draft, setDraft] = createSignal<ResourcePreferencesInput>()
  const settingsValue = () => draft() ?? preferences()
  let unsaved: ResourcePreferencesInput | undefined
  const saveUnsaved = () => {
    clearTimeout(saveTimer)
    const next = unsaved
    unsaved = undefined
    if (next) void saveSettings(next)
  }
  // Closing the sheet saves the change still waiting for its pause.
  onCleanup(saveUnsaved)
  function changeSettings(next: ResourcePreferencesInput): void {
    setDraft(next)
    setSettingsError(undefined)
    unsaved = next
    clearTimeout(saveTimer)
    saveTimer = setTimeout(saveUnsaved, 400)
  }
  // One save at a time: each one names the version that the save before it stored.
  let lastSave: Promise<unknown> = Promise.resolve()
  function saveSettings(next: ResourcePreferencesInput): Promise<boolean> {
    const save = lastSave.then(() => writeSettings(next))
    lastSave = save
    return save
  }
  // A newer change made while this one was being saved stays on screen.
  const settleDraft = (saved: ResourcePreferencesInput) =>
    setDraft((shown) => (shown === saved ? undefined : shown))
  async function writeSettings(next: ResourcePreferencesInput): Promise<boolean> {
    const stored = storedPreferences()
    if (!stored) return false
    setSavingSettings(true)
    try {
      const saved = await execute<ResourcePreferences>('dev.resources.preferencesUpdate', {
        expectedVersion: stored.version,
        preferences: next,
      })
      if (isResourcePreferences(saved)) setStoredPreferences(saved)
      settleDraft(next)
      void refetchSnapshot()
      return true
    } catch (error) {
      const failure = commandError(error)
      setSettingsError(
        failure.code === 'stale_version'
          ? 'Settings changed somewhere else; showing the latest.'
          : failure.message
      )
      settleDraft(next)
      try {
        const latest = await execute<unknown>('dev.resources.preferences', {})
        if (isResourcePreferences(latest)) setStoredPreferences(latest)
      } catch {
        // Keep what is shown; the error explains why it did not save.
      }
      return false
    } finally {
      setSavingSettings(false)
    }
  }

  /** Folders the owner asked the Junk & leftovers search to look through:
   * saved right away, then the scan runs again so they take effect. */
  async function changeSearchFolders(folders: readonly string[]): Promise<void> {
    const saved = await saveSettings({ ...preferences(), janitorSearchFolders: folders })
    if (!saved) {
      notifyError(settingsError() ?? 'Could not save the search folders.', {
        key: 'resources-notice',
      })
      return
    }
    setJanitorMeasured(new Map())
    void refetchJanitor()
  }

  return (
    // The panel geometry (edge docking, overlay z-order, the pinned bands)
    // belongs to the shared Sheet; the host only widens the inset panel so the
    // server table fits. The published inset cap keeps it inside the window.
    <SheetContent
      side="end"
      data-resources-sheet=""
      // No second fade: the panel takes the pending one's place (resources-pane.css).
      data-replaces-pending={props.replacesPending ? '' : undefined}
      closeLabel="Close runtime resources"
      restoreFocusRef={() => props.restoreFocusTo}
    >
      {/* Pinned title band (#1082's muted header): the title, the coverage
          line, and the refresh and settings actions. The refresh action
          belongs beside the title, vertically centered with it, not pushed to
          the far edge next to the sheet's close button (the published header
          already reserves that corner). */}
      <SheetHeader>
        <div class="dev-resources__header">
          <div class="dev-resources__row-main">
            <div class="dev-resources__title-row">
              <SheetTitle>Runtime resources</SheetTitle>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Refresh resources"
                tooltip={
                  serviceReady()
                    ? 'Refresh runtime resources'
                    : 'Connect a runtime to refresh resources'
                }
                disabled={!serviceReady()}
                onClick={refresh}
              >
                <RefreshCw aria-hidden="true" />
              </ActionButton>
            </div>
            <span class="dev-resources__row-detail">
              {preferences().coverage === 'machine' ? 'This machine' : 'ADEA only'}
              <Show when={current()}>
                {' '}
                · sampled every {preferences().sampling.visibleSeconds} s
              </Show>
            </span>
          </div>
          <span class="dev-resources__header-actions">
            <ActionButton
              type="button"
              variant={view().kind === 'settings' ? 'subtle' : 'ghost'}
              size="icon-sm"
              aria-label="Resource settings"
              data-opens="settings"
              tooltip={
                serviceReady()
                  ? 'Alerts, clean-up, and protected processes'
                  : 'Connect a runtime to change resource settings'
              }
              disabled={!serviceReady()}
              aria-pressed={view().kind === 'settings' ? 'true' : 'false'}
              onClick={() =>
                setView(view().kind === 'settings' ? { kind: 'main' } : { kind: 'settings' })
              }
            >
              <SlidersHorizontal aria-hidden="true" />
            </ActionButton>
          </span>
        </div>
      </SheetHeader>

      {/* The sheet never scrolls sideways as a whole: a part too wide for it (the tab strip, a
          legend) scrolls on its own line. */}
      <SheetBody class="overflow-x-hidden" ref={(element: HTMLElement) => (body = element)}>
        <div
          ref={(element) => (content = element)}
          onFocusIn={(event) => (lastFocused = event.target)}
          class="dev-resources"
          role="region"
          aria-label="Runtime resources"
        >
          <Show
            when={serviceReady()}
            fallback={<p class="dev-resources__unavailable">Runtime unavailable</p>}
          >
            <Show when={sample.error && !current()}>
              <Empty>
                <EmptyDescription>{commandError(sample.error).message}</EmptyDescription>
              </Empty>
            </Show>
            <Show
              when={current()}
              fallback={
                <Show when={!sample.error}>
                  {/* The same rows as the sheet's pending body, so nothing jumps between them. */}
                  <LoadingSkeleton label="Loading" count={6} />
                </Show>
              }
            >
              <Switch>
                <Match when={view().kind === 'settings'}>
                  <ResourceSettings
                    preferences={settingsValue()}
                    editable={storedPreferences() !== undefined}
                    saving={savingSettings()}
                    {...(settingsError() ? { error: settingsError() } : {})}
                    onChange={changeSettings}
                    onBack={() => setView({ kind: 'main' })}
                  />
                </Match>
                <Match when={view().kind === 'cleanup'}>
                  <CleanupReview
                    candidates={candidates()}
                    flagged={flags()}
                    run={execute}
                    mode={preferences().cleanup.mode}
                    onBack={() => setView({ kind: 'main' })}
                    onStop={openStop}
                    onOpenSettings={() => setView({ kind: 'settings' })}
                    onFinished={(message) => {
                      showNotice(message)
                      setView({ kind: 'main' })
                      refresh()
                    }}
                  />
                </Match>
                <Match when={detailRow()}>
                  {(row) => (
                    <ServerDetail
                      row={row()}
                      busy={stopIntent() !== undefined}
                      alerts={preferences().alerts}
                      now={Date.parse(current()?.observedAt ?? '') || Date.now()}
                      onBack={() => setView({ kind: 'main' })}
                      onStop={openStop}
                      onRestart={openRestart}
                      onOpenPreview={openPreview}
                      {...(props.onOpenSession ? { onOpenSession: openSession } : {})}
                    />
                  )}
                </Match>
                <Match when={true}>
                  {/* The machine's memory leads: it is what decides whether the
                      machine is struggling. ADEA's share follows as one row that
                      opens to the per-part detail (collapsed by default). */}
                  <div class="dev-resources__hero">
                    <Show
                      when={memory().totalBytes !== undefined && memory().usedBytes !== undefined}
                      fallback={
                        <div class="dev-resources__hero-line">
                          <HeroSize bytes={memory().adeaBytes} />
                          <span class="dev-resources__row-detail">memory used by ADEA</span>
                        </div>
                      }
                    >
                      <div class="dev-resources__hero-line">
                        <HeroSize bytes={memory().usedBytes} />
                        <span class="dev-resources__row-detail">
                          of {formatSize(memory().totalBytes)} memory in use
                        </span>
                      </div>
                      <SegmentBar
                        label={`Memory: ADEA ${formatSize(memory().adeaBytes)}, dev tools ${formatSize(memory().elsewhereBytes)}, other apps ${formatSize(memory().otherBytes)}, free ${formatSize(memory().freeBytes)}`}
                        parts={[
                          { value: memory().adeaBytes, tone: 'adea' },
                          { value: memory().elsewhereBytes, tone: 'elsewhere' },
                          { value: memory().otherBytes, tone: 'other' },
                          { value: memory().freeBytes, tone: 'free' },
                        ]}
                      />
                      <div class="dev-resources__legend">
                        <span class="dev-resources__legend-item">
                          <Swatch tone="adea" />
                          ADEA{' '}
                          <span class="dev-resources__legend-value">
                            {formatSize(memory().adeaBytes)}
                          </span>
                        </span>
                        <span
                          class="dev-resources__legend-item"
                          title="Servers and developer tools in Servers & apps that ADEA didn’t start"
                        >
                          <Swatch tone="elsewhere" />
                          Dev tools{' '}
                          <span class="dev-resources__legend-value">
                            {formatSize(memory().elsewhereBytes)}
                          </span>
                        </span>
                        <span class="dev-resources__legend-item">
                          <Swatch tone="other" />
                          Other apps{' '}
                          <span class="dev-resources__legend-value">
                            {formatSize(memory().otherBytes)}
                          </span>
                        </span>
                        <span class="dev-resources__legend-item">
                          <Swatch tone="free" />
                          Free{' '}
                          <span class="dev-resources__legend-value">
                            {formatSize(memory().freeBytes)}
                          </span>
                        </span>
                      </div>
                    </Show>
                    <div class="dev-resources__adea-usage">
                      <Collapsible>
                        <CollapsibleTrigger
                          disabled={adea().app.length === 0 && adea().runs.length === 0}
                        >
                          <Swatch tone="adea" />
                          <span class="dev-resources__adea-name">ADEA</span>
                          <span
                            class="dev-resources__adea-value"
                            {...(adea().note ? { title: adea().note } : {})}
                          >
                            {formatSize(memory().adeaBytes ?? adea().appBytes)}
                          </span>
                          <span class="dev-resources__row-detail dev-resources__truncate">
                            <Show when={adea().appBytes !== undefined}>
                              {formatSize(adea().appBytes)} app
                            </Show>
                            <Show when={adea().runsBytes}>
                              {(runs) => <> · {formatSize(runs())} for what it runs</>}
                            </Show>
                          </span>
                          <span class="dev-resources__spacer" />
                          <ChevronDown class="dev-resources__chevron" aria-hidden="true" />
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                          <div class="dev-resources__adea-memory">
                            <AdeaMemoryRows
                              rows={adea().app}
                              {...(adea().note ? { note: adea().note } : {})}
                            />
                            <Show when={adea().runs.length > 0}>
                              <Text as="h3" variant="overline">
                                What ADEA runs
                              </Text>
                              <AdeaMemoryRows
                                rows={adea().runs}
                                {...(adea().note ? { note: adea().note } : {})}
                              />
                            </Show>
                          </div>
                        </CollapsibleContent>
                      </Collapsible>
                    </div>
                  </div>

                  <div class="dev-resources__tiles">
                    <div class="dev-resources__tile">
                      <span class="dev-resources__row-detail dev-resources__tile-label">
                        <Cpu class="dev-resources__tile-icon" data-tone="cpu" aria-hidden="true" />
                        CPU (ADEA)
                      </span>
                      <span class="dev-resources__tile-line">
                        <span class="dev-resources__tile-value">{formatPercent(adeaCpu())}</span>
                        <Sparkline values={cpuHistory()} tone="cpu" />
                      </span>
                      <span class="dev-resources__row-detail">
                        Machine {formatPercent(machine()?.cpuPercent)}
                      </span>
                    </div>
                    <div class="dev-resources__tile">
                      <span class="dev-resources__row-detail dev-resources__tile-label">
                        <Network
                          class="dev-resources__tile-icon"
                          data-tone="ports"
                          aria-hidden="true"
                        />
                        Ports
                      </span>
                      <span class="dev-resources__tile-value">{listenerCount()}</span>
                      <SegmentBar
                        label={`Ports: ${adeaPortCount()} ADEA, ${otherPortCount()} other`}
                        parts={[
                          { value: adeaPortCount(), tone: 'adea' },
                          { value: otherPortCount(), tone: 'elsewhere' },
                        ]}
                      />
                      <span class="dev-resources__row-detail">
                        {adeaPortCount()} ADEA · {otherPortCount()} other
                      </span>
                    </div>
                    <div class="dev-resources__tile">
                      <span class="dev-resources__row-detail dev-resources__tile-label">
                        <HardDrive
                          class="dev-resources__tile-icon"
                          data-tone="storage"
                          aria-hidden="true"
                        />
                        Storage (ADEA)
                      </span>
                      <span class="dev-resources__tile-value">
                        {formatSize(totals().totalBytes)}
                      </span>
                      <Show when={diskUsedBytes() !== undefined}>
                        <SegmentBar
                          label={`Disk: ${formatSize(diskUsedBytes())} used, ${formatSize(Number(machine()?.diskFreeBytes))} free`}
                          parts={[
                            { value: diskUsedBytes(), tone: 'build' },
                            { value: Number(machine()?.diskFreeBytes), tone: 'free' },
                          ]}
                        />
                      </Show>
                      <span class="dev-resources__row-detail">
                        <Show when={machine()?.diskFreeBytes} fallback="Open Storage to measure">
                          {formatSize(Number(machine()?.diskFreeBytes))} free on disk
                        </Show>
                      </span>
                    </div>
                  </div>

                  <div
                    class={
                      attention().count > 0 || attention().leaking.length > 0
                        ? 'dev-resources__attention'
                        : 'sr-only'
                    }
                    role="status"
                  >
                    <Show when={attention().count > 0 || attention().leaking.length > 0}>
                      <TriangleAlert
                        class="dev-resources__icon dev-resources__icon--warning"
                        aria-hidden="true"
                      />
                      <span class="dev-resources__row-main">
                        <span class="dev-resources__row-title">
                          <Show
                            when={attention().count > 0}
                            fallback={`${attention().leaking.length} ${attention().leaking.length === 1 ? 'thing needs' : 'things need'} a look`}
                          >
                            {attention().count} {attention().count === 1 ? 'thing' : 'things'} can
                            be cleaned up
                            <Show when={attention().diskBytes}>
                              {' '}
                              · frees about {formatSize(attention().diskBytes)}
                            </Show>
                          </Show>
                        </span>
                        <span class="dev-resources__row-detail">
                          {issues().length > 0
                            ? issues().join(' · ')
                            : 'Review before anything is stopped or deleted'}
                        </span>
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-opens="cleanup"
                        onClick={() => setView({ kind: 'cleanup' })}
                      >
                        Review
                      </Button>
                    </Show>
                  </div>

                  <Tabs
                    value={tab()}
                    onChange={(value) => setTab(value as 'servers' | 'storage' | 'usage')}
                  >
                    <TabsList aria-label="Resources" scrollable>
                      <TabsTrigger value="servers">
                        Servers &amp; apps
                        <span class="text-xs text-muted-foreground tabular-nums">
                          {rows().length}
                        </span>
                      </TabsTrigger>
                      <TabsTrigger value="storage">
                        Storage
                        <Show
                          when={totals().totalBytes !== undefined}
                          fallback={
                            <span class="text-xs text-muted-foreground tabular-nums">
                              {storageList().length}
                            </span>
                          }
                        >
                          <span class="text-xs text-muted-foreground tabular-nums">
                            {formatSize(totals().totalBytes)}
                          </span>
                        </Show>
                      </TabsTrigger>
                      <TabsTrigger value="janitor">Junk &amp; leftovers</TabsTrigger>
                      <TabsTrigger value="usage">Agents &amp; usage</TabsTrigger>
                    </TabsList>
                    <TabsContent value="servers">
                      <ServersTab
                        groups={drawnGroups}
                        {...(foreignNote() ? { foreignNote: foreignNote() } : {})}
                        actions={{
                          busy: stopIntent() !== undefined,
                          onDetails: (row) => setView({ kind: 'detail', rowId: row.id }),
                          onStop: (row) => openStop(modelRow(row)),
                          onRestart: (row) => openRestart(modelRow(row)),
                        }}
                      />
                    </TabsContent>
                    <TabsContent value="storage">
                      <StorageTab
                        rows={storageList()}
                        totals={totals()}
                        retained={current()?.retainedData ?? []}
                        available={storage() !== undefined || storage.loading}
                        {...(machine()?.diskFreeBytes !== undefined
                          ? { diskFreeBytes: Number(machine()?.diskFreeBytes) }
                          : {})}
                      />
                    </TabsContent>
                    <TabsContent value="janitor">
                      <Show
                        when={janitorReport()}
                        fallback={
                          <Show
                            when={!janitorFailure()}
                            fallback={
                              <Empty>
                                <EmptyDescription>
                                  {commandError(janitorFailure()).message}
                                </EmptyDescription>
                              </Empty>
                            }
                          >
                            <Spinner size="inline" label="Scanning the usual suspects" />
                          </Show>
                        }
                      >
                        {(report) => (
                          <Loading fallback={<LoadingSkeleton label="Loading" />}>
                            <JanitorTab
                              report={report()}
                              items={janitorItems()}
                              searching={janitorSearching()}
                              onStopSearch={() => void stopJanitorSearch()}
                              run={execute}
                              onMeasure={(ids) => measureJanitor(ids)}
                              onRefresh={() => {
                                setJanitorMeasured(new Map())
                                void refetchJanitor()
                              }}
                              onDone={(message) => showNotice(message)}
                              searchFolders={preferences().janitorSearchFolders ?? []}
                              canEditFolders={storedPreferences() !== undefined}
                              onChangeFolders={(folders) => void changeSearchFolders(folders)}
                              {...(props.pickFolder ? { pickFolder: props.pickFolder } : {})}
                              browse={browseFolders}
                            />
                          </Loading>
                        )}
                      </Show>
                    </TabsContent>
                    <TabsContent value="usage">
                      <UsageTab cards={usageCards(usage()?.items ?? [], usage()?.readAt ?? 0)} />
                    </TabsContent>
                  </Tabs>
                </Match>
              </Switch>
            </Show>
          </Show>
        </div>
      </SheetBody>

      {/* Pinned action band (#1082's muted footer): the clean-up section is
          the sheet's decision, so it stays reachable while the body scrolls.
          It belongs to the main view only — the drill-in reviews carry their
          own action rows. */}
      <Show when={serviceReady() && view().kind === 'main' && current()}>
        <SheetFooter class="justify-between">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={preferences().cleanup.mode === 'off'}
            data-opens="cleanup"
            onClick={() => setView({ kind: 'cleanup' })}
          >
            <Sparkles aria-hidden="true" />
            Clean up
            <Show when={attention().count > 0}>
              <DotBadge />
              <span class="visually-hidden">
                {attention().count === 1
                  ? '1 item to clean up'
                  : `${attention().count} items to clean up`}
              </span>
            </Show>
          </Button>
          <span class="dev-resources__row-detail">
            {preferences().cleanup.mode === 'off'
              ? 'Clean-up suggestions are off'
              : 'Clean-up asks first'}
          </span>
        </SheetFooter>
      </Show>

      <StopDialog
        intent={stopIntent()}
        run={execute}
        onClose={() => setStopIntent(undefined)}
        onDone={actionDone}
      />
    </SheetContent>
  )
}
