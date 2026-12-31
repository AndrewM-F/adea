/*
 * Browser pane: the right-side Browser/Devices utility's browser half.
 *
 * Composition (URL bar draft semantics, screenshot/mini-preview toggles and
 * profile menu) is substantially translated from t3code's
 * PreviewChromeRow/PreviewMoreMenu/ThreadPreviewMiniPlayer (MIT, revision
 * 77bca8b2d76a1f42552e5eee7d277fcb1160347a) to Solid; the toolbar is laid out
 * like Zed's browser (back, forward and reload; a centred address field with
 * its site menu; free-size viewport, element picker and a More menu), with the
 * free-size bar under it. The lane identity strip implements the Dev Runtime
 * spec's lane display rules.
 * Every host interaction rides DevRuntimeService commands — no desktop
 * imports, and unavailable capability renders as typed states. See NOTICE
 * and docs/research/dev-view-donor-audit.md.
 */
import { matchShortcut } from '../shortcuts'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import type {
  BrowserAnnotation,
  BrowserCapture,
  BrowserInspection,
  BrowserLane,
  BrowserTarget,
  DevError,
  DevStreamGrant,
  PortRecord,
  ProfilePolicy,
  Scope,
  ScreenshotRef,
} from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import '@adea-ai/app-ui/dev-view.css'
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Copy,
  Cookie,
  Ellipsis,
  ExternalLink,
  FileDown,
  FileImage,
  Layers,
  MessageSquarePlus,
  MonitorSmartphone,
  MousePointerClick,
  PictureInPicture2,
  RotateCw,
  SlidersHorizontal,
  SquarePen,
  SquareTerminal,
} from '@lucide/solid'
import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js'
import { type ComponentProps } from '@solidjs/web'

import './browser-pane.css'
import { createFocusKeeper } from '../focus-return'
import { createShownResource, sameKey } from '../shown-resource'
import type { DevRuntimeService } from '../platform'
import { createLatest, createPageVisible } from '../polling'
import {
  createDevUtilityFenceSource,
  devUtilityContextKey,
  DevUtilityContextChangedError,
  hasDevUtilitySession,
  isDevUtilityContextChanged,
  type DevUtilityContextReader,
  type DevUtilityFence,
  withStandaloneBrowserSession,
} from '../utility-context'
import { commandError, executeDevUtilityCommand, readDevUtilityCommand } from '../utility-command'
import { resolveAnnotationSubmission } from './annotation-model'
import {
  MAX_NOTE_LENGTH,
  NUDGE_FINE_STEP,
  type AnnotationDraft,
  type AnnotationPoint,
  type AnnotationRectDraft,
  type AnnotationSurfaceTool,
  annotationDisabledReason,
  annotationRequest,
  describeAnnotationResult,
  describeDraft,
  dragRegion,
  isRegionSubmittable,
  nudgeRegion,
} from './annotation-surface-model'
import { CookieImportPanel } from './cookie-import-panel'
import {
  buildBrowserNavigationRequest,
  displayBrowserUrl,
  resolveBrowserAddress,
  buildPortNavigationRequest,
  type BrowserNavigationRequest,
} from './navigation-model'
import { isLoopbackHost, mergeServers, type PreviewableServer } from './ports-model'
import { MiniPreview } from './mini-preview'
import { streamStatsLabel, type StreamStats } from './browser-latency'
import { BrowserViewport } from './browser-viewport'
import {
  advanceDiagnosticsTail,
  DIAGNOSTICS_PAGE_LIMIT,
  DIAGNOSTICS_POLL_MS,
  type DiagnosticsTail,
} from './diagnostics-tail'
import {
  LANE_CONTROL_LABEL,
  LANE_KIND_LABEL,
  LANE_KINDS,
  LANE_STATE_LABEL,
} from './lane-kind-label'
import {
  EMPTY_BROWSER_HISTORY,
  canGoBack,
  canGoForward,
  cancelBrowserHistoryStep,
  stepBrowserHistory,
  visitBrowserHistory,
  type BrowserHistory,
} from './browser-history'
import {
  FREE_VIEWPORT_KINDS,
  FREE_VIEWPORT_ZOOMS,
  clampFreeViewportSide,
  freeViewportFor,
  freeViewportRequest,
  parseFreeViewportZoom,
  type FreeViewport,
  type FreeViewportKind,
} from './free-viewport'
import { exportCanvasPdf, exportCanvasPng, pageExportName } from './page-export'
import {
  AnnotationBatchBar,
  BrowserCaptureMenu,
  SendTargetPicker,
  chordText,
  chordTooltip,
  createSendToChat,
  type CaptureMode,
} from './send-to-chat'
import { CHAT_IMAGE_BYTES, capturedElementOf, elementTerminalText } from './send-to-chat-model'
import { AnnotationSurface } from '@adea-ai/ui/components/ui/annotation-surface'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ListRowControl } from '@adea-ai/ui/components/composites/list-row'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Toolbar, ToolbarGroup, ToolbarInput } from '@adea-ai/ui/components/ui/toolbar'
import { Label } from '@adea-ai/ui/components/ui/label'
import { statusDotVariants } from '@adea-ai/ui/components/ui/status-chip'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { dispatchInsertText, findInsertTextReceiver } from '../insert-text'
import { ToolbarActionButton } from '../toolbar-action-button'

/** A page another surface asks the pane to show; a new `seq` opens it again. */
export type BrowserOpenRequest = Readonly<{ url: string; seq: number }>

export type BrowserPaneProps = {
  context: DevUtilityContextReader
  /** Opens this page in the active lane once one is ready (the Design view's canvases). */
  openRequest?: () => BrowserOpenRequest | undefined
  /**
   * Whether the pane is on screen. A host that keeps the pane mounted while its tab is hidden
   * passes false then, and the console tool stops reading until it shows again (adea#366).
   * Absent, the pane counts as shown.
   */
  visible?: () => boolean
}

type LanePage = {
  contextKey?: string
  items: readonly BrowserLane[]
  nextCursor?: string
}
type TargetsPage = { contextKey?: string; items: readonly BrowserTarget[] }
type PortsPage = { contextKey?: string; items: readonly PortRecord[] }
type DiagnosticsPage = {
  contextKey?: string
  laneId?: string
  laneGeneration?: number
  /** The host ring the rows came from (adea#366). */
  epoch?: string
  items: readonly {
    id: string
    level: string
    category: string
    message: string
  }[]
}
type ShownDiagnosticsPage = DiagnosticsPage & {
  tail?: DiagnosticsTail<DiagnosticsPage['items'][number]>
}
type ScreenshotContext = {
  runtime: DevRuntimeService
  runtimeStatus: string
  contextRevision: number
  scopeKey?: string
  requestedSessionId?: string
  laneId?: string
  laneScopeKey?: string
  laneSessionId?: string
  laneGeneration?: number
  targetId?: string
  targetUrl?: string
  targetTitle?: string
  targetType?: BrowserTarget['type']
  viewportKey: string
  canCapture: boolean
}
type ScreenshotPaneResult = {
  reference: ScreenshotRef
  contextKey: string
  runtime: DevRuntimeService
}
async function copyPicked(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(`Copied ${what}`)
  } catch {
    toast.error(`Could not copy the ${what}`)
  }
}

let refusedDownloadToast: number | undefined
/** Says once per attempt that a pane saves no files; a page that keeps trying never stacks them. */
function announceRefusedDownload(): void {
  if (refusedDownloadToast !== undefined) toast.dismiss(refusedDownloadToast)
  refusedDownloadToast = toast.info('Downloads are off in browser panes', {
    description: 'To save files, choose Open in default browser from the More menu.',
  })
}

type AppliedResponsiveViewport = Readonly<{
  laneId: string
  generation: number
  kind: FreeViewportKind
  width: number
  height: number
  deviceScaleFactor: number
  mobile: boolean
}>

/** A typed failure as the pane's toasts word it: its code, then its message. */
function describeError(error: DevError | undefined): string | undefined {
  return error ? `${error.code}: ${error.message}` : undefined
}

function browserScopeKey(value: Scope | undefined): string | undefined {
  return value
    ? JSON.stringify([value.accountId, value.workspaceId, value.runtimeNodeId])
    : undefined
}

function screenshotContextKey(context: ScreenshotContext): string {
  return JSON.stringify([
    context.runtimeStatus,
    context.contextRevision,
    context.scopeKey,
    context.requestedSessionId,
    context.laneId,
    context.laneScopeKey,
    context.laneSessionId,
    context.laneGeneration,
    context.targetId,
    context.targetUrl,
    context.targetTitle,
    context.targetType,
    context.viewportKey,
  ])
}

function sameScreenshotContext(left: ScreenshotContext, right: ScreenshotContext): boolean {
  return (
    left.runtime === right.runtime && screenshotContextKey(left) === screenshotContextKey(right)
  )
}

function BrowserAction(
  props: Omit<ComponentProps<typeof ActionButton>, 'type' | 'variant' | 'size'>
) {
  return (
    <ToolbarActionButton
      type="button"
      variant="outline"
      size="icon-sm"
      {...props}
      tooltip={props.tooltip}
    />
  )
}

function BrowserSectionLabel(props: { children: string }) {
  return (
    <Text variant="overline" class="mt-1.5 mx-2 block">
      {props.children}
    </Text>
  )
}

type DevTool = 'console' | 'inspect' | 'lanes'

export function BrowserPane(props: BrowserPaneProps) {
  // No running session: the browser files its lanes under the workspace on this device.
  const utilityContext = createMemo(() => withStandaloneBrowserSession(props.context()))
  const runtime = () => utilityContext().runtime
  const scope = () => utilityContext().scope
  const fences = createDevUtilityFenceSource(utilityContext)
  onCleanup(() => fences.dispose())
  const [activeLaneId, setActiveLaneId] = createSignal<string | undefined>(undefined)
  /** The developer tool open under the URL bar; none keeps the whole pane for the page. */
  const [devTool, setDevTool] = createSignal<DevTool>()
  const [streamStats, setStreamStats] = createSignal<StreamStats>()
  /** Bumped when the page should take the pane's whole size again (free size turned off). */
  const [refitKey, setRefitKey] = createSignal(0)
  /** The element picker: hovering the page outlines elements, a click picks one. */
  const [picking, setPicking] = createSignal(false)
  const toggleDevTool = (tool: DevTool) => {
    const next = devTool() === tool ? undefined : tool
    setDevTool(next)
    // Inspect opens straight into picking; leaving it stops.
    setPicking(next === 'inspect')
  }
  /** The free-size viewport while it is on; off, the page fills the pane and follows its size. */
  const [freeViewport, setFreeViewport] = createSignal<FreeViewport>()
  /** Each lane's visited pages, for Back and Forward. */
  const [histories, setHistories] = createSignal<ReadonlyMap<string, BrowserHistory>>(new Map())
  /** The canvas the page is drawn on, for Export PNG and PDF. */
  let pageCanvas: HTMLCanvasElement | undefined
  let moreButtonRef: HTMLElement | undefined
  const [paneError, writeError] = createSignal<DevError | undefined>(undefined)
  let errorRevision = 0
  function setError(value: DevError | undefined): void {
    errorRevision += 1
    writeError(value)
  }
  const [urlDraft, setUrlDraft] = createSignal('')
  const [urlFocused, setUrlFocused] = createSignal(false)
  let urlInput: HTMLInputElement | undefined
  const [miniPreviewOpen, setMiniPreviewOpen] = createSignal(false)
  const [cookiesOpen, setCookiesOpen] = createSignal(false)
  const [appliedViewports, setAppliedViewports] = createSignal<
    ReadonlyMap<string, AppliedResponsiveViewport>
  >(new Map())
  const [inspectionSelector, setInspectionSelector] = createSignal('')
  const [inspectionResult, setInspectionResult] = createSignal<{
    laneId: string
    generation: number
    targetId: string
    value: BrowserInspection
  }>()
  const [inspectionBusy, setInspectionBusy] = createSignal(false)
  const inspectionRequest = createLatest()
  const [screenshotResult, setScreenshotResult] = createSignal<ScreenshotPaneResult>()
  const [screenshotError, setScreenshotError] = createSignal<DevError>()
  const [screenshotBusy, setScreenshotBusy] = createSignal(false)
  const screenshotRequest = createLatest()
  const latestViewportRequests = new Map<string, number>()
  const presetsInFlight = new Set<string>()
  /**
   * A free size refused as stale while it was out, by lane: the generation the refresh found and
   * the size that was refused. The lane's new generation reaches the free-size effect after the
   * refused request settles, so the effect would otherwise send that same size again at once,
   * where the request still in flight used to hold it back. A new size, or another lane, sends.
   */
  const refusedAsStale = new Map<string, { generation: number; free: FreeViewport }>()
  let screenshotMounted = true

  // ── Annotation frame (#718) ────────────────────────────────────────────────
  // The surface is pixel-free by spec: the region is normalized viewport
  // geometry, and the host captures the screenshot when the annotation is
  // submitted, binding the reply's screenshotId to the frame it captured.
  const [annotateMode, setAnnotateMode] = createSignal(false)
  const [annotateTool, setAnnotateTool] = createSignal<AnnotationSurfaceTool>('region')
  const [regionDraft, setRegionDraft] = createSignal<AnnotationRectDraft>()
  const [dragPoints, setDragPoints] = createSignal<{
    start: AnnotationPoint
    current: AnnotationPoint
  }>()
  const [noteAnchor, setNoteAnchor] = createSignal<AnnotationPoint>()
  const [noteText, setNoteText] = createSignal('')
  const [annotationResult, setAnnotationResult] = createSignal<BrowserAnnotation>()
  const [annotationError, setAnnotationError] = createSignal<DevError>()
  const [annotationBusy, setAnnotationBusy] = createSignal(false)
  const [annotationInteractionEpoch, setAnnotationInteractionEpoch] = createSignal(0)
  // Latest-wins guards (unmount retires them): a newer request, or a context
  // change that clears the draft, drops an older reply.
  const annotationRequestGuard = createLatest()

  const liveRegion = (): AnnotationRectDraft | undefined => {
    const drag = dragPoints()
    return drag ? dragRegion(drag.start, drag.current) : regionDraft()
  }

  const activeDraft = (): AnnotationDraft | undefined => {
    if (annotateTool() === 'region') return liveRegion()
    const anchor = noteAnchor()
    const text = noteText().trim()
    return anchor && text.length > 0 ? { kind: 'text', ...anchor, text } : undefined
  }

  const annotateReason = () =>
    annotationDisabledReason({
      serviceReady: runtime().state().status === 'ready',
      targetsLoading: targets.loading,
      hasLane: Boolean(activeLane()),
      laneState: activeLane()?.state,
      laneKind: activeLane()?.kind,
      automationOwner: activeLane()?.automationOwner,
      hasPageTarget: Boolean(activePageTarget()),
    })

  function clearAnnotationDraft(): void {
    annotationRequestGuard.invalidate()
    setAnnotationInteractionEpoch((epoch) => epoch + 1)
    setAnnotationBusy(false)
    setDragPoints(undefined)
    setRegionDraft(undefined)
    setNoteAnchor(undefined)
    setNoteText('')
    setAnnotationError(undefined)
  }

  function exitAnnotateMode(): void {
    clearAnnotationDraft()
    setAnnotateMode(false)
    moreButtonRef?.focus()
  }

  // Submitting, discarding and sending turn off or remove their own buttons: back to the frame.
  let annotateSection: HTMLElement | undefined
  const annotateFocus = createFocusKeeper(() =>
    annotateSection?.querySelector<HTMLElement>('[role="application"], [tabindex="0"]')?.focus()
  )

  function handleSurfaceKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      if (activeDraft() || noteAnchor()) {
        clearAnnotationDraft()
        return
      }
      exitAnnotateMode()
      return
    }
    // Escape can retire a pending draft; other keys cannot alter its geometry.
    if (annotationBusy() || annotateReason()) return
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      void submitAnnotation()
      return
    }
    {
      if (matchShortcut(event, 'focus.annotate-region')) {
        event.preventDefault()
        setAnnotateTool('region')
        return
      }
      if (matchShortcut(event, 'focus.annotate-note')) {
        event.preventDefault()
        setAnnotateTool('note')
        return
      }
    }
    const draft = regionDraft()
    if (!draft || !event.key.startsWith('Arrow')) return
    const key = event.key.slice('Arrow'.length).toLowerCase()
    if (key !== 'up' && key !== 'down' && key !== 'left' && key !== 'right') return
    event.preventDefault()
    setRegionDraft(
      nudgeRegion(draft, key, {
        resize: event.shiftKey,
        step: event.altKey ? NUDGE_FINE_STEP : undefined,
      })
    )
  }

  function toggleAnnotateMode(): void {
    if (annotateMode()) {
      exitAnnotateMode()
      return
    }
    clearAnnotationDraft()
    setAnnotateMode(true)
  }

  function submitAnnotation(): void {
    const lane = activeLane()
    const target = activePageTarget()
    const draft = activeDraft()
    const fence = captureSessionFence()
    if (
      !fence ||
      !fence.isCurrent() ||
      annotationBusy() ||
      !lane ||
      !target ||
      !draft ||
      lane.runtimeSessionId !== fence.context.runtimeSessionId ||
      !sameScope(lane.scope, fence.context.scope) ||
      annotateReason()
    )
      return
    const request = annotationRequest({ lane, target, draft })
    const isLatestAnnotation = annotationRequestGuard.begin()
    setAnnotationBusy(true)
    setAnnotationError(undefined)
    executeDevUtilityCommand<BrowserAnnotation>(
      fence,
      request.operation,
      request.body,
      request.resource
    )
      .then((value) => {
        if (!isLatestAnnotation() || !fence.isCurrent()) return
        const currentLane = activeLane()
        const currentTarget = activePageTarget()
        if (
          currentLane?.id !== lane.id ||
          currentLane.generation !== lane.generation ||
          currentLane.runtimeSessionId !== fence.context.runtimeSessionId ||
          !sameScope(currentLane.scope, fence.context.scope)
        )
          return
        if (
          currentTarget?.id !== target.id ||
          currentTarget.generation !== target.generation ||
          currentTarget.url !== target.url
        )
          return
        setAnnotationResult(value)
        sendToChat.annotationSubmitted(value)
        clearAnnotationDraft()
      })
      .catch((reply) => {
        if (isLatestAnnotation() && fence.isCurrent() && !isDevUtilityContextChanged(reply))
          setAnnotationError(commandError(reply))
      })
      .finally(() => {
        if (isLatestAnnotation()) setAnnotationBusy(false)
      })
  }

  // A pending annotation belongs to one runtime and authoritative context.

  function captureSessionFence(): DevUtilityFence | undefined {
    return fences.capture('session')
  }

  const utilityContextKey = createMemo(() => {
    const current = utilityContext()
    return current.runtime.state().status === 'ready' && hasDevUtilitySession(current)
      ? devUtilityContextKey(current)
      : undefined
  })
  const [lanes, { refetch: refetchLanes }] = createShownResource(
    utilityContextKey,
    async (key): Promise<LanePage> => {
      const fence = captureSessionFence()
      if (!key || !fence || devUtilityContextKey(fence.context) !== key)
        return { items: [] as BrowserLane[] }
      const page = await readDevUtilityCommand<LanePage>(fence, 'dev.browser.lanes', {
        runtimeSessionId: fence.context.runtimeSessionId!,
      })
      if (!page) return { items: [] as BrowserLane[] }
      return {
        ...page,
        contextKey: key,
        items: page.items.filter(
          (lane) =>
            // A closed lane never opens again, and the host still lists it.
            lane.state !== 'closed' &&
            lane.runtimeSessionId === fence.context.runtimeSessionId &&
            sameScope(lane.scope, fence.context.scope)
        ),
      }
    }
  )

  const activeLane = createMemo(
    () => {
      const current = utilityContext()
      if (!hasDevUtilitySession(current)) return undefined
      const page = lanes()
      const items = page && page.contextKey === utilityContextKey() ? page.items : []
      const scoped = items.filter(
        (lane) =>
          lane.runtimeSessionId === current.runtimeSessionId && sameScope(lane.scope, current.scope)
      )
      // The embedded lane cannot be driven yet (no CDP handle in the packaged shell), so the pane
      // shows a session-owned lane by default.
      return (
        scoped.find((lane) => lane.id === activeLaneId()) ??
        scoped.find((lane) => lane.kind !== 'human_embedded') ??
        scoped[0]
      )
    },
    // A lanes/context change still notifies readers of the lane, even when the selected lane
    // object is reused; only unrelated updates (diagnostics, targets) skip the lane scan.
    { equals: false }
  )

  // The live page and the cookie panel are keyed on the lane they serve. A re-read of the lanes
  // (Take over, Release) hands back a new object for the same lane, which would remount both and
  // attach the page's streams again; only a new lane or generation should.
  const mountedLane = createMemo(() => activeLane(), {
    equals: (previous, next) =>
      previous?.id === next?.id && previous?.generation === next?.generation,
  })

  function invalidateInspection(): void {
    inspectionRequest.invalidate()
    setInspectionBusy(false)
    setInspectionResult(undefined)
  }

  const [targets, { refetch: refetchTargets }] = createShownResource(
    () => {
      const key = utilityContextKey()
      const lane = activeLane()
      // A human-embedded lane has no CDP handle in the packaged shell: asking for its targets
      // only ever logs a refusal, so the pane does not ask.
      return key && lane && lane.kind !== 'human_embedded'
        ? { key: JSON.stringify([key, lane.id, lane.generation]), lane }
        : undefined
    },
    // The lane comes with the source: read again here, a microtask later, it can still be the
    // committed lane while a newer one (a new generation) is pending.
    async ({ key, lane }): Promise<TargetsPage> => {
      const fence = captureSessionFence()
      if (
        !fence ||
        lane.runtimeSessionId !== fence.context.runtimeSessionId ||
        !sameScope(lane.scope, fence.context.scope) ||
        key !== JSON.stringify([devUtilityContextKey(fence.context), lane.id, lane.generation])
      )
        return { items: [] as BrowserTarget[] }
      // The contract carries generation in the resource binding, not the body.
      const page = await readDevUtilityCommand<TargetsPage>(
        fence,
        'dev.browser.targets',
        { browserLaneId: lane.id },
        { kind: 'browser_lane', id: lane.id, generation: lane.generation }
      )
      if (!page) return { items: [] as BrowserTarget[] }
      return {
        ...page,
        contextKey: devUtilityContextKey(fence.context),
        items: page.items.filter(
          (target) => target.browserLaneId === lane.id && target.generation === lane.generation
        ),
      }
    },
    sameKey
  )

  const [ports, { refetch: refetchPorts }] = createShownResource(
    utilityContextKey,
    async (key): Promise<PortsPage> => {
      const fence = captureSessionFence()
      if (!key || !fence || devUtilityContextKey(fence.context) !== key)
        return { items: [] as PortRecord[] }
      // The Ports menu consumes the read-only port projection; ownership
      // comes from the host's launch records, never from the scan itself.
      const page = await readDevUtilityCommand<PortsPage>(fence, 'dev.resources.ports', {
        runtimeSessionId: fence.context.runtimeSessionId!,
        ...(fence.context.worktreeId ? { worktreeId: fence.context.worktreeId } : {}),
      })
      if (!page) return { items: [] as PortRecord[] }
      return {
        ...page,
        contextKey: key,
        items: page.items.filter(
          (port) =>
            port.runtimeSessionId === fence.context.runtimeSessionId &&
            sameScope(port.scope, fence.context.scope)
        ),
      }
    }
  )

  const [diagnostics, { refetch: refetchDiagnostics }] = createShownResource(
    () => {
      const key = utilityContextKey()
      const lane = activeLane()
      return key && lane
        ? { key: JSON.stringify([key, lane.id, lane.generation]), lane }
        : undefined
    },
    // The lane comes with the source: read again here, a microtask later, it can still be the
    // committed lane while a newer one (a new generation) is pending.
    async ({ key, lane }, { value: shown }): Promise<ShownDiagnosticsPage> => {
      const fence = captureSessionFence()
      if (
        !fence ||
        lane.runtimeSessionId !== fence.context.runtimeSessionId ||
        !sameScope(lane.scope, fence.context.scope) ||
        key !== JSON.stringify([devUtilityContextKey(fence.context), lane.id, lane.generation])
      )
        return { items: [] as DiagnosticsPage['items'] }
      // The host pages oldest first and keeps its ring; the pane takes only the rows added since its
      // last read, and keeps the latest rows.
      const contextKey = devUtilityContextKey(fence.context)
      // The resource only commits its latest read. Carry the cursor in that accepted value so a
      // superseded response cannot overwrite it, even when both rings hold the same row count.
      const previous =
        shown?.contextKey === contextKey &&
        shown.laneId === lane.id &&
        shown.laneGeneration === lane.generation
          ? shown.tail
          : undefined
      const tail = await advanceDiagnosticsTail<DiagnosticsPage['items'][number]>(
        previous,
        (cursor) =>
          readDevUtilityCommand<DiagnosticsPage & { nextCursor?: string }>(
            fence,
            'dev.browser.diagnostics',
            {
              browserLaneId: lane.id,
              expectedGeneration: lane.generation,
              ...(cursor === undefined ? {} : { cursor }),
              limit: DIAGNOSTICS_PAGE_LIMIT,
            },
            { kind: 'browser_lane', id: lane.id, generation: lane.generation }
          )
      )
      return {
        items: tail.items,
        tail,
        contextKey,
        laneId: lane.id,
        laneGeneration: lane.generation,
      }
    },
    sameKey
  )

  const EMPTY_LANES: readonly BrowserLane[] = []
  const EMPTY_TARGETS: readonly BrowserTarget[] = []
  const EMPTY_DIAGNOSTICS: DiagnosticsPage['items'] = []

  const laneItems = createMemo(() => {
    const page = lanes()
    return page?.contextKey === utilityContextKey() ? (page?.items ?? EMPTY_LANES) : EMPTY_LANES
  })

  const targetItems = createMemo(() => {
    const page = targets()
    return page?.contextKey === utilityContextKey() ? (page?.items ?? EMPTY_TARGETS) : EMPTY_TARGETS
  })

  const diagnosticItems = createMemo(
    () => {
      const lane = activeLane()
      const page = diagnostics()
      return lane &&
        page &&
        page.contextKey === utilityContextKey() &&
        page.laneId === lane.id &&
        page.laneGeneration === lane.generation
        ? page.items
        : EMPTY_DIAGNOSTICS
    },
    // An unchanged ring returns the same rows: keep the list identity so the rows are not
    // reconciled again on every poll.
    {
      equals: (previous, next) =>
        previous === next ||
        (previous.length === next.length &&
          previous.every((entry, index) => entry === next[index])),
    }
  )

  const activePageTarget = createMemo(() => {
    const lane = activeLane()
    if (!lane) return undefined
    const page = targets()
    if (!page || page.contextKey !== utilityContextKey()) return undefined
    return page.items.find(
      (target) =>
        target.type === 'page' &&
        target.browserLaneId === lane.id &&
        target.generation === lane.generation
    )
  })

  const activeHistory = createMemo(
    () => {
      const lane = activeLane()
      return (lane && histories().get(lane.id)) || EMPTY_BROWSER_HISTORY
    },
    { equals: false }
  )

  const viewportForActiveLane = createMemo(() => {
    const lane = activeLane()
    const viewport = lane ? appliedViewports().get(lane.id) : undefined
    return lane &&
      viewport &&
      viewport.laneId === lane.id &&
      viewport.generation === lane.generation
      ? viewport
      : undefined
  })

  // Console and network rows arrive as the page runs: while the console tool is open and both the
  // page and the pane are visible, read again. A hidden page or pane reads nothing; its rows are
  // taken once it shows again.
  const pageVisible = createPageVisible()
  const paneVisible = () => props.visible?.() ?? true
  createEffect(
    () => devTool() === 'console' && Boolean(activeLane()) && pageVisible() && paneVisible(),
    (polling) => {
      if (!polling) return
      const timer = setInterval(() => void refetchDiagnostics(), DIAGNOSTICS_POLL_MS)
      return () => clearInterval(timer)
    }
  )

  // A server may have started since the ports were read: opening the list reads them again.
  createEffect(
    () => devTool() === 'lanes',
    (shown) => {
      if (shown) void refetchPorts()
    }
  )

  const portRows = createMemo((): readonly PreviewableServer[] =>
    mergeServers({
      scanner: (ports()?.contextKey === utilityContextKey() ? (ports()?.items ?? []) : [])
        .filter(
          (port) =>
            port.runtimeSessionId === utilityContext().runtimeSessionId &&
            sameScope(port.scope, utilityContext().scope)
        )
        .map((port) => ({
          host: port.host === '::1' ? 'localhost' : port.host,
          port: port.port,
          url:
            port.preview?.url ??
            // Also one in the session's sandbox: there its address is a loopback one as well.
            `http://${port.owner === 'adea' || isLoopbackHost(port.host) ? 'localhost' : port.host}:${port.port}/`,
          processName: null,
          owner: port.owner,
          health: port.state === 'observed' ? 'listening' : 'stale',
          ...(port.runtimeSessionId ? { runtimeSessionId: port.runtimeSessionId } : {}),
          ...(port.preview ? { preview: port.preview } : {}),
        })),
      configuredUrls: [],
    })
  )

  const portNavigationRequest = (row: PreviewableServer) =>
    buildPortNavigationRequest(row, laneItems(), activeLane())

  function currentUrl(): string {
    return displayBrowserUrl(activePageTarget()?.url)
  }

  /** Each lane's newest navigation: the one it took over from ends refused, which is no error. */
  const newestNavigation = new Map<string, BrowserNavigationRequest>()

  /** Resolves true once the runtime accepted the navigation; false when it was refused or failed. */
  function dispatchNavigation(request: BrowserNavigationRequest): Promise<boolean> {
    const fence = captureSessionFence()
    if (!fence) return Promise.resolve(false)
    newestNavigation.set(request.lane.id, request)
    invalidateInspection()
    clearScreenshotContext()
    return executeDevUtilityCommand<{
      browserLaneId: string
      targetId: string
      finalUrl: string
      status?: number
    }>(fence, request.operation, request.body, request.resource)
      .then(() => {
        if (!fence.isCurrent()) return false
        setError(undefined)
        void refetchTargets()
        // The first page readies its lane; the list was read while it was still starting.
        if (activeLane()?.id === request.lane.id && activeLane()?.state === 'provisioning')
          void refetchLanes()
        return true
      })
      .catch((reply) => {
        if (
          fence.isCurrent() &&
          newestNavigation.get(request.lane.id) === request &&
          !isDevUtilityContextChanged(reply)
        )
          setError(commandError(reply))
        return false
      })
  }

  function navigateToUrl(value: string, lane = activeLane()): Promise<boolean> {
    setUrlFocused(false)
    const request = buildBrowserNavigationRequest(value, lane)
    if (!request) return Promise.resolve(false)
    return dispatchNavigation(request)
  }

  function submitUrl(): void {
    void navigateToUrl(resolveBrowserAddress(urlInput?.value ?? urlDraft()))
  }

  function reloadCurrentPage(): void {
    const url = currentUrl()
    if (!url) return
    void navigateToUrl(url)
  }

  // Equivalent resource refreshes retain the draft; A-to-B-to-A retires replies.
  // The context epoch keeps a Dev→Chat→Dev roundtrip from reviving a draft the
  // spec requires a view switch to invalidate.
  let previousAnnotationContext: { runtime: DevRuntimeService; key: string } | undefined
  // It sits below the accessors it reads: an effect's compute runs as it is created.
  createEffect(
    () => {
      const currentRuntime = runtime()
      return {
        currentRuntime,
        key: JSON.stringify([
          browserScopeKey(scope()),
          utilityContext().runtimeSessionId,
          utilityContext().revision,
          currentRuntime.state().status,
          activeLane()?.id,
          activeLane()?.generation,
          activeLane()?.state,
          activeLane()?.automationOwner,
          activePageTarget()?.id,
          activePageTarget()?.url,
        ]),
      }
    },
    ({ currentRuntime, key }) => {
      if (
        previousAnnotationContext?.runtime === currentRuntime &&
        previousAnnotationContext.key === key
      )
        return
      previousAnnotationContext = { runtime: currentRuntime, key }
      untrack(clearAnnotationDraft)
      setAnnotationResult(undefined)
    }
  )

  // The lane's page joins its history once the lane reports it.
  createEffect(
    () => ({ lane: activeLane(), url: activePageTarget()?.url }),
    ({ lane, url }) => {
      if (!lane || !url) return
      setHistories((current) => {
        const before = current.get(lane.id) ?? EMPTY_BROWSER_HISTORY
        const after = visitBrowserHistory(before, url)
        return after === before ? current : new Map(current).set(lane.id, after)
      })
    }
  )

  function stepHistory(direction: -1 | 1): void {
    const lane = activeLane()
    if (!lane) return
    const step = stepBrowserHistory(activeHistory(), direction)
    if (!step) return
    const pending = step.history.pending
    setHistories((current) => new Map(current).set(lane.id, step.history))
    // The committed entry moves only when the lane reports the page; a refused or failed step is
    // dropped so Back and Forward stay where they were and can be pressed again.
    void navigateToUrl(step.url, lane).then((started) => {
      if (started || !pending) return
      setHistories((current) => {
        const before = current.get(lane.id)
        if (!before) return current
        const after = cancelBrowserHistoryStep(before, pending)
        return after === before ? current : new Map(current).set(lane.id, after)
      })
    })
  }

  function openInDefaultBrowser(): void {
    const url = activePageTarget()?.url
    if (url && typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer')
  }

  function exportPage(format: 'png' | 'pdf'): void {
    const canvas = pageCanvas
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      toast.error('Open a page to export it')
      return
    }
    const name = pageExportName(activePageTarget()?.url, format)
    const save = format === 'png' ? exportCanvasPng : exportCanvasPdf
    save(canvas, name).then(
      () => toast.success(`Saved ${name}`),
      () => toast.error(`Could not export the page as ${format.toUpperCase()}`)
    )
  }

  function inspectSelector(event: SubmitEvent): void {
    event.preventDefault()
    const lane = activeLane()
    const target = activePageTarget()
    const selector = inspectionSelector().trim()
    const fence = captureSessionFence()
    if (
      !fence ||
      !lane ||
      !target ||
      targets.loading ||
      selector.length === 0 ||
      selector.length > 512
    )
      return

    const isLatestInspection = inspectionRequest.begin()
    setInspectionBusy(true)
    setInspectionResult(undefined)
    setError(undefined)
    executeDevUtilityCommand<BrowserInspection>(
      fence,
      'dev.browser.inspect',
      {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        targetId: target.id,
        selector,
      },
      { kind: 'browser_lane', id: lane.id, generation: lane.generation }
    )
      .then((value) => {
        if (!isLatestInspection() || !fence.isCurrent()) return
        const currentLane = activeLane()
        const currentTarget = activePageTarget()
        if (
          currentLane?.id !== lane.id ||
          currentLane.generation !== lane.generation ||
          currentTarget?.id !== target.id ||
          inspectionSelector().trim() !== selector
        )
          return
        setInspectionResult({
          laneId: lane.id,
          generation: lane.generation,
          targetId: target.id,
          value,
        })
      })
      .catch((reply) => {
        if (isLatestInspection() && fence.isCurrent() && !isDevUtilityContextChanged(reply))
          setError(commandError(reply))
      })
      .finally(() => {
        if (isLatestInspection() && fence.isCurrent()) setInspectionBusy(false)
      })
  }

  // A lane request in flight: the empty viewport keeps saying it is opening, not the last error.
  const [creatingLane, setCreatingLane] = createSignal(false)
  async function createLane(kind: BrowserLane['kind'], show = false): Promise<void> {
    const fence = captureSessionFence()
    if (!fence) return
    setCreatingLane(true)
    try {
      const lane = await requestLane(fence, kind)
      // One asked for by name comes to the front; the pane's own first lane is there already.
      if (show && lane) setActiveLaneId(lane.id)
    } finally {
      setCreatingLane(false)
    }
  }
  async function requestLane(
    fence: DevUtilityFence,
    kind: BrowserLane['kind']
  ): Promise<BrowserLane | undefined> {
    clearScreenshotContext()
    const session = fence.context.runtimeSessionId!
    // `profilePolicyId` is REQUIRED by the contract. Omitting it made the
    // strict decoder refuse every lane creation, so `activeLane()` stayed
    // undefined and Take over / Screenshot / Cookies / mini-preview were
    // permanently disabled.
    try {
      const policies = await executeDevUtilityCommand<{
        items: readonly ProfilePolicy[]
      }>(fence, 'dev.browser.profilePolicies', {})
      if (!fence.isCurrent()) return
      // A policy minted for this scope wins; otherwise the host's scope-free default for the
      // lane kind. The desktop host only offers the defaults (nil scope), so matching on scope
      // alone never found one and the pane stayed on "Opening a browser" for good.
      const policy =
        policies.items.find((item) => sameScope(item.scope, fence.context.scope)) ??
        policies.items.find((item) => item.id === `default:${kind}`)
      if (!policy) {
        setError({
          code: 'capability_unavailable',
          retryable: false,
          message: 'no browser profile policy is available on this host',
        })
        return
      }
      const lane = await executeDevUtilityCommand<BrowserLane>(fence, 'dev.browser.laneCreate', {
        profilePolicyId: policy.id,
        runtimeSessionId: session,
        kind,
      })
      if (!fence.isCurrent()) return
      setError(undefined)
      void refetchLanes()
      return lane
    } catch (reply) {
      if (fence.isCurrent() && !isDevUtilityContextChanged(reply)) setError(commandError(reply))
    }
  }

  function closeLane(): void {
    const fence = captureSessionFence()
    const lane = activeLane()
    if (!fence || !lane) return
    invalidateInspection()
    clearScreenshotContext()
    executeDevUtilityCommand<BrowserLane>(
      fence,
      'dev.browser.laneClose',
      { browserLaneId: lane.id, expectedGeneration: lane.generation },
      { kind: 'browser_lane', id: lane.id, generation: lane.generation }
    )
      .then(() => {
        if (!fence.isCurrent()) return
        setError(undefined)
        void refetchLanes()
      })
      .catch((reply) => {
        if (fence.isCurrent() && !isDevUtilityContextChanged(reply)) setError(commandError(reply))
      })
  }

  function takeoverOrRelease(): void {
    const fence = captureSessionFence()
    const lane = activeLane()
    if (!fence || !lane) return
    invalidateInspection()
    clearScreenshotContext()
    const operation =
      lane.automationOwner === 'human_takeover' ? 'dev.browser.release' : 'dev.browser.takeover'
    executeDevUtilityCommand<BrowserLane>(
      fence,
      operation,
      {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
      },
      { kind: 'browser_lane', id: lane.id, generation: lane.generation }
    )
      .then(() => {
        if (!fence.isCurrent()) return
        setError(undefined)
        void refetchLanes()
      })
      .catch((reply) => {
        if (fence.isCurrent() && !isDevUtilityContextChanged(reply)) setError(commandError(reply))
      })
  }

  function screenshot(): void {
    const fence = captureSessionFence()
    if (!fence) return
    const context = screenshotContext()
    const lane = activeLane()
    const target = activePageTarget()
    const currentScope = scope()
    if (!context.canCapture || !lane || !target || !currentScope || !screenshotMounted) return

    const isLatestScreenshot = screenshotRequest.begin()
    setScreenshotBusy(true)
    setScreenshotError(undefined)
    const requestContextKey = screenshotContextKey(context)
    const stillCurrent = (): boolean => {
      return (
        screenshotMounted &&
        fence.isCurrent() &&
        isLatestScreenshot() &&
        sameScreenshotContext(context, screenshotContext())
      )
    }

    executeDevUtilityCommand<ScreenshotRef>(
      fence,
      'dev.browser.screenshot',
      {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        targetId: target.id,
        format: 'png',
      },
      { kind: 'browser_lane', id: lane.id, generation: lane.generation }
    )
      .then((reference) => {
        if (!stillCurrent()) return
        if (
          typeof reference.redacted !== 'boolean' ||
          browserScopeKey(reference.scope) !== browserScopeKey(currentScope)
        )
          throw new Error('screenshot reply is missing valid scope or redaction provenance')
        setScreenshotResult({
          reference,
          contextKey: requestContextKey,
          runtime: context.runtime,
        })
        setError(undefined)
      })
      .catch((reply) => {
        if (stillCurrent() && !isDevUtilityContextChanged(reply))
          setScreenshotError(commandError(reply))
      })
      .finally(() => {
        if (stillCurrent()) setScreenshotBusy(false)
      })
  }

  /** Drops the active lane's free size; the viewport refits to the pane's own size. */
  function resetResponsiveViewport(): void {
    const lane = activeLane()
    if (lane) {
      latestViewportRequests.set(lane.id, (latestViewportRequests.get(lane.id) ?? 0) + 1)
      presetsInFlight.delete(lane.id)
      setAppliedViewports((current) => {
        if (!current.has(lane.id)) return current
        const next = new Map(current)
        next.delete(lane.id)
        return next
      })
    }
    setRefitKey((key) => key + 1)
  }

  /** The element under a point of the page, for the picker; undefined when it cannot be read. */
  function inspectAtPoint(
    point: Readonly<{ x: number; y: number }>
  ): Promise<BrowserInspection | undefined> {
    const lane = activeLane()
    const target = activePageTarget()
    const fence = captureSessionFence()
    if (!fence || !lane || !target) return Promise.resolve(undefined)
    return executeDevUtilityCommand<BrowserInspection>(
      fence,
      'dev.browser.inspect',
      {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        targetId: target.id,
        point: { x: point.x, y: point.y },
      },
      { kind: 'browser_lane', id: lane.id, generation: lane.generation }
    ).catch(() => undefined)
  }

  const [picked, setPicked] = createSignal<BrowserInspection>()

  /** `dev.browser.capture` of the active page, fitted for one chat attachment. */
  function captureForChat(
    mode: CaptureMode,
    options: Readonly<{
      selector?: string
      clip?: Readonly<{ x: number; y: number; width: number; height: number }>
    }> = {}
  ): Promise<BrowserCapture> {
    const lane = activeLane()
    const target = activePageTarget()
    const fence = captureSessionFence()
    if (!fence || !lane || !target) return Promise.reject(new Error('Open a page to capture it'))
    return executeDevUtilityCommand<BrowserCapture>(
      fence,
      'dev.browser.capture',
      {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        targetId: target.id,
        mode,
        ...(options.selector ? { selector: options.selector } : {}),
        ...(options.clip ? { clip: { ...options.clip } } : {}),
        maxBytes: CHAT_IMAGE_BYTES,
      },
      { kind: 'browser_lane', id: lane.id, generation: lane.generation }
    )
  }
  const sendToChat = createSendToChat({
    capture: captureForChat,
    canCapture: () => Boolean(activeLane() && activePageTarget() && currentUrl()),
    pageUrl: currentUrl,
    pageTitle: () => activePageTarget()?.title ?? '',
    togglePicker: () => toggleDevTool('inspect'),
    toggleAnnotate: toggleAnnotateMode,
  })
  onCleanup(sendToChat.bindKeys())
  createEffect(
    () => [annotationBusy(), activeDraft(), sendToChat.shots().length] as const,
    ([working]) => annotateFocus.settle(working),
    { defer: true }
  )

  /** Types the picked element into the terminal or chat in front of the person. */
  function sendPickedToTerminal(inspection: BrowserInspection): void {
    const element = inspection.element
    if (!element) return
    const center = document.getElementById('dev-center')
    const focused = center?.querySelector('[data-pane-id][data-focused]')
    const receiver = center ? findInsertTextReceiver(center, [focused]) : undefined
    const described = capturedElementOf(inspection, undefined)
    if (!described) return
    const text = elementTerminalText(currentUrl() ?? '', described)
    if (receiver && dispatchInsertText(receiver, `${text}\n`)) toast.success('Sent to the terminal')
    else toast.error('Open a terminal to send the element to')
  }

  /** The monitor button: free size on at the Desktop size, or off back to the pane's size. */
  function toggleFreeViewport(): void {
    if (freeViewport()) {
      setFreeViewport(undefined)
      resetResponsiveViewport()
      return
    }
    // The effect below gives the lane the size.
    setFreeViewport(freeViewportFor('desktop'))
  }

  /** A change on the free-size bar; the effect below resizes the lane when its size changed. */
  function updateFreeViewport(patch: Partial<FreeViewport>): void {
    const current = freeViewport()
    if (current) setFreeViewport({ ...current, ...patch })
  }

  // Free size gives the active lane its size: when turned on, when the device or size changes,
  // and when another lane is picked. A zoom change leaves the lane as it is.
  createEffect(
    () => ({ lane: activeLane(), viewport: freeViewport() }),
    ({ lane, viewport }) => {
      if (!lane || !viewport) return
      untrack(() => {
        const applied = viewportForActiveLane()
        if (
          applied &&
          applied.kind === viewport.kind &&
          applied.width === viewport.width &&
          applied.height === viewport.height
        )
          return
        if (presetsInFlight.has(lane.id)) return
        const refused = refusedAsStale.get(lane.id)
        refusedAsStale.delete(lane.id)
        if (
          refused &&
          refused.generation === lane.generation &&
          refused.free.kind === viewport.kind &&
          refused.free.width === viewport.width &&
          refused.free.height === viewport.height
        )
          return
        applyFreeViewport(viewport)
      })
    }
  )

  /**
   * Lays the page out for the pane: the lane's viewport follows the pane's size while no
   * responsive preset owns it. A failure keeps the page at its last size and is logged.
   */
  function fitLaneViewport(
    laneId: string,
    size: Readonly<{
      width: number
      height: number
      deviceScaleFactor: number
    }>
  ): Promise<boolean> {
    // The lane as it is now: a takeover or release moved its generation since the page mounted,
    // and a fit under the old one would be refused as stale.
    const lane = activeLane()
    if (!lane || lane.id !== laneId) return Promise.resolve(false)
    // Free size owns the viewport while it is on or while its request is in flight: a fit sent
    // then could land after it and undo it.
    if (viewportForActiveLane() || freeViewport() || presetsInFlight.has(lane.id))
      return Promise.resolve(false)
    const fence = captureSessionFence()
    if (!fence) return Promise.resolve(false)
    return executeDevUtilityCommand<BrowserLane>(
      fence,
      'dev.browser.viewport',
      {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        width: size.width,
        height: size.height,
        // The display's pixel ratio: a page laid out at 1 is upscaled, and blurry, on Retina.
        deviceScaleFactor: size.deviceScaleFactor,
        mobile: false,
      },
      { kind: 'browser_lane', id: lane.id, generation: lane.generation }
    ).then(
      () => true,
      (reply: unknown) => {
        if (!isDevUtilityContextChanged(reply))
          console.warn('[dev-browser] fitting the page to the pane failed', reply)
        return false
      }
    )
  }

  // A takeover, a release or a navigation that lands changes the lane, not the pane: the page is
  // fitted to the pane again under the lane's new state.
  createEffect(
    () => {
      const lane = activeLane()
      return lane ? `${lane.id}|${lane.generation}|${lane.state}|${lane.automationOwner}` : ''
    },
    (key, previous) => {
      if (key && previous !== undefined && key !== previous) setRefitKey((count) => count + 1)
    }
  )

  // The pane is a browser: a session with no lane gets one, once, instead of a "create a lane"
  // menu, and another when that one is gone (its host restarted, or it was closed). A session-owned lane, since the embedded one cannot be driven yet.
  const autoLaneSessions = new Set<string>()
  createEffect(
    () => {
      const current = utilityContext()
      const page = lanes()
      if (!hasDevUtilitySession(current) || !page || page.contextKey !== utilityContextKey())
        return undefined
      if (runtime().state().status !== 'ready') return undefined
      return JSON.stringify([current.runtimeSessionId!, Boolean(activeLane())])
    },
    (key) => {
      if (key === undefined) return
      const [sessionId, open] = JSON.parse(key) as [string, boolean]
      if (open) autoLaneSessions.delete(sessionId)
      if (open || autoLaneSessions.has(sessionId)) return
      autoLaneSessions.add(sessionId)
      void untrack(() => createLane('task_owned'))
    }
  )

  // A page asked for from outside the pane opens in the active lane as soon as there is one.
  let openedRequestSeq: number | undefined
  createEffect(
    () => {
      const request = props.openRequest?.()
      if (!request || request.seq === openedRequestSeq) return undefined
      if (runtime().state().status !== 'ready') return undefined
      const lane = activeLane()
      return lane ? { request, lane } : undefined
    },
    (next) => {
      if (!next) return
      openedRequestSeq = next.request.seq
      void untrack(() => navigateToUrl(next.request.url, next.lane))
    }
  )

  /**
   * Gives the active lane the free-size viewport through `dev.browser.viewport`; the runtime
   * state is authoritative, so the pane only reflects failures as typed errors. The zoom is the
   * pane's own: it scales the drawn page, not the lane.
   */
  function applyFreeViewport(free: FreeViewport): void {
    invalidateInspection()
    clearScreenshotContext()
    const fence = captureSessionFence()
    const lane = activeLane()
    if (!fence || !lane) return
    const viewport = freeViewportRequest(free)
    const { width, height } = viewport
    const requestId = (latestViewportRequests.get(lane.id) ?? 0) + 1
    latestViewportRequests.set(lane.id, requestId)
    presetsInFlight.add(lane.id)
    executeDevUtilityCommand<BrowserLane>(
      fence,
      'dev.browser.viewport',
      {
        browserLaneId: lane.id,
        expectedGeneration: lane.generation,
        width,
        height,
        deviceScaleFactor: viewport.deviceScaleFactor,
        mobile: viewport.mobile,
      },
      { kind: 'browser_lane', id: lane.id, generation: lane.generation }
    )
      .then(() => {
        if (requestId !== latestViewportRequests.get(lane.id) || !fence.isCurrent()) return
        const currentLane = laneItems().find((item) => item.id === lane.id)
        if (currentLane?.generation !== lane.generation) return
        setAppliedViewports((current) =>
          new Map(current).set(lane.id, {
            laneId: lane.id,
            generation: lane.generation,
            kind: free.kind,
            width,
            height,
            deviceScaleFactor: viewport.deviceScaleFactor,
            mobile: viewport.mobile,
          })
        )
        if (activeLane()?.id === lane.id) setError(undefined)
      })
      .catch(async (reply) => {
        if (
          requestId !== latestViewportRequests.get(lane.id) ||
          !fence.isCurrent() ||
          isDevUtilityContextChanged(reply)
        )
          return
        const failure = commandError(reply)
        const revisionBeforeRefresh = errorRevision
        // The lanes as the refresh returned them: a read of the resource right after the await
        // can still give the page from before it.
        let refreshed: LanePage | undefined
        if (failure.code === 'stale_generation') {
          try {
            refreshed = await refetchLanes()
          } catch {
            // Keep the original typed command error if the lane refresh fails.
          }
        }
        if (requestId !== latestViewportRequests.get(lane.id) || !fence.isCurrent()) return
        const currentLane = (refreshed?.items ?? laneItems()).find((item) => item.id === lane.id)
        if (failure.code === 'stale_generation' && currentLane)
          refusedAsStale.set(lane.id, {
            generation: currentLane.generation,
            free,
          })
        if (errorRevision !== revisionBeforeRefresh) return
        if (activeLane()?.id !== lane.id) return
        if (currentLane?.generation === lane.generation) {
          setError(failure)
        }
      })
      .finally(() => {
        if (requestId !== latestViewportRequests.get(lane.id)) return
        presetsInFlight.delete(lane.id)
        // The free-size effect holds back while a request is out, so a size changed meanwhile is
        // sent now that this one settled.
        const latest = freeViewport()
        if (
          latest &&
          fence.isCurrent() &&
          activeLane()?.id === lane.id &&
          (latest.kind !== free.kind ||
            latest.width !== free.width ||
            latest.height !== free.height)
        )
          applyFreeViewport(latest)
      })
  }

  function screenshotContext(): ScreenshotContext {
    const current = utilityContext()
    const currentRuntime = current.runtime
    const currentScope = current.scope
    const lane = activeLane()
    const target = activePageTarget()
    const viewport = viewportForActiveLane()
    const currentScopeKey = browserScopeKey(currentScope)
    const laneScopeKey = browserScopeKey(lane?.scope)
    const scopeMatches = currentScopeKey !== undefined && laneScopeKey === currentScopeKey
    const sessionMatches = lane?.runtimeSessionId === current.runtimeSessionId

    return {
      runtime: currentRuntime,
      runtimeStatus: currentRuntime.state().status,
      contextRevision: current.revision,
      scopeKey: currentScopeKey,
      requestedSessionId: current.runtimeSessionId,
      laneId: lane?.id,
      laneScopeKey,
      laneSessionId: lane?.runtimeSessionId,
      laneGeneration: lane?.generation,
      targetId: target?.id,
      targetUrl: target?.url,
      targetTitle: target?.title,
      targetType: target?.type,
      viewportKey: JSON.stringify(viewport ?? null),
      canCapture:
        currentRuntime.state().status === 'ready' &&
        hasDevUtilitySession(current) &&
        Boolean(lane && scopeMatches && sessionMatches && target && !targets.loading),
    }
  }

  function clearScreenshotContext(): void {
    screenshotRequest.invalidate()
    setScreenshotBusy(false)
    setScreenshotResult(undefined)
    setScreenshotError(undefined)
  }

  let previousScreenshotContext: ScreenshotContext | undefined
  createEffect(screenshotContext, (next) => {
    if (previousScreenshotContext && !sameScreenshotContext(previousScreenshotContext, next)) {
      const runtimeContextChanged =
        previousScreenshotContext.runtime !== next.runtime ||
        previousScreenshotContext.scopeKey !== next.scopeKey ||
        previousScreenshotContext.requestedSessionId !== next.requestedSessionId
      untrack(clearScreenshotContext)
      if (runtimeContextChanged) void untrack(refetchLanes)
    }
    previousScreenshotContext = next
  })

  onCleanup(() => {
    screenshotMounted = false
  })

  // A lane that opens with nothing loaded puts the caret in the address field.
  let focusedEmptyLane: string | undefined
  createEffect(
    () => {
      const lane = activeLane()
      const page = targets()
      if (!lane || !page || targets.loading) return undefined
      return { laneId: lane.id, empty: !currentUrl() }
    },
    (ready) => {
      if (!ready || focusedEmptyLane === ready.laneId) return
      focusedEmptyLane = ready.laneId
      // Focus runs the field's focus handler at once; its reads are not this effect's.
      if (ready.empty) untrack(() => urlInput?.focus())
    }
  )

  function handleUrlKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      setUrlDraft(currentUrl())
      setUrlFocused(false)
      if (event.currentTarget instanceof HTMLElement) event.currentTarget.blur()
      return
    }
    const submission = resolveAnnotationSubmission(event)
    if (submission === 'attach' || submission === 'send') {
      event.preventDefault()
      submitUrl()
    }
  }

  const availability = () => runtime().state()
  const unavailabilityReason = () => {
    const state = runtime().state()
    return state.status === 'unavailable' ? state.reason : 'loading'
  }
  const browserReady = () =>
    hasDevUtilitySession(utilityContext()) && availability().status === 'ready'
  createNoticeToast(
    () => {
      const failure = lanes.error ?? ports.error
      return browserReady() && failure ? describeError(commandError(failure)) : undefined
    },
    { key: 'browser-read-error' }
  )
  // Without a lane the viewport itself says the browser did not open, with Try again.
  createNoticeToast(
    () => (browserReady() && mountedLane() ? describeError(paneError()) : undefined),
    {
      key: 'browser-pane-error',
    }
  )
  createNoticeToast(() => (browserReady() ? describeError(screenshotError()) : undefined), {
    key: 'browser-screenshot-error',
  })
  createNoticeToast(
    () =>
      annotateMode() && activeLane() && activePageTarget()
        ? describeError(annotationError())
        : undefined,
    { key: 'browser-annotation-error' }
  )

  createNoticeToast(
    () => {
      const result = annotationResult()
      return result && describeAnnotationResult(result)
    },
    { key: 'browser-annotation-result', tone: 'success' }
  )

  const shownScreenshot = () => {
    const result = screenshotResult()
    const context = screenshotContext()
    return result &&
      result.runtime === context.runtime &&
      result.contextKey === screenshotContextKey(context)
      ? result
      : undefined
  }

  /** Nothing to see between the toolbar and the page; the lane's live region stays mounted. */
  const menuEmpty = () => devTool() === undefined && !screenshotBusy() && !shownScreenshot()

  const activeInspectionResult = () => {
    const result = inspectionResult()
    const lane = activeLane()
    const target = activePageTarget()
    return result &&
      lane?.id === result.laneId &&
      lane.generation === result.generation &&
      target?.id === result.targetId
      ? result
      : undefined
  }

  return (
    <section class="dev-browser" aria-label="Browser" data-dev-tool={devTool()}>
      <div class="dev-browser__chrome">
        <Toolbar class="min-w-0 flex-1 flex-wrap" aria-label="Browser navigation">
          <ToolbarGroup aria-label="Navigation">
            <BrowserAction
              aria-label="Back"
              tooltip="Back"
              disabled={!activeLane() || !canGoBack(activeHistory())}
              onClick={() => stepHistory(-1)}
            >
              <ArrowLeft aria-hidden="true" />
            </BrowserAction>
            <BrowserAction
              aria-label="Forward"
              tooltip="Forward"
              disabled={!activeLane() || !canGoForward(activeHistory())}
              onClick={() => stepHistory(1)}
            >
              <ArrowRight aria-hidden="true" />
            </BrowserAction>
            <BrowserAction
              aria-label="Reload"
              tooltip="Reload"
              disabled={!activeLane() || !currentUrl()}
              onClick={reloadCurrentPage}
            >
              <RotateCw aria-hidden="true" />
            </BrowserAction>
          </ToolbarGroup>
          <form
            class="dev-browser__url"
            onSubmit={(event) => {
              event.preventDefault()
              submitUrl()
            }}
          >
            <span class="dev-browser__site-menu">
              <DropdownMenu placement="bottom-start">
                <DropdownMenuTrigger
                  as={ToolbarActionButton}
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  tooltip="Site settings"
                  aria-label="Site settings"
                  disabled={!activeLane()}
                >
                  <SlidersHorizontal aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent hideArrow>
                  <DropdownMenuItem onSelect={() => setCookiesOpen((value) => !value)}>
                    <Cookie aria-hidden="true" />
                    {cookiesOpen() ? 'Close cookie import' : 'Import cookies'}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => toggleDevTool('lanes')}>
                    <Layers aria-hidden="true" />
                    Lanes and ports
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={!currentUrl()}
                    onSelect={() => void copyPicked(currentUrl(), 'address')}
                  >
                    <Copy aria-hidden="true" />
                    Copy address
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
            <ToolbarInput
              ref={(element: HTMLInputElement) => (urlInput = element)}
              type="text"
              inputmode="url"
              autocapitalize="off"
              autocomplete="off"
              size="sm"
              placeholder="Search or enter URL"
              spellcheck={false}
              aria-label="URL"
              value={urlFocused() ? urlDraft() : currentUrl()}
              onFocus={() => {
                setUrlDraft(currentUrl())
                setUrlFocused(true)
              }}
              onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => {
                setUrlDraft(event.currentTarget.value)
                // Enter gives the field back to the page's address but keeps the focus: typing
                // again takes it, or the page's next move would replace what is typed.
                setUrlFocused(true)
              }}
              onBlur={() => setUrlFocused(false)}
              onKeyDown={handleUrlKeyDown}
            />
          </form>
          <ToolbarGroup aria-label="Page tools">
            <BrowserAction
              aria-label="Free size"
              tooltip={freeViewport() ? 'Back to full size' : 'Set a device size'}
              aria-pressed={freeViewport() ? 'true' : 'false'}
              disabled={!activeLane()}
              onClick={toggleFreeViewport}
            >
              <MonitorSmartphone aria-hidden="true" />
            </BrowserAction>
            <BrowserAction
              aria-label="Inspect"
              tooltip="Select an element on the page"
              tooltipShortcut={chordTooltip('dev.browser-pick')}
              aria-pressed={devTool() === 'inspect' ? 'true' : 'false'}
              onClick={() => toggleDevTool('inspect')}
            >
              <MousePointerClick aria-hidden="true" />
            </BrowserAction>
            <BrowserCaptureMenu controller={sendToChat} disabled={!currentUrl()} />
            <DropdownMenu placement="bottom-end">
              <DropdownMenuTrigger
                as={ToolbarActionButton}
                type="button"
                variant="outline"
                size="icon-sm"
                tooltip="More"
                aria-label="More browser actions"
                ref={(element: HTMLElement) => {
                  moreButtonRef = element
                }}
              >
                <Ellipsis aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent hideArrow>
                <DropdownMenuItem disabled={!currentUrl()} onSelect={openInDefaultBrowser}>
                  <ExternalLink aria-hidden="true" />
                  Open in default browser
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={!currentUrl()} onSelect={() => exportPage('png')}>
                  <FileImage aria-hidden="true" />
                  Export PNG
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!currentUrl()} onSelect={() => exportPage('pdf')}>
                  <FileDown aria-hidden="true" />
                  Export as PDF
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!screenshotContext().canCapture || screenshotBusy()}
                  onSelect={screenshot}
                >
                  <Camera aria-hidden="true" />
                  Screenshot
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={Boolean(annotateReason())}
                  title={annotateReason()}
                  onSelect={toggleAnnotateMode}
                  shortcut={chordText('dev.browser-annotate')}
                >
                  <SquarePen aria-hidden="true" />
                  {annotateMode() ? 'Exit annotate mode' : 'Annotate frame'}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => toggleDevTool('console')}>
                  <SquareTerminal aria-hidden="true" />
                  {devTool() === 'console' ? 'Close DevTools' : 'Open DevTools'}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setMiniPreviewOpen((value) => !value)}>
                  <PictureInPicture2 aria-hidden="true" />
                  {miniPreviewOpen() ? 'Close floating preview' : 'Float preview'}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </ToolbarGroup>
        </Toolbar>
      </div>

      <Show when={freeViewport()}>
        {(viewport) => (
          <div class="dev-browser__tools dev-browser__free-size">
            <Toolbar class="min-w-0 flex-1 flex-wrap" aria-label="Free size">
              <NativeSelect
                size="sm"
                aria-label="Device"
                value={viewport().kind}
                options={FREE_VIEWPORT_KINDS.map((kind) => ({
                  value: kind.id,
                  label: kind.label,
                }))}
                onChange={(event) => {
                  const next = freeViewportFor(event.currentTarget.value as FreeViewportKind)
                  updateFreeViewport({
                    kind: next.kind,
                    width: next.width,
                    height: next.height,
                  })
                }}
              />
              <ToolbarInput
                type="number"
                size="sm"
                aria-label="Width"
                min={64}
                max={4096}
                value={viewport().width}
                onChange={(event: Event & { currentTarget: HTMLInputElement }) => {
                  const width = clampFreeViewportSide(event.currentTarget.value)
                  if (width === undefined) event.currentTarget.value = String(viewport().width)
                  else updateFreeViewport({ width })
                }}
              />
              <span class="dev-browser__row-meta" aria-hidden="true">
                ×
              </span>
              <ToolbarInput
                type="number"
                size="sm"
                aria-label="Height"
                min={64}
                max={4096}
                value={viewport().height}
                onChange={(event: Event & { currentTarget: HTMLInputElement }) => {
                  const height = clampFreeViewportSide(event.currentTarget.value)
                  if (height === undefined) event.currentTarget.value = String(viewport().height)
                  else updateFreeViewport({ height })
                }}
              />
              <NativeSelect
                wrapperClass="ms-auto"
                size="sm"
                aria-label="Zoom"
                value={String(viewport().zoom)}
                options={FREE_VIEWPORT_ZOOMS.map((zoom) => ({
                  value: String(zoom.value),
                  label: zoom.label,
                }))}
                onChange={(event) =>
                  updateFreeViewport({
                    zoom: parseFreeViewportZoom(event.currentTarget.value),
                  })
                }
              />
            </Toolbar>
          </div>
        )}
      </Show>

      <SendTargetPicker controller={sendToChat} />

      <Show when={annotateMode() && activeLane() && activePageTarget()}>
        {(target) => (
          <section
            class="dev-browser__annotate"
            aria-label="Annotate frame"
            ref={(element) => {
              annotateSection = element
              annotateFocus.watch(element)
            }}
          >
            <BrowserSectionLabel>Annotate frame</BrowserSectionLabel>
            <p class="dev-browser__row-meta">The screenshot is taken when you submit.</p>
            <AnnotationSurface
              label={`Annotate frame for ${target().url}. Space starts a mark; drag to mark a region; arrow keys adjust; Enter submits; Escape cancels.`}
              tool={annotateTool() === 'region' ? 'region' : 'point'}
              region={annotateTool() === 'region' ? liveRegion() : undefined}
              resetKey={annotationInteractionEpoch()}
              interactive={!annotationBusy() && !annotateReason()}
              hint={
                !activeDraft()
                  ? annotateTool() === 'region'
                    ? 'Drag across the frame or press Space to mark a region.'
                    : 'Click the frame or press Space to anchor a note.'
                  : undefined
              }
              onPoint={(point) => {
                if (screenshotMounted && !annotationBusy() && !annotateReason())
                  setNoteAnchor(point)
              }}
              onDragChange={(drag, phase) => {
                if (!screenshotMounted) return
                if (phase === 'cancel') {
                  setDragPoints(undefined)
                  return
                }
                if (!drag || annotationBusy() || annotateReason()) return
                if (phase === 'end' || phase === 'keyboard') {
                  const region = dragRegion(drag.start, drag.current)
                  setDragPoints(undefined)
                  setRegionDraft(isRegionSubmittable(region) ? region : undefined)
                } else {
                  if (phase === 'start') setRegionDraft(undefined)
                  setDragPoints(drag)
                }
              }}
              onKeyDown={handleSurfaceKeyDown}
            />
            <p class="dev-browser__row-meta" role="status" aria-live="polite">
              {describeDraft(activeDraft(), annotateTool())}
            </p>
            <AnnotationBatchBar controller={sendToChat} />
            <div class="dev-browser__actions">
              <Button
                type="button"
                variant={annotateTool() === 'region' ? 'secondary' : 'outline'}
                size="sm"
                aria-pressed={annotateTool() === 'region' ? 'true' : 'false'}
                disabled={annotationBusy()}
                onClick={() => setAnnotateTool('region')}
              >
                Region (R)
              </Button>
              <Button
                type="button"
                variant={annotateTool() === 'note' ? 'secondary' : 'outline'}
                size="sm"
                aria-pressed={annotateTool() === 'note' ? 'true' : 'false'}
                disabled={annotationBusy()}
                onClick={() => setAnnotateTool('note')}
              >
                Note (N)
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!activeDraft() || annotationBusy()}
                onClick={clearAnnotationDraft}
              >
                Discard draft
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={!activeDraft() || annotationBusy()}
                aria-busy={annotationBusy() ? 'true' : 'false'}
                onClick={submitAnnotation}
              >
                <Show when={annotationBusy()}>
                  <Spinner size="inline" label={false} />
                </Show>
                Submit annotation
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={annotationBusy()}
                onClick={exitAnnotateMode}
              >
                Exit annotate mode (Esc)
              </Button>
            </div>
            <Show when={annotateTool() === 'note'}>
              <div class="dev-browser__annotate-note">
                <Label for="dev-browser-annotation-note">Note text</Label>
                <Input
                  id="dev-browser-annotation-note"
                  type="text"
                  aria-label="Note text"
                  disabled={annotationBusy() || Boolean(annotateReason())}
                  maxlength={MAX_NOTE_LENGTH}
                  autocomplete="off"
                  spellcheck={false}
                  placeholder="Bounded note carried with the annotation"
                  value={noteText()}
                  onInput={(event) => setNoteText(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.isComposing) {
                      event.preventDefault()
                      void submitAnnotation()
                    }
                  }}
                />
              </div>
            </Show>
          </section>
        )}
      </Show>

      <Show
        when={hasDevUtilitySession(utilityContext())}
        fallback={
          <p class="dev-empty-state" role="status">
            Browser is waiting for this device.
          </p>
        }
      >
        <Show
          when={availability().status === 'ready'}
          fallback={
            <p class="dev-empty-state">Browser lanes are unavailable: {unavailabilityReason()}</p>
          }
        >
          <div class="dev-browser__menu" data-empty={menuEmpty() ? '' : undefined}>
            <Show when={screenshotBusy() && !screenshotResult()}>
              <Spinner size="inline" label="Capturing screenshot" />
            </Show>
            <Show when={shownScreenshot()}>
              {(state) => (
                <div
                  class="dev-browser__inspection-result"
                  role="status"
                  aria-label="Screenshot result"
                  aria-busy={screenshotBusy() ? 'true' : 'false'}
                >
                  <strong>Screenshot reference</strong>
                  <span>Reference: {state().reference.id}</span>
                  <span>
                    Dimensions: {state().reference.width} × {state().reference.height}
                  </span>
                  <span>Content type: {state().reference.contentType}</span>
                  <span>Expires: {state().reference.expiresAt}</span>
                  <span>Redacted: {String(state().reference.redacted)}</span>
                  <Show when={screenshotBusy()}>
                    <Spinner size="inline" label="Capturing a newer screenshot" />
                  </Show>
                </div>
              )}
            </Show>

            <div
              class={devTool() === 'lanes' ? 'dev-browser__identity' : 'sr-only'}
              role="status"
              data-lane-generation={activeLane()?.generation}
            >
              <Show when={devTool() === 'lanes'}>
                <Show
                  when={activeLane()}
                  fallback={<span class="dev-terminal-muted">No active lane</span>}
                >
                  {(lane) => (
                    <>
                      <strong>{LANE_KIND_LABEL[lane().kind]}</strong>
                      <span>{LANE_CONTROL_LABEL[lane().automationOwner]}</span>
                      <span
                        class={statusDotVariants({
                          tone: lane().automationOwner !== 'none' ? 'success' : 'neutral',
                        })}
                        aria-hidden="true"
                      />
                    </>
                  )}
                </Show>
              </Show>
            </div>
            <Show when={devTool() === 'lanes'}>
              <BrowserSectionLabel>Lanes</BrowserSectionLabel>
              <div role="group" aria-label="Browser lanes">
                <For each={laneItems()}>
                  {(lane) => (
                    <ListRowControl
                      as="button"
                      selected={lane.id === activeLane()?.id}
                      description={`${LANE_STATE_LABEL[lane.state]} · ${LANE_CONTROL_LABEL[lane.automationOwner]}`}
                      class="w-full text-start"
                      onClick={() => {
                        invalidateInspection()
                        clearScreenshotContext()
                        setActiveLaneId(lane.id)
                        void refetchTargets()
                        void refetchDiagnostics()
                      }}
                    >
                      {LANE_KIND_LABEL[lane.kind]}
                    </ListRowControl>
                  )}
                </For>
                <Show when={laneItems().length === 0}>
                  <div class="dev-browser__row">
                    <span class="dev-terminal-muted">No lanes yet — create one to start.</span>
                  </div>
                </Show>
              </div>
              <div class="dev-browser__actions">
                {/* One lane of a kind: a session's lanes of one kind share a profile, which only one
                    browser at a time can hold. */}
                <For
                  each={LANE_KINDS.filter(
                    (kind) => !laneItems().some((lane) => lane.kind === kind)
                  )}
                >
                  {(kind) => (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => createLane(kind, true)}
                    >
                      New {LANE_KIND_LABEL[kind]}
                    </Button>
                  )}
                </For>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!activeLane() || activeLane()?.kind === 'human_embedded'}
                  onClick={takeoverOrRelease}
                >
                  {activeLane()?.automationOwner === 'human_takeover'
                    ? 'Release capture (Esc)'
                    : 'Take over'}
                </Button>
                {/* A session's only lane opens again by itself, so there is nothing to close. */}
                <Show when={laneItems().length > 1}>
                  <Button type="button" variant="outline" size="sm" onClick={closeLane}>
                    Close lane
                  </Button>
                </Show>
              </div>

              <BrowserSectionLabel>Ports</BrowserSectionLabel>
              <For each={portRows()}>
                {(row) => (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    class="h-auto w-full justify-start text-start"
                    disabled={!portNavigationRequest(row)}
                    onClick={() => {
                      const request = portNavigationRequest(row)
                      if (!request) return
                      setActiveLaneId(request.lane.id)
                      setUrlFocused(false)
                      void dispatchNavigation(request)
                    }}
                  >
                    <span class="dev-browser__row-main py-1">
                      <span class="truncate">{row.processName ?? 'Listening'}</span>
                      <span class="dev-browser__row-meta">
                        {row.host}:{row.port} · {row.owner === 'adea' ? 'ADEA' : row.owner}
                        {row.health === 'stale' ? ' · stale' : ''}
                      </span>
                    </span>
                    <Badge
                      size="sm"
                      variant={
                        portNavigationRequest(row)
                          ? 'success'
                          : row.health === 'stale'
                            ? 'destructive'
                            : 'outline'
                      }
                    >
                      {portNavigationRequest(row)
                        ? 'preview'
                        : row.owner === 'adea'
                          ? 'observed'
                          : 'external'}
                    </Badge>
                  </Button>
                )}
              </For>

              <BrowserSectionLabel>Targets</BrowserSectionLabel>
              <For each={targetItems()}>
                {(target) => (
                  <div class="dev-browser__row">
                    <span class="dev-browser__row-main">
                      <span
                        class={target.title ? 'truncate' : 'dev-browser__target-url'}
                        title={target.title || undefined}
                      >
                        {target.title || target.url}
                      </span>
                      <span class="dev-browser__row-meta">{target.type}</span>
                    </span>
                  </div>
                )}
              </For>
            </Show>

            <Show when={devTool() === 'inspect'}>
              <BrowserSectionLabel>Inspect</BrowserSectionLabel>
              <div class="dev-browser__actions" data-picker="">
                <Button
                  type="button"
                  variant={picking() ? 'secondary' : 'outline'}
                  size="sm"
                  aria-pressed={picking() ? 'true' : 'false'}
                  disabled={!activeLane() || !activePageTarget()}
                  onClick={() => setPicking((on) => !on)}
                >
                  <MousePointerClick aria-hidden="true" />
                  <span class="min-w-0 truncate">
                    {picking() ? 'Click an element on the page' : 'Select an element'}
                  </span>
                </Button>
              </div>
              <div
                class={picked()?.element ? 'dev-browser__picked' : 'sr-only'}
                role="status"
                aria-label={picked()?.element ? 'Selected element' : undefined}
                data-picked-element={picked()?.element ? '' : undefined}
              >
                <Show when={picked()?.element ? picked() : undefined}>
                  {(inspection) => (
                    <>
                      <code class="dev-browser__picked-name">
                        {inspection().element!.tag}
                        {inspection().element!.elementId
                          ? `#${inspection().element!.elementId}`
                          : ''}
                        {inspection()
                          .element!.classes.map((name) => `.${name}`)
                          .join('')}
                      </code>
                      <span class="dev-browser__row-meta">{inspection().element!.selector}</span>
                      <div class="dev-browser__actions">
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          disabled={sendToChat.busy()}
                          onClick={() => sendToChat.sendElement(inspection())}
                        >
                          <MessageSquarePlus aria-hidden="true" />
                          Send to chat
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => sendPickedToTerminal(inspection())}
                        >
                          Send to terminal
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            void copyPicked(inspection().element!.selector, 'selector')
                          }
                        >
                          Copy selector
                        </Button>
                        <Show when={inspection().element!.elementId}>
                          {(id) => (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => void copyPicked(id(), 'ID')}
                            >
                              Copy ID
                            </Button>
                          )}
                        </Show>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => void copyPicked(inspection().element!.html, 'HTML')}
                        >
                          Copy HTML
                        </Button>
                        <Show when={inspection().element!.text}>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void copyPicked(inspection().element!.text, 'text')}
                          >
                            Copy text
                          </Button>
                        </Show>
                      </div>
                    </>
                  )}
                </Show>
              </div>
              <form class="dev-browser__inspect" onSubmit={inspectSelector}>
                <Label for="dev-browser-inspection-selector">CSS selector</Label>
                <Input
                  id="dev-browser-inspection-selector"
                  type="text"
                  size="sm"
                  aria-label="CSS selector"
                  maxlength={512}
                  autocomplete="off"
                  spellcheck={false}
                  value={inspectionSelector()}
                  onInput={(event) => {
                    setInspectionSelector(event.currentTarget.value)
                    invalidateInspection()
                  }}
                />
                <Button
                  type="submit"
                  variant="outline"
                  size="sm"
                  disabled={
                    !activeLane() ||
                    !activePageTarget() ||
                    targets.loading ||
                    inspectionSelector().trim().length === 0 ||
                    inspectionSelector().trim().length > 512 ||
                    inspectionBusy()
                  }
                >
                  <Show when={inspectionBusy()}>
                    <Spinner size="inline" label={false} />
                  </Show>
                  Inspect selector
                </Button>
              </form>
              <div
                class={activeInspectionResult() ? 'dev-browser__inspection-result' : 'sr-only'}
                role="status"
                aria-label={activeInspectionResult() ? 'Inspection result' : undefined}
              >
                <Show when={activeInspectionResult()}>
                  {(state) => (
                    <>
                      <Show
                        when={state().value.nodeId}
                        fallback={<span>No matching element.</span>}
                      >
                        <span>
                          {state().value.role ?? 'Element'}
                          {state().value.name ? ` · ${state().value.name}` : ''}
                        </span>
                        <Show when={state().value.bounds}>
                          {(bounds) => (
                            <span>
                              x {bounds().x} · y {bounds().y} · width {bounds().width} · height{' '}
                              {bounds().height}
                            </span>
                          )}
                        </Show>
                      </Show>
                    </>
                  )}
                </Show>
              </div>
            </Show>

            <Show when={devTool() === 'console'}>
              <BrowserSectionLabel>Diagnostics</BrowserSectionLabel>
              <div class="dev-browser__stream-stats" aria-label="Page stream" aria-live="off">
                {streamStatsLabel(streamStats())}
              </div>
              <div class="dev-browser__diagnostics" aria-label="Console and network diagnostics">
                <For each={diagnosticItems()}>
                  {(entry) => (
                    <div class="dev-browser__diagnostic" data-level={entry.level}>
                      <span class="dev-browser__row-meta">
                        {entry.level === 'error' || entry.level === 'warning'
                          ? `${entry.category} ${entry.level}`
                          : entry.category}
                      </span>
                      <span>{entry.message}</span>
                    </div>
                  )}
                </For>
                <Show when={diagnosticItems().length === 0}>
                  <span class="dev-terminal-muted">No console or network events.</span>
                </Show>
              </div>
            </Show>
          </div>
          <Show
            when={mountedLane()}
            keyed
            fallback={
              <div class="dev-browser__viewport" data-state="no-lane">
                <div class="dev-browser__viewport-state" role="status">
                  <Show
                    when={!creatingLane() && paneError()}
                    fallback={<Spinner label="Opening a browser for this session" />}
                  >
                    {(shown) => (
                      <>
                        <span class="dev-terminal-muted">
                          The browser did not open: {shown().message}
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void createLane('task_owned')}
                        >
                          Try again
                        </Button>
                      </>
                    )}
                  </Show>
                </div>
              </div>
            }
          >
            {(lane) => (
              <BrowserViewport
                lane={lane}
                streams={runtime().streams?.()}
                attach={(operation, body) => {
                  const fence = captureSessionFence()
                  return executeDevUtilityCommand<DevStreamGrant>(fence, operation, body, {
                    kind: 'browser_lane',
                    id: lane.id,
                    generation: lane.generation,
                  })
                }}
                fitViewport={(size) => fitLaneViewport(lane.id, size)}
                responsive={Boolean(viewportForActiveLane())}
                zoom={freeViewport()?.zoom}
                canvasRef={(element) => (pageCanvas = element)}
                refitKey={refitKey()}
                onStats={setStreamStats}
                onLocation={() => void refetchTargets()}
                onLaneMoved={() => void refetchLanes()}
                onDownload={announceRefusedDownload}
                picker={
                  picking()
                    ? {
                        inspectAt: inspectAtPoint,
                        onPick: (inspection) => {
                          setPicked(inspection)
                          setPicking(false)
                        },
                        onCancel: () => setPicking(false),
                      }
                    : undefined
                }
                blank={() => (
                  <div class="dev-browser__blank">
                    <span>Enter a URL above to open a page.</span>
                    <For each={portRows().filter((row) => portNavigationRequest(row))}>
                      {(row) => (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          class="max-w-full"
                          title={`${row.processName ?? 'Dev server'} · ${row.host}:${row.port}`}
                          onClick={() => {
                            const request = portNavigationRequest(row)
                            if (!request) return
                            setUrlFocused(false)
                            void dispatchNavigation(request)
                          }}
                        >
                          <span class="min-w-0 truncate">{row.processName ?? 'Dev server'}</span>
                          <span class="shrink-0">
                            · {row.host}:{row.port}
                          </span>
                        </Button>
                      )}
                    </For>
                  </div>
                )}
              />
            )}
          </Show>
        </Show>
      </Show>

      <Show when={cookiesOpen() && mountedLane()} keyed>
        {(lane) => (
          <CookieImportPanel
            laneId={lane.id}
            generation={lane.generation}
            run={(operation, body, resource) => {
              // The panel's own lane, not a fresh read of the active one: the panel mounts with a
              // lane that can still be pending, and its first read runs a microtask later, where
              // the active lane read outside the render is the committed one (none yet, after a
              // session switch). A panel whose lane is replaced is unmounted with it.
              const fence = captureSessionFence()
              if (
                !fence ||
                !fence.isCurrent() ||
                lane.runtimeSessionId !== fence.context.runtimeSessionId ||
                !sameScope(lane.scope, fence.context.scope) ||
                (resource !== undefined &&
                  (resource.kind !== 'browser_lane' ||
                    resource.id !== lane.id ||
                    resource.generation !== lane.generation))
              )
                return Promise.reject(new DevUtilityContextChangedError())
              return executeDevUtilityCommand(fence, operation, body, resource)
            }}
            onClose={() => setCookiesOpen(false)}
          />
        )}
      </Show>

      <Show when={miniPreviewOpen()}>
        <MiniPreview
          lane={activeLane()}
          page={() => pageCanvas}
          onClose={() => setMiniPreviewOpen(false)}
        />
      </Show>
    </section>
  )
}
