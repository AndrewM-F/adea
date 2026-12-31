// Live browser lane engine: one headless Chrome per lane, driven over CDP.
//
// The shell itself remains the Electrobun window (system webview, or CEF on
// Linux). Browser lanes get their own Chrome process and owner-only profile
// directory, so a lane can never reuse the shell or another lane's profile.
// Navigation is paused at the CDP Fetch request boundary and every document
// hop goes back through the
// provider admission hook before it is continued. The engine is deliberately
// injected at the WebView seam in tests; production spawns the resolved Chrome
// itself and drives it over its debugging pipe (chrome-pipe.ts), keeping the
// `Bun.WebView` surface the engine was written against.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import {
  BROWSER_VIDEO_FRAME_BYTES_MAX,
  decodeCbor,
  encodeCbor,
  type BrowserInspectedElement,
  type BrowserVideoPage,
  type DevStreamFrame,
} from '../../../../../../packages/types/src/dev-runtime'
import type { StreamProvider } from '../channel/server'

import { CaptureError, captureFitted } from './capture'
import { hostBrowserResolveDeps, resolveLaneBrowser } from './browser-resolve'
import { desktopDataDir } from '../../desktop-profile'
import { createPipeWebView, PipeUnsupportedError } from './chrome-pipe'
import { laneCookieKeyArgv } from './lane-cookie-cipher'
import type { ImportedCookie } from './cookie-import'
import { createLiveLaneCookieStore } from './lane-cookie-store'
import { ensureHeadlessShell, type HeadlessShellProgress } from './headless-shell'
import { hostLogWriter } from './host-log'
import { createPageDiagnostics } from './page-diagnostics'
import {
  LANE_AGENT_BINDING,
  LANE_AGENT_SCRIPT,
  LANE_AGENT_WORLD,
  LANE_COPY_SCRIPT,
  parseLaneAgentReport,
  popupChoice,
  type LaneAgentReport,
} from './lane-agent'
import {
  cdpInputFor,
  parseLaneInputBatch,
  reflectedInputSequence,
  type LaneInputBatch,
  type LaneInputEvent,
} from './lane-input'
import {
  createLaneScreencast,
  frameAspectMatches,
  jpegPixelSize,
  pageSurface,
  screencastFpsFor,
  type LaneScreencast,
} from './screencast'
import { createSubprocessWebView, queueCdp } from './webview-host'
import type {
  LaneEngine,
  LaneHopAdmission,
  LaneNavigationHooks,
  LaneNavigationOutcome,
} from './providers'
import type { BrowserLaneRecord, LaneViewport } from './lane-registry'

type WebViewEvent = { data: unknown }

/** Narrow testable surface over Bun.WebView. */
export type BrowserWebView = Readonly<{
  url: string
  title: string
  navigate(url: string): Promise<void>
  /** Loads the document again; a `navigate` to the address already shown with a `#` does not. */
  reload?(): Promise<void>
  evaluate<T = unknown>(script: string): Promise<T>
  screenshot(options: {
    encoding: 'buffer'
    format: 'png' | 'jpeg' | 'webp'
    quality?: number
  }): Promise<Buffer>
  cdp<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
  addEventListener(type: string, listener: (event: WebViewEvent) => void): void
  resize(width: number, height: number): Promise<void>
  click(x: number, y: number): Promise<void>
  type(text: string): Promise<void>
  press(key: string): Promise<void>
  scroll(dx: number, dy: number): Promise<void>
  close(): void
  /** Calls `listener` when the browser or its page dies on its own (never after `close`). */
  onGone?(listener: (reason: string) => void): void
  /**
   * Out-of-process frames (cross-site iframes) as CDP sessions of their own, on hosts that have
   * them (the pipe client). Without it only the page's in-process frames get the page agent.
   */
  frames?: LaneFrameSessions
  /** Windows the page opens, which are pages of their own. */
  windows?: LaneWindows
}>

type LaneWindows = Readonly<{
  /** Pauses each document request outside the lane's own top frame until it is answered. */
  gateDocuments(listener: (event: WebViewEvent) => void): Promise<void>
  /** Calls and events of the whole browser rather than of one page. */
  cdp<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
  addEventListener(type: string, listener: (event: WebViewEvent) => void): void
}>

type LaneFrameSessions = Readonly<{
  cdp<T = unknown>(sessionId: string, method: string, params?: Record<string, unknown>): Promise<T>
  addEventListener(
    type: string,
    listener: (event: WebViewEvent & { sessionId: string }) => void
  ): void
}>

export type BrowserWebViewFactory = (options: {
  width: number
  height: number
  headless: true
  /** `path` is the resolved browser executable (browser-resolve.ts), when the engine resolved one. */
  backend: { type: 'chrome'; url: false; argv?: string[]; path?: string }
  dataStore: { directory: string }
  console: (type: string, ...args: unknown[]) => void
}) => BrowserWebView

type BrowserEngineDiagnostic = Readonly<{
  level: 'info' | 'warning' | 'error'
  category: 'console' | 'network' | 'crash' | 'policy'
  message: string
  /**
   * A fixed, content-free code for a failure of the host itself. Only these reach the durable
   * host log; page console and network entries (which can carry URLs, account names or local
   * paths) stay in the lane's scoped diagnostics.
   */
  hostCode?: BrowserHostFailureCode
}>

type BrowserHostFailureCode =
  | 'screencast-ack-failed'
  | 'resize-reapply-failed'
  | 'frame-invalid'
  | 'input-failed'
  | 'file-dialog-failed'
  | 'file-set-failed'
  | 'screencast-start-failed'
  | 'navigation-refused'
  | 'browser-gone'
  | 'no-browser'
  | 'resize-failed'
  | 'stream-setup-failed'

export type BrowserFrameStream = Parameters<StreamProvider>[0]

export type BunWebViewLaneEngineOptions = Readonly<{
  /** Owner-only root for persistent lane profiles. */
  dataDir?: string
  webViewFactory?: BrowserWebViewFactory
  /**
   * Overrides the WebView backend availability probe. The default probe
   * checks for `Bun.WebView` on this host; tests script the engine-less
   * host with `() => false`. Only consulted when no `webViewFactory` is
   * injected.
   */
  webViewBackendProbe?: () => boolean
  /** Resolves a granted lane before its first stream/screenshot/navigation. */
  laneLookup?: (laneId: string) => BrowserLaneRecord | undefined
  laneGeneration?: (laneId: string) => number | undefined
  onDiagnostic?: (laneId: string, diagnostic: BrowserEngineDiagnostic) => void
  /**
   * The durable host log, beside Chrome's own stderr. Defaults to the data dir's browser host log
   * when no `webViewFactory` is injected. It is given only content-free host failure codes.
   */
  hostLog?: (line: string) => void
  /** How long a page may answer nothing before its script is stopped; tests shorten it. */
  pageStuckMs?: number
  /** Cookies a lane's browser takes as it starts: Chrome drops those without an end from its file. */
  startCookies?: (lane: BrowserLaneRecord) => readonly ImportedCookie[]
  onEscape?: (laneId: string) => void
  now?: () => number
  /**
   * Resolves the browser executable before a lane's first view, reporting a first-use download's
   * progress. Defaults to the installed Chrome, Edge on Windows, or the pinned headless shell
   * (browser-resolve.ts, headless-shell.ts) when no `webViewFactory` is injected.
   */
  resolveExecutable?: (report: (progress: HeadlessShellProgress) => void) => Promise<string>
  /**
   * The shell's native open-file dialog, for a page's file input. Without it a page's file
   * chooser stays closed.
   */
  pickFiles?: (request: Readonly<{ multiple: boolean }>) => Promise<readonly string[]>
  /** The platform the lane's Chrome runs on (key commands differ on macOS). */
  platform?: NodeJS.Platform
  /**
   * How long a lane's Chrome may sit with no pane watching it and no engine call before it is
   * closed (LANE_IDLE_AFTER_MS by default). The lane itself stays: the next call starts a new
   * Chrome on the same profile and opens the page it was showing.
   */
  idleAfterMs?: number
  /** Runs the idle check every `ms` until the returned stop is called; a real interval by default. */
  idleTimer?: (run: () => void, ms: number) => () => void
  /** A lane's Chrome was closed for idleness: the registry rests the lane as suspended. */
  onIdleSuspend?: (laneId: string) => void
  /** An idle-closed lane has a Chrome again: the registry takes it out of its idle rest. */
  onIdleResume?: (laneId: string) => void
  /**
   * Opens `url` again in a lane whose Chrome was closed for idleness, through the provider's
   * navigation gate (the URL is admitted afresh, like any navigation). Without it the lane comes
   * back on a blank page.
   */
  restoreNavigation?: (lane: BrowserLaneRecord, url: string) => Promise<unknown>
}>

/** A lane's Chrome closes after this long with no pane watching it and no engine call. */
const LANE_IDLE_AFTER_MS = 10 * 60_000
/** The idle check's period, at most: an idle lane closes within this much of its deadline. */
const LANE_IDLE_CHECK_MS = 60_000

const defaultIdleTimer = (run: () => void, ms: number): (() => void) => {
  const timer = setInterval(run, ms)
  ;(timer as { unref?: () => void }).unref?.()
  return () => clearInterval(timer)
}

/** Page-started navigations tracked at once per lane; older ones are forgotten. */
const MAX_PAGE_NAVIGATIONS = 16

type NavigationState = {
  hooks: Pick<LaneNavigationHooks, 'admitHop'>
  hops: { url: string; status: number }[]
  refused?: { code: 'ssrf_blocked' | 'navigation_blocked'; reason: string }
  /**
   * The requests of an explicit navigation's own chain: its first document request and each
   * redirect of one of them. Anything else the main frame loads meanwhile is the page's.
   */
  requestIds?: Set<string>
  /** Chrome moved within the document it shows (only the `#` differs), so nothing was requested. */
  withinDocument?: boolean
  /** The page wants a name and password: the pane asks, and the answer opens the page. */
  signIn?: boolean
}

type Subscriber = {
  session: BrowserFrameStream
  pacer: LaneScreencast
  creditBytes: number
  /** The read stream's control frames (`data`, canonical CBOR) are numbered on their own. */
  controlSequence: bigint
  /** Whether the stream is sent frames and control (a read grant). */
  watches: boolean
}

type LaneState = {
  lane: BrowserLaneRecord
  view: BrowserWebView
  targetId: string
  rootFrameId?: string
  frames: Map<string, FrameState>
  navigation?: NavigationState
  /** Opens the provider's gate for a navigation the page starts itself; set by `navigate`. */
  pageNavigationGate?: LaneNavigationHooks['pageNavigation']
  /** Page-started navigations by the paused request id of their latest hop. */
  pageNavigations: Map<string, NavigationState>
  viewportSequence: number
  frameSequence: bigint
  screencastStarted: boolean
  subscribers: Set<Subscriber>
  /** The main frame's address as Chrome last reported it (frame and same-document moves). */
  location?: string
  /** The page agent's isolated worlds (lane-agent.ts): the main frame's and each frame's. */
  agentContexts: Map<string, AgentContext>
  /** The open popup's agent and the id that agent gave it, by the id the pane knows it by. */
  popupContexts: Map<string, { context: AgentContext; agentId: string }>
  popupSequence: number
  /** The page's open question for a name and password, and the answer until Chrome asks again. */
  signIn?: Readonly<{ id: string; origin: string }>
  /** The origin the last answer went to: asked again at once, it was wrong. */
  signInTried?: string
  credentials?: Readonly<{ origin: string; username: string; password: string }>
  signInSequence: number
  copySequence: number
  /** Out-of-process frames attached as sessions: each one's frame and the session it hangs from. */
  frameSessions: Map<string, { frameId: string; parent?: string }>
  /** The newest pane batches Chrome has handled, with when (wall clock), for latency. */
  handledInputs: { seq: number; at: number }[]
  /** When a person last pressed a button or key in the pane (a file chooser needs one). */
  lastHumanInputAt: number
  /** Where the pointer last was, and whether it holds the left button. */
  mouse: Readonly<{ x: number; y: number; modifiers: number; held: boolean }>
  /** What the page is dragging, while it drags. */
  drag?: unknown
  /** Inputs that must run before later ones (a resize, a legacy awaited input). */
  inputBarrier?: Promise<void>
  /** The document's scrollable size, refreshed from `Page.getLayoutMetrics` as frames arrive. */
  contentSize?: { width: number; height: number }
  metricsAt: number
  metricsPending: boolean
  /** The latest pointer and page reports, replayed to a stream that attaches later. */
  pointer?: LaneAgentReport
  pageReport?: LaneAgentReport
  inputWarnedAt: number
  /** The larger surface the page sits in, once frames show one (pageSurface in screencast.ts). */
  surface?: Readonly<{ width: number; height: number }>
  /** The newest viewport waiting to be applied, and the run applying them (applyViewport). */
  pendingViewport?: LaneViewport
  viewportApplying?: Promise<void>
  /** The device metrics last applied, re-applied when frames stop matching them. */
  metrics: LaneMetrics
  /** Frames in a row whose pixels or CSS size disagree with `metrics`. */
  frameMismatches: number
  metricsReassertedAt: number
  /** Settles once the view is prepared; a call that finds the lane earlier waits for it. */
  ready?: Promise<void>
  /** When an engine call last used the lane or a pane last watched it (the idle clock). */
  lastActiveAt: number
}

/** One page-agent world: in the page's own session, or in an out-of-process frame's session. */
type AgentContext = Readonly<{
  session?: string
  contextId: number
  frameId?: string
  /** The main frame's world, which alone speaks for the page (its background, the selection). */
  main: boolean
}>

/** Names the gate of the windows a page opens where a session id is expected. */
const WINDOWS_SESSION = 'windows'

const MAX_AGENT_CONTEXTS = 256
/** How long after a person's press or key a page may still copy for them, as in Chrome itself. */
const COPY_AFTER_INPUT_MS = 5000
const MAX_FRAME_DEPTH = 8

function agentKey(session: string | undefined, contextId: number): string {
  return `${session ?? ''}#${contextId}`
}

type LaneMetrics = Readonly<{
  width: number
  height: number
  deviceScaleFactor: number
  mobile: boolean
}>

/** Frames in a row that may disagree with the lane's metrics before they are applied again. */
const FRAME_MISMATCH_REASSERT = 10
const METRICS_REASSERT_INTERVAL_MS = 2000

type FrameState = Readonly<{
  id: string
  parentId?: string
  url: string
  title: string
}>

function frameTargetId(laneId: string, frameId: string): string {
  return `browser-frame-${laneId}-${frameId}`
}

function closeSubscribers(
  state: LaneState,
  code: 'normal' | 'stale_generation' | 'incompatible',
  reason: string
): void {
  for (const subscriber of state.subscribers) {
    try {
      subscriber.session.close(code, reason)
    } catch {
      // A socket can close while a frame is being published.
    }
  }
  state.subscribers.clear()
  stopScreencastWhenUnwatched(state)
}

function removeSubscriber(state: LaneState, subscriber: Subscriber): void {
  subscriber.pacer.close()
  state.subscribers.delete(subscriber)
  stopScreencastWhenUnwatched(state)
}

/**
 * With no pane watching, Chrome stops drawing frames: a started screencast otherwise kept encoding a
 * JPEG for every change of the page (every animation frame of an animated one), and the shell kept
 * decoding and acking each, for as long as the lane lived. The next pane to attach starts it again
 * with the lane's current bounds.
 */
function stopScreencastWhenUnwatched(state: LaneState): void {
  if (state.subscribers.size > 0 || !state.screencastStarted) return
  state.screencastStarted = false
  try {
    state.view.cdp('Page.stopScreencast').catch(() => undefined)
  } catch {
    // A view that is already gone draws nothing.
  }
}

/**
 * The scale the lane's Chrome renders at. A screencast frame is the page's CSS size times the
 * browser's own device scale; the emulated `deviceScaleFactor` changes `devicePixelRatio` but not
 * the frame, so a Chrome at 1 sent CSS-pixel frames that a Retina pane upscaled into a blur. At 2
 * a frame has one pixel per Retina screen pixel; each pane's frame is capped at its own scale
 * (`screencastBounds`), so a 1x pane is not sent frames it would only downsample.
 */
export const LANE_RENDER_SCALE = 2
/**
 * `--disable-smooth-scrolling`: a wheel moves the page by its whole delta in one frame. With smooth
 * scrolling the lane animates it over several frames, and the pane's predicted scroll (which
 * already moved the full delta) would snap back to the animation's first step.
 */
const LANE_CHROME_ARGV = [
  '--disable-background-networking',
  '--disable-smooth-scrolling',
  // The headless shell opens no second window at all; the pipe client closes one Chrome opens.
  '--block-new-web-contents',
  `--force-device-scale-factor=${LANE_RENDER_SCALE}`,
  // The lane profile's values must be sealed the way cookie import seals them (Linux: basic).
  ...laneCookieKeyArgv(process.platform),
]

/**
 * The screencast's frame format: JPEG keeps a 2x frame near 350 KB where PNG is over 2 MB. 90
 * keeps text edges clean at 2x; below it ringing shows around small type.
 */
const SCREENCAST_FORMAT = { format: 'jpeg', quality: 90 } as const

/**
 * The lane's frame-rate ceiling: 60 for a small frame, else the 30 default (screencast.ts). It is
 * counted at the render scale for every pane, so a 1x pane's smaller frames do not lift it to 60.
 */
export function laneFps(viewport: Readonly<{ width: number; height: number }>): number {
  const bounds = screencastBounds(viewport, LANE_RENDER_SCALE)
  return screencastFpsFor(bounds.maxWidth, bounds.maxHeight)
}

/** How often the document's scrollable size is re-read while frames arrive. */
const LAYOUT_METRICS_INTERVAL_MS = 250
/** Pane batches remembered for latency; a frame reflects the newest one handled before it. */
const HANDLED_INPUTS_KEPT = 32
/** A file chooser opens the native dialog only this soon after a person's click or key. */
const FILE_CHOOSER_GESTURE_MS = 10_000
/** A page that answers nothing for this long when another address opens is stopped. */
const PAGE_STUCK_MS = 1000
/** Most text one copy carries, sent in parts that each fit a control frame at 3 bytes a character. */
const CLIPBOARD_TEXT_MAX = 1024 * 1024
const CLIPBOARD_PART_CHARS = 16_000
/** A control frame larger than this drops its popup options from the end. */
const CONTROL_FRAME_BYTES_MAX = 60_000

/**
 * The screencast's frame limits for a viewport: its CSS size in device pixels at the pane's device
 * scale, capped at the render scale. A 1x pane gets 1x frames rather than 2x frames it would
 * downsample; a Retina pane keeps the 2x frame. Chrome scales each frame down to fit the bounds.
 */
export function screencastBounds(
  viewport: Readonly<{ width: number; height: number }>,
  paneScale: number
) {
  const scale =
    Number.isFinite(paneScale) && paneScale > 0
      ? Math.min(LANE_RENDER_SCALE, paneScale)
      : LANE_RENDER_SCALE
  return {
    maxWidth: Math.min(4096, Math.max(1, Math.round(viewport.width * scale))),
    maxHeight: Math.min(4096, Math.max(1, Math.round(viewport.height * scale))),
  }
}

/**
 * The lane's size and scale, set the same way everywhere: the window (so the surface Chrome
 * renders and screencasts is the viewport) and the emulated metrics (so `innerWidth`, media
 * queries and `devicePixelRatio` match it). Without the override, Bun.WebView's resize left
 * `devicePixelRatio` at 1 while Chrome rendered at 2, so pages chose 1x images; and a window a
 * few pixels short of the viewport (full headless Chrome's frame) gave frames of another aspect.
 */
async function applyLaneMetrics(view: BrowserWebView, metrics: LaneMetrics): Promise<void> {
  await view.resize(metrics.width, metrics.height)
  await view.cdp('Emulation.setDeviceMetricsOverride', {
    width: metrics.width,
    height: metrics.height,
    deviceScaleFactor: metrics.deviceScaleFactor,
    mobile: metrics.mobile,
  })
}

/** A lane record's viewport as device metrics: its scale, or the render scale when it has none. */
function laneMetrics(viewport: BrowserLaneRecord['viewport'], mobile = false): LaneMetrics {
  const scale = viewport.deviceScaleFactor
  return {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor:
      typeof scale === 'number' && Number.isFinite(scale) && scale > 0 ? scale : LANE_RENDER_SCALE,
    mobile,
  }
}

async function prepareBrowserView(view: BrowserWebView, metrics: () => LaneMetrics): Promise<void> {
  await view.navigate('about:blank')
  // Under a forced device scale the first window is not the size it was asked for.
  await applyLaneMetrics(view, metrics())
  await view.cdp('Page.enable')
  await view.cdp('Runtime.enable')
  await view.cdp('DOM.enable')
  await view.cdp('Network.enable')
  await view.cdp('Fetch.enable', {
    handleAuthRequests: true,
    patterns: [{ requestStage: 'Request', resourceType: 'Document' }],
  })
  // Downloads are default denied for a lane. Full Chrome would save them to the person's own
  // Downloads folder, with nothing shown in the pane. The events let the pane say so.
  // Asked of the whole browser, a download that starts in a new window is announced too.
  await (view.windows ?? view).cdp('Browser.setDownloadBehavior', {
    behavior: 'deny',
    eventsEnabled: true,
  })
  // The page agent and the headless gaps it covers. Each is best effort: a Chrome without one
  // still streams and takes input.
  const optional = (method: string, params?: Record<string, unknown>) =>
    view.cdp(method, params).catch(() => undefined)
  await optional('Runtime.addBinding', {
    name: LANE_AGENT_BINDING,
    executionContextName: LANE_AGENT_WORLD,
  })
  await optional('Page.addScriptToEvaluateOnNewDocument', {
    source: LANE_AGENT_SCRIPT,
    worldName: LANE_AGENT_WORLD,
    runImmediately: true,
  })
  await optional('Page.addScriptToEvaluateOnNewDocument', { source: LANE_COPY_SCRIPT })
  // Browser-side messages (an intervention, a deprecation, a CSP refusal) for the console list.
  await optional('Log.enable')
  await optional('Page.setInterceptFileChooserDialog', { enabled: true })
  // A drag inside the page is the system's to run, and a headless browser has no such system.
  await optional('Input.setInterceptDrags', { enabled: true })
  // A headless page is never the focused window: without this it shows no caret or :focus.
  await optional('Emulation.setFocusEmulationEnabled', { enabled: true })
  // Cross-site frames run out of process: each attaches paused, gets the agent, then runs. Only a
  // host that can talk to them asks, or every such frame would wait forever.
  if (view.frames) await optional('Target.setAutoAttach', FRAME_AUTO_ATTACH)
}

const FRAME_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
}

/**
 * Readies one out-of-process frame as the page itself is readied: the agent's binding and
 * script, the domains the lane reads (contexts, network diagnostics, document gating), its own
 * nested frames, and then lets it run. Every step is best effort, and the frame always runs.
 */
async function prepareFrameSession(frames: LaneFrameSessions, session: string): Promise<void> {
  const optional = (method: string, params?: Record<string, unknown>) =>
    frames.cdp(session, method, params).catch(() => undefined)
  // Chrome runs a new-document script in a session only with its Page domain on.
  await optional('Page.enable')
  await optional('Runtime.addBinding', {
    name: LANE_AGENT_BINDING,
    executionContextName: LANE_AGENT_WORLD,
  })
  await optional('Page.addScriptToEvaluateOnNewDocument', {
    source: LANE_AGENT_SCRIPT,
    worldName: LANE_AGENT_WORLD,
    runImmediately: true,
  })
  await optional('Page.addScriptToEvaluateOnNewDocument', { source: LANE_COPY_SCRIPT })
  await optional('Runtime.enable')
  await optional('DOM.enable')
  await optional('Network.enable')
  await optional('Log.enable')
  // A link followed inside the frame is a navigation of the frame's own target: it is gated here.
  await optional('Fetch.enable', {
    handleAuthRequests: true,
    patterns: [{ requestStage: 'Request', resourceType: 'Document' }],
  })
  await optional('Target.setAutoAttach', FRAME_AUTO_ATTACH)
  await optional('Runtime.runIfWaitingForDebugger')
}

const MAX_INPUT_BYTES = 4096
const MAX_TEXT_INPUT = 4096

/**
 * The profile root every lane lives under. Exported because a lane's profile is
 * addressed from outside the engine too (the cookie import target writes the
 * profile's own store), and two formulas for one path is how an import ends up
 * confidently writing a store the browser never reads.
 */
function browserLaneProfileRoot(dataDir?: string): string {
  const root = dataDir ?? desktopDataDir()
  return join(root, 'dev-runtime', 'browser', 'profiles')
}

export function browserLaneProfileDirectory(
  lane: Pick<BrowserLaneRecord, 'profileDirectory'>,
  dataDir?: string
): string {
  return join(browserLaneProfileRoot(dataDir), lane.profileDirectory)
}

/** Where the browser host processes' stderr is kept: the packaged app's own stderr is discarded. */
function browserHostLogPath(dataDir?: string): string {
  return join(dataDir ?? desktopDataDir(), 'logs', 'browser-host.log')
}

type LaneBrowserHost = 'pipe' | 'bun-webview'

/**
 * Which host runs a lane's Chrome. `ADEA_BROWSER_HOST=bun-webview` or `=pipe` chooses; otherwise
 * the debugging pipe, except on Windows: Chrome there reads its pipe from inherited fds 3 and 4,
 * which Bun's Windows spawn has not been shown to hand over, so Windows starts on Bun.WebView.
 */
export function laneBrowserHost(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>
): LaneBrowserHost {
  if (env.ADEA_BROWSER_HOST === 'bun-webview') return 'bun-webview'
  if (env.ADEA_BROWSER_HOST === 'pipe') return 'pipe'
  return platform === 'win32' ? 'bun-webview' : 'pipe'
}

const useBunWebView = () => laneBrowserHost(process.platform, process.env) === 'bun-webview'

type LaneHostDeps = Readonly<{
  platform: NodeJS.Platform
  env: Readonly<Record<string, string | undefined>>
  /** `unusable` is called when the pipe turns out not to work after its spawn returned. */
  pipe: (options: Parameters<BrowserWebViewFactory>[0], unusable: () => void) => BrowserWebView
  bunWebView: BrowserWebViewFactory
  log?: (line: string) => void
}>

/**
 * The lane factory: the chosen host, and Bun.WebView from then on once the pipe proves it cannot
 * work here. Anywhere, a spawn that cannot open the pipe (`PipeUnsupportedError`) falls back at
 * once. On Windows, a browser that exits before its first pipe record also counts, so the lane's
 * recovery relaunch runs on Bun.WebView. Elsewhere such an exit stays a browser crash.
 */
export function laneHostFactory(deps: LaneHostDeps): BrowserWebViewFactory {
  let host = laneBrowserHost(deps.platform, deps.env)
  const fallBack = (reason: string) => {
    if (host === 'bun-webview') return
    deps.log?.(`the debugging pipe is unavailable here (${reason}); using Bun.WebView`)
    host = 'bun-webview'
  }
  return (options) => {
    if (host === 'pipe') {
      try {
        return deps.pipe(options, () => {
          if (deps.platform === 'win32') fallBack('the browser exited before it answered')
        })
      } catch (error) {
        if (!(error instanceof PipeUnsupportedError)) throw error
        fallBack(error.message)
      }
    }
    return deps.bunWebView(options)
  }
}

function defaultFactory(logPath: string): BrowserWebViewFactory {
  return laneHostFactory({
    platform: process.platform,
    env: process.env,
    pipe: (options, unusable) =>
      createPipeWebView(options, { logPath, onExitBeforeFirstRecord: unusable }),
    // Bun's Chrome backend only runs on a main thread. The packaged shell is a worker, so there
    // the view lives in a child process (webview-host.ts), whose stderr goes to `logPath`.
    bunWebView: (options) =>
      Bun.isMainThread
        ? queueCdp(new Bun.WebView(options) as unknown as BrowserWebView)
        : createSubprocessWebView(options, process.execPath, logPath),
    log: hostLogWriter(logPath),
  })
}

/** The installed Chromium, or the pinned headless shell after a first-use download. */
function defaultResolveExecutable(
  dataDir: string,
  log?: (line: string) => void
): NonNullable<BunWebViewLaneEngineOptions['resolveExecutable']> {
  return async (report) => {
    const found = resolveLaneBrowser(hostBrowserResolveDeps())
    if (found.kind === 'installed') return found.path
    log?.(`no usable installed browser (${found.reason}); using the pinned headless shell`)
    return ensureHeadlessShell({ dataDir, onProgress: report })
  }
}

/**
 * Whether this host can construct the headless WebView backend at all. An
 * engine-less host (no `Bun.WebView`) is an environmental absence, not a lane
 * fault: live-target operations must refuse typed-`capability_unavailable`
 * instead of letting the bare factory TypeError crash the lane.
 */
function probeBunWebViewBackend(): boolean {
  if (!useBunWebView()) return typeof Bun.spawn === 'function'
  const backend = (globalThis as { Bun?: { WebView?: unknown } }).Bun?.WebView
  return typeof backend === 'function'
}

/** A frame's page state from its screencast metadata, or undefined when it reports none. */
export function framePage(
  metadata: Record<string, unknown> | undefined,
  contentSize: { width: number; height: number } | undefined,
  inputSequence: number | undefined
): BrowserVideoPage | undefined {
  const scrollX = metadata?.scrollOffsetX
  const scrollY = metadata?.scrollOffsetY
  const scale = metadata?.pageScaleFactor ?? 1
  const inRange = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
  if (!inRange(scrollX, -1e7, 1e7) || !inRange(scrollY, -1e7, 1e7) || !inRange(scale, 0.01, 100))
    return undefined
  const size =
    contentSize && inRange(contentSize.width, 0, 1e7) && inRange(contentSize.height, 0, 1e7)
      ? {
          contentWidth: Math.round(contentSize.width),
          contentHeight: Math.round(contentSize.height),
        }
      : {}
  return {
    scrollX,
    scrollY,
    scale,
    ...size,
    ...(inputSequence === undefined ? {} : { inputSequence }),
  }
}

function messageFrom(value: unknown): string {
  if (typeof value === 'string') return value.slice(0, 4096)
  // An Error serializes to `{}`; its message is the diagnostic.
  if (value instanceof Error) return (value.message || value.name).slice(0, 4096)
  if (value && typeof value === 'object') {
    const descriptor = value as { description?: unknown; value?: unknown }
    const description = descriptor.description
    if (typeof description === 'string') return description.slice(0, 4096)
    const describedValue = descriptor.value
    if (typeof describedValue === 'string') return describedValue.slice(0, 4096)
  }
  try {
    return JSON.stringify(value).slice(0, 4096)
  } catch {
    return 'browser diagnostic could not be serialized'
  }
}

/** Bounds a browser console line without formatting arguments past the 4 KiB cap. */
function boundedConsoleLog(type: string, args: readonly unknown[]): string {
  if (type.length >= 4096) return type.slice(0, 4096)
  let out = `${type}: `
  if (out.length >= 4096) return out.slice(0, 4096)
  for (let index = 0; index < args.length; index += 1) {
    if (index > 0) {
      if (out.length >= 4096) return out
      out += ' '
      if (out.length >= 4096) return out
    }
    const text = messageFrom(args[index])
    if (out.length + text.length >= 4096) return `${out}${text}`.slice(0, 4096)
    out += text
  }
  return out
}

function boundsFromQuad(
  quad: unknown
): { x: number; y: number; width: number; height: number } | undefined {
  if (!Array.isArray(quad) || quad.length < 8) return undefined
  const points = quad.filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value)
  )
  if (points.length < 8) return undefined
  const xs = points.filter((_value, index) => index % 2 === 0)
  const ys = points.filter((_value, index) => index % 2 === 1)
  const left = Math.min(...xs)
  const right = Math.max(...xs)
  const top = Math.min(...ys)
  const bottom = Math.max(...ys)
  return { x: left, y: top, width: right - left, height: bottom - top }
}

function inputObject(bytes: Uint8Array): Record<string, unknown> | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_INPUT_BYTES) return undefined
  try {
    const decoded = decodeCbor(bytes).value
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return undefined
    return decoded as Record<string, unknown>
  } catch {
    return undefined
  }
}

function finite(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function keyName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return undefined
  return value
}

/** Runs a navigation until it ends or a newer one takes over; then stops it and rejects. */
async function untilAborted(
  signal: AbortSignal | undefined,
  run: () => Promise<void>,
  stop: () => unknown
): Promise<void> {
  if (!signal) return run()
  const { promise: aborted, reject } = Promise.withResolvers<never>()
  const abort = () => {
    stop()
    reject(Object.assign(new Error('another address was opened'), { code: 'navigation_blocked' }))
  }
  if (signal.aborted) abort()
  signal.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([aborted, signal.aborted ? aborted : run()])
  } finally {
    signal.removeEventListener('abort', abort)
    aborted.catch(() => undefined)
  }
}

function requireCdpLane(lane: BrowserLaneRecord): void {
  if (lane.kind === 'human_embedded')
    throw Object.assign(
      new Error('the packaged CEF BrowserView/CDP handle is not exposed by Electrobun'),
      { code: 'capability_unavailable' }
    )
}

/** Selectors are DATA, never code: they are embedded into a
 *  \`Runtime.evaluate\` expression by the transport, so anything outside the
 *  CSS-selector grammar's inert characters is refused before it can reach a
 *  JS-string context. Backslash, backtick, braces, angle brackets, and
 *  control characters have no business in an Adea-issued selector and are the
 *  classic expression-breakout characters. */
const SAFE_SELECTOR = /^[A-Za-z0-9_\-#.[\]="'',:;()>*~+^$|\s]+$/

function assertSafeSelector(selector: string): string {
  if (selector.length === 0 || selector.length > 512 || !SAFE_SELECTOR.test(selector)) {
    throw Object.assign(new Error('selector contains characters outside the safe grammar'), {
      code: 'invalid_argument',
    })
  }
  return selector
}

function isUnavailableBoxModelError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Could not compute box model')
}

/**
 * Describes one element for the picker. A constant function, called on the node the DOM domain
 * found, in an isolated world: the page's own scripts cannot stand in for these reads.
 */
const DESCRIBE_ELEMENT = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  if (!element) return null;
  const escape = (value) => (globalThis.CSS && CSS.escape ? CSS.escape(value) : value);
  const step = (node) => {
    if (node.id) return '#' + escape(node.id);
    let part = node.tagName.toLowerCase();
    for (const name of Array.from(node.classList).slice(0, 3)) part += '.' + escape(name);
    const parent = node.parentElement;
    if (parent) {
      const same = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
    }
    return part;
  };
  const parts = [];
  for (let node = element; node && node.nodeType === 1 && parts.length < 6; node = node.parentElement) {
    parts.unshift(step(node));
    if (node.id || node.tagName === 'BODY') break;
  }
  const rect = element.getBoundingClientRect();
  const text = (element.innerText || element.textContent || '').trim();
  return {
    tag: element.tagName.toLowerCase(),
    elementId: element.id || '',
    classes: Array.from(element.classList).slice(0, 16).map((name) => name.slice(0, 128)),
    selector: parts.join(' > ').slice(0, 1024),
    html: element.outerHTML.slice(0, 8192),
    text: text.slice(0, 2048),
    role: (element.getAttribute('role') || element.tagName.toLowerCase()).slice(0, 128),
    name: (element.getAttribute('aria-label') || text).slice(0, 2048),
    bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
  };
}`

type DescribedElement = {
  tag: string
  elementId: string
  classes: string[]
  selector: string
  html: string
  text: string
  role: string
  name: string
  bounds: { x: number; y: number; width: number; height: number }
}

async function inspectPoint(
  view: BrowserWebView,
  laneId: string,
  rootFrameId: string | undefined,
  point: { x: number; y: number }
): Promise<
  Readonly<{
    nodeId?: string
    role?: string
    name?: string
    bounds?: { x: number; y: number; width: number; height: number }
    element?: BrowserInspectedElement
  }>
> {
  await view.cdp('DOM.getDocument', { depth: 0 })
  const located = await view.cdp<{ backendNodeId?: number; nodeId?: number }>(
    'DOM.getNodeForLocation',
    {
      x: point.x,
      y: point.y,
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: true,
    }
  )
  if (typeof located.backendNodeId !== 'number') return {}
  let executionContextId: number | undefined
  if (rootFrameId) {
    const world = await view.cdp<{ executionContextId?: number }>('Page.createIsolatedWorld', {
      frameId: rootFrameId,
      worldName: `adea-picker-${laneId}`,
      grantUniveralAccess: false,
    })
    executionContextId = world.executionContextId
  }
  const resolved = await view.cdp<{ object?: { objectId?: string } }>('DOM.resolveNode', {
    backendNodeId: located.backendNodeId,
    ...(typeof executionContextId === 'number' ? { executionContextId } : {}),
  })
  const objectId = resolved.object?.objectId
  if (!objectId) return {}
  try {
    const described = await view.cdp<{
      result?: { value?: DescribedElement | null }
    }>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: DESCRIBE_ELEMENT,
      returnByValue: true,
    })
    const value = described.result?.value
    if (!value || typeof value.tag !== 'string') return {}
    const isNumber = (n: unknown) => typeof n === 'number' && Number.isFinite(n)
    const bounds =
      value.bounds &&
      isNumber(value.bounds.x) &&
      isNumber(value.bounds.y) &&
      isNumber(value.bounds.width) &&
      isNumber(value.bounds.height)
        ? value.bounds
        : undefined
    return {
      nodeId: String(located.nodeId ?? located.backendNodeId),
      ...(value.role ? { role: value.role } : {}),
      name: value.name ?? '',
      ...(bounds ? { bounds } : {}),
      element: {
        tag: value.tag.slice(0, 64),
        ...(value.elementId ? { elementId: value.elementId.slice(0, 256) } : {}),
        classes: Array.isArray(value.classes) ? value.classes.slice(0, 16) : [],
        selector: value.selector,
        html: value.html,
        text: value.text,
      },
    }
  } finally {
    await view.cdp('Runtime.releaseObject', { objectId }).catch(() => undefined)
  }
}

async function inspectFrame(
  view: BrowserWebView,
  laneId: string,
  frame: FrameState,
  selector: string
): Promise<
  Readonly<{
    nodeId?: string
    role?: string
    name?: string
    bounds?: { x: number; y: number; width: number; height: number }
  }>
> {
  const world = await view.cdp<{ executionContextId?: number }>('Page.createIsolatedWorld', {
    frameId: frame.id,
    worldName: `adea-picker-${laneId}`,
    grantUniveralAccess: false,
  })
  if (typeof world.executionContextId !== 'number') return {}
  const selected = await view.cdp<{ result?: { objectId?: string } }>('Runtime.evaluate', {
    contextId: world.executionContextId,
    expression: `document.querySelector(${JSON.stringify(assertSafeSelector(selector))})`,
    returnByValue: false,
  })
  const objectId = selected.result?.objectId
  if (!objectId) return {}
  try {
    const node = await view.cdp<{ nodeId?: number }>('DOM.requestNode', {
      objectId,
    })
    const description = await view.cdp<{
      result?: {
        value?: {
          role?: string
          name?: string
          bounds?: { x: number; y: number; width: number; height: number }
        }
      }
    }>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function () {
        const rect = this.getBoundingClientRect();
        return {
          role: this.getAttribute('role') || this.tagName.toLowerCase(),
          name: this.getAttribute('aria-label') || this.textContent?.trim()?.slice(0, 2048) || '',
          bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        };
      }`,
      returnByValue: true,
    })
    const value = description.result?.value
    return {
      ...(typeof node.nodeId === 'number' ? { nodeId: String(node.nodeId) } : {}),
      ...(value?.role ? { role: value.role } : {}),
      ...(value?.name !== undefined ? { name: value.name } : {}),
      ...(value?.bounds ? { bounds: value.bounds } : {}),
    }
  } finally {
    await view.cdp('Runtime.releaseObject', { objectId }).catch(() => undefined)
  }
}

export function createBunWebViewLaneEngine(
  options: BunWebViewLaneEngineOptions = {}
): LaneEngine & {
  attachStream(session: BrowserFrameStream): void
  close(lane: BrowserLaneRecord): void
  generationChanged(laneId: string, generation: number): void
} {
  const factory = options.webViewFactory ?? defaultFactory(browserHostLogPath(options.dataDir))
  const dataDir = options.dataDir ?? desktopDataDir()
  const now = options.now ?? (() => Date.now())
  const lanes = new Map<string, LaneState>()
  const profileOwners = new Map<string, string>()

  // A live engine also keeps its failures in the host log, beside Chrome's own stderr.
  const hostLog =
    options.hostLog ??
    (options.webViewFactory || options.webViewBackendProbe
      ? undefined
      : hostLogWriter(browserHostLogPath(options.dataDir)))
  const resolveExecutable =
    options.resolveExecutable ??
    (options.webViewFactory ? undefined : defaultResolveExecutable(dataDir, hostLog))

  function diagnostic(laneId: string, value: BrowserEngineDiagnostic): void {
    options.onDiagnostic?.(laneId, value)
    if (value.hostCode !== undefined && value.level !== 'info')
      hostLog?.(`[${value.level}] lane ${laneId}: ${value.hostCode}`)
  }

  function directoryFor(lane: BrowserLaneRecord): string {
    return browserLaneProfileDirectory(lane, dataDir)
  }

  function profileDirectory(lane: BrowserLaneRecord): string {
    const directory = directoryFor(lane)
    const owner = profileOwners.get(directory)
    if (owner && owner !== lane.id)
      throw Object.assign(new Error('browser profile is already attached to another live lane'), {
        code: 'capability_unavailable',
      })
    profileOwners.set(directory, lane.id)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    return directory
  }

  function currentGeneration(state: LaneState): number {
    return options.laneGeneration?.(state.lane.id) ?? state.lane.generation
  }

  function ensureGeneration(state: LaneState): boolean {
    const generation = currentGeneration(state)
    if (generation === state.lane.generation) return true
    closeSubscribers(state, 'stale_generation', 'browser lane generation changed')
    return false
  }

  async function ackScreencast(state: LaneState, data: Record<string, unknown>): Promise<void> {
    const sessionId = data.sessionId
    if (typeof sessionId !== 'number' && typeof sessionId !== 'string') return
    try {
      await state.view.cdp('Page.screencastFrameAck', { sessionId })
    } catch (error) {
      diagnostic(state.lane.id, {
        level: 'warning',
        category: 'crash',
        message: `browser screencast acknowledgement failed: ${messageFrom(error)}`,
        hostCode: 'screencast-ack-failed',
      })
    }
  }

  /** Re-reads the document's scrollable size, at most every 250 ms, without holding a frame. */
  function refreshLayoutMetrics(state: LaneState): void {
    if (state.metricsPending || now() - state.metricsAt < LAYOUT_METRICS_INTERVAL_MS) return
    state.metricsPending = true
    state.metricsAt = now()
    state.view
      .cdp<{
        cssContentSize?: { width?: number; height?: number }
        contentSize?: { width?: number; height?: number }
      }>('Page.getLayoutMetrics')
      .then((metrics) => {
        const size = metrics.cssContentSize ?? metrics.contentSize
        if (typeof size?.width === 'number' && typeof size.height === 'number')
          state.contentSize = { width: size.width, height: size.height }
      })
      .catch(() => undefined)
      .finally(() => {
        state.metricsPending = false
      })
  }

  /** Sends one control message (canonical CBOR in a `data` frame) to every watching stream. */
  function sendControl(state: LaneState, value: Record<string, unknown>): void {
    let bytes = encodeCbor(value)
    // A popup with very many options is cut to fit one relay frame.
    if (bytes.byteLength > CONTROL_FRAME_BYTES_MAX && Array.isArray(value.options)) {
      let kept = value.options as unknown[]
      while (bytes.byteLength > CONTROL_FRAME_BYTES_MAX && kept.length > 1) {
        kept = kept.slice(0, Math.floor(kept.length / 2))
        bytes = encodeCbor({ ...value, options: kept })
      }
    }
    if (bytes.byteLength > CONTROL_FRAME_BYTES_MAX) return
    for (const subscriber of state.subscribers) sendControlTo(subscriber, bytes)
  }

  function sendControlTo(subscriber: Subscriber, bytes: Uint8Array): void {
    if (!subscriber.watches) return
    subscriber.controlSequence += 1n
    try {
      subscriber.session.send({
        type: 'data',
        sequence: subscriber.controlSequence.toString(10),
        bytes,
      })
    } catch {
      // A closing socket drops the message; the next one carries current state.
    }
  }

  /**
   * Frames that keep disagreeing with the lane's metrics mean the window and the emulation drifted
   * apart (a resize Chrome took only in part): they are applied again, at most every 2 s.
   */
  function frameMismatch(state: LaneState): void {
    state.frameMismatches += 1
    if (state.frameMismatches < FRAME_MISMATCH_REASSERT) return
    if (now() - state.metricsReassertedAt < METRICS_REASSERT_INTERVAL_MS) return
    state.metricsReassertedAt = now()
    state.frameMismatches = 0
    void applyLaneMetrics(state.view, state.metrics).catch((error: unknown) =>
      diagnostic(state.lane.id, {
        level: 'warning',
        category: 'policy',
        message: `the browser lane's size could not be applied again: ${messageFrom(error)}`,
        hostCode: 'resize-reapply-failed',
      })
    )
  }

  function publishFrame(state: LaneState, data: Record<string, unknown>): void {
    const encoded = data.data
    if (typeof encoded !== 'string' || !ensureGeneration(state)) return
    let bytes: Uint8Array
    try {
      const decoded = Buffer.from(encoded, 'base64')
      bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
    } catch {
      diagnostic(state.lane.id, {
        level: 'warning',
        category: 'network',
        message: 'browser screencast frame was not valid base64',
        hostCode: 'frame-invalid',
      })
      return
    }
    if (bytes.byteLength === 0 || bytes.byteLength > BROWSER_VIDEO_FRAME_BYTES_MAX) return
    state.frameSequence += 1n
    const metadata =
      data.metadata && typeof data.metadata === 'object'
        ? (data.metadata as Record<string, unknown>)
        : undefined
    const dimension = (key: 'deviceWidth' | 'deviceHeight', fallback: number): number => {
      const value = metadata?.[key]
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 4096
        ? value
        : fallback
    }
    const keyframe = Boolean(metadata?.isKeyFrame)
    // Chrome stamps a frame with when it was drawn (seconds since the epoch); the newest input it
    // had handled by then is the newest one the frame shows.
    const drawnAt =
      typeof metadata?.timestamp === 'number' && Number.isFinite(metadata.timestamp)
        ? metadata.timestamp * 1000
        : Date.now()
    const page = framePage(
      metadata,
      state.contentSize,
      reflectedInputSequence(state.handledInputs, drawnAt)
    )
    refreshLayoutMetrics(state)
    let width = dimension('deviceWidth', state.metrics.width)
    let height = dimension('deviceHeight', state.metrics.height)
    const pixels = jpegPixelSize(bytes)
    // A page narrower than a window can be (a phone) comes in the corner of a larger surface: the
    // frame names the page, and the pane draws only that corner.
    const surface = pageSurface(pixels, { width, height }, state.metrics)
    if (surface) {
      width = state.metrics.width
      height = state.metrics.height
      surfaceSeen(state, surface)
    }
    const consistent = Boolean(surface) || !pixels || frameAspectMatches(pixels, { width, height })
    if (!consistent || width !== state.metrics.width || height !== state.metrics.height)
      frameMismatch(state)
    else state.frameMismatches = 0
    // A frame whose pixels show another area than its metadata names (a surface mid-resize) would
    // be drawn stretched and mapped wrong; the next frame comes within a frame interval.
    if (!consistent) return
    const shown: BrowserVideoPage | undefined = surface
      ? {
          ...(page ?? { scrollX: 0, scrollY: 0, scale: 1 }),
          surfaceWidth: surface.width,
          surfaceHeight: surface.height,
        }
      : page
    const frame = {
      sequence: state.frameSequence.toString(10),
      generation: state.lane.generation,
      viewportSequence: state.viewportSequence,
      width,
      height,
      keyframe,
      bytes,
      ...(shown ? { page: shown } : {}),
    }
    for (const subscriber of state.subscribers) {
      if (subscriber.session.grant.resource.generation !== state.lane.generation) {
        removeSubscriber(state, subscriber)
        try {
          subscriber.session.close('stale_generation', 'browser lane generation changed')
        } catch {
          // Closed socket.
        }
        continue
      }
      if (subscriber.watches) subscriber.pacer.publish(frame)
    }
  }

  async function applyOneViewport(state: LaneState, viewport: LaneViewport): Promise<void> {
    state.metrics = laneMetrics(viewport, viewport.mobile)
    state.frameMismatches = 0
    state.surface = undefined
    await applyLaneMetrics(state.view, state.metrics)
    state.viewportSequence += 1
    for (const subscriber of state.subscribers) subscriber.pacer.setMaxFps(laneFps(viewport))
    // New bounds for the new size. Chrome refuses a second start while one runs ("Screencast is
    // already active"), which left the old bounds: a grown pane got frames scaled down to the
    // old size, soft. The screencast is stopped and started again with the new bounds.
    if (state.screencastStarted) {
      await state.view.cdp('Page.stopScreencast').catch(() => undefined)
      await state.view.cdp('Page.startScreencast', {
        ...SCREENCAST_FORMAT,
        ...screencastBounds(viewport, state.metrics.deviceScaleFactor),
        everyNthFrame: 1,
      })
    }
  }

  /**
   * A surface larger than the page shares the frame's pixels with the blank beyond the page: the
   * screencast is restarted once with the surface's bounds so the page keeps its full scale.
   */
  function surfaceSeen(
    state: LaneState,
    surface: Readonly<{ width: number; height: number }>
  ): void {
    const known = state.surface
    if (known && known.width === surface.width && known.height === surface.height) return
    state.surface = surface
    if (!state.screencastStarted) return
    void (async () => {
      await state.view.cdp('Page.stopScreencast').catch(() => undefined)
      if (!state.screencastStarted || state.surface !== surface) return
      await state.view
        .cdp('Page.startScreencast', {
          ...SCREENCAST_FORMAT,
          ...screencastBounds(surface, state.metrics.deviceScaleFactor),
          everyNthFrame: 1,
        })
        .catch(() => undefined)
    })()
  }

  function inputFailed(state: LaneState, error: unknown): void {
    // One diagnostic a second at most: a dead view fails every queued input at once.
    if (now() - state.inputWarnedAt < 1000) return
    state.inputWarnedAt = now()
    diagnostic(state.lane.id, {
      level: 'warning',
      category: 'network',
      message: `browser input failed: ${messageFrom(error)}`,
      hostCode: 'input-failed',
    })
  }

  /**
   * A page caught in an endless loop never makes way for the next one, not even one on another
   * site, and Chrome takes no word about it once that one is on its way: its script is stopped
   * before.
   */
  async function stopStuckPage(state: LaneState): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const answered = state.view.cdp('Runtime.evaluate', { expression: '0' }).then(
      () => true,
      () => true
    )
    const waited = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), options.pageStuckMs ?? PAGE_STUCK_MS)
    })
    if (!(await Promise.race([answered, waited])))
      state.view.cdp('Runtime.terminateExecution').catch(() => undefined)
    clearTimeout(timer)
  }

  function recordHandled(state: LaneState, seq: number): void {
    state.handledInputs.push({ seq, at: Date.now() })
    if (state.handledInputs.length > HANDLED_INPUTS_KEPT)
      state.handledInputs.splice(0, state.handledInputs.length - HANDLED_INPUTS_KEPT)
  }

  /** The page's selection as text, sent to the pane for its clipboard. */
  async function copySelection(
    state: LaneState,
    event: Extract<LaneInputEvent, { t: 'copy' }>
  ): Promise<void> {
    // The selection is in the focused frame: each world answers only when its document has focus
    // (a frame's parent has focus too, so a frame's non-empty answer wins over the main one's).
    const contexts = [...state.agentContexts.values()]
    const answers = await Promise.all(
      contexts.map((context) =>
        cdpIn<{ result?: { value?: unknown } }>(state, context.session, 'Runtime.evaluate', {
          contextId: context.contextId,
          expression:
            'document.hasFocus() && globalThis.__adeaLaneSelection ? globalThis.__adeaLaneSelection() : ""',
          returnByValue: true,
        })
          .then((result) => (typeof result.result?.value === 'string' ? result.result.value : ''))
          .catch(() => '')
      )
    )
    const framed = answers.find((answer, index) => answer && !contexts[index]!.main)
    const text = framed ?? answers.find((answer, index) => answer && contexts[index]!.main) ?? ''
    sendText(state, { kind: 'clipboard', id: event.id }, text.slice(0, CLIPBOARD_TEXT_MAX))
  }

  /** Sends text to the pane, in parts when it is longer than one message holds. */
  function sendText(
    state: LaneState,
    message: Readonly<{ kind: string; id: number }>,
    copied: string
  ): void {
    // Whole when it fits: a pane of an older Adea takes the first part for all of it.
    const whole = { ...message, text: copied }
    if (encodeCbor(whole).byteLength <= CONTROL_FRAME_BYTES_MAX) {
      sendControl(state, whole)
      return
    }
    let at = 0
    do {
      let end = at + CLIPBOARD_PART_CHARS
      // A character of two code units stays in one part.
      if (/[\ud800-\udbff]/.test(copied[end - 1] ?? '')) end += 1
      sendControl(state, {
        ...message,
        text: copied.slice(at, end),
        ...(end < copied.length ? { more: true } : {}),
      })
      at = end
    } while (at < copied.length)
  }

  /** The pane's popover choice, applied in the page by the agent that opened the popup. */
  async function commitPopup(
    state: LaneState,
    event: Extract<LaneInputEvent, { t: 'popup' }>
  ): Promise<void> {
    const open = state.popupContexts.get(event.id)
    state.popupContexts.delete(event.id)
    const choice = popupChoice(event.choice)
    if (open === undefined || !choice) return
    // Both arguments are checked data (an id like `p12`, an index or a date/colour value) written
    // as JSON literals; nothing from the page reaches this expression.
    await cdpIn(state, open.context.session, 'Runtime.evaluate', {
      contextId: open.context.contextId,
      expression: `globalThis.__adeaLaneCommit(${JSON.stringify(open.agentId)}, ${JSON.stringify(choice)})`,
      returnByValue: true,
    }).catch((error: unknown) => inputFailed(state, error))
  }

  /**
   * A page (or a frame in it) wants a name and password. The answer the person gave is used once:
   * asked again, it was wrong. Without one the load ends as if Cancel was pressed, so nothing waits
   * on the person, and the pane asks; the answer then loads the page again.
   */
  function handleAuthRequired(state: LaneState, value: unknown, session?: string): void {
    const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
    const challenge = (record.authChallenge ?? {}) as Record<string, unknown>
    if (typeof record.requestId !== 'string') return
    const origin = typeof challenge.origin === 'string' ? challenge.origin : ''
    const document = record.resourceType === undefined || record.resourceType === 'Document'
    const given = state.credentials?.origin === origin ? state.credentials : undefined
    if (given) state.credentials = undefined
    const answer = given
      ? { response: 'ProvideCredentials', username: given.username, password: given.password }
      : { response: 'CancelAuth' }
    void cdpIn(state, session, 'Fetch.continueWithAuth', {
      requestId: record.requestId,
      authChallengeResponse: answer,
    }).catch(() => undefined)
    if (given) {
      state.signInTried = origin
      return
    }
    if (!document || !origin) return
    state.signInSequence = (state.signInSequence % 999_999_999) + 1
    state.signIn = { id: `s${state.signInSequence}`, origin }
    if (state.navigation && session === undefined) state.navigation.signIn = true
    sendControl(state, {
      kind: 'sign-in',
      id: state.signIn.id,
      origin: origin.slice(0, 300),
      realm: typeof challenge.realm === 'string' ? challenge.realm.slice(0, 200) : '',
      wrong: state.signInTried === origin,
    })
    state.signInTried = undefined
  }

  async function signIn(
    state: LaneState,
    event: Extract<LaneInputEvent, { t: 'sign-in' }>
  ): Promise<void> {
    const asked = state.signIn
    if (!asked || asked.id !== event.id) return
    state.signIn = undefined
    state.credentials = {
      origin: asked.origin,
      username: event.username,
      password: event.password,
    }
    await state.view.cdp('Page.reload').catch((error: unknown) => inputFailed(state, error))
  }

  function dragTo(state: LaneState, type: string, data: unknown): Promise<unknown> {
    const { x, y, modifiers } = state.mouse
    return state.view
      .cdp('Input.dispatchDragEvent', { type, x, y, modifiers, data })
      .catch((error: unknown) => inputFailed(state, error))
  }

  /** The page began dragging something: it follows the pointer until the button is let go. */
  function dragStarted(state: LaneState, data: unknown): void {
    const dragged = (data as { data?: unknown } | undefined)?.data
    if (!dragged) return
    void dragTo(state, 'dragEnter', dragged)
    void dragTo(state, 'dragOver', dragged)
    // Let go before the page said it was dragging.
    if (state.mouse.held) state.drag = dragged
    else void dragTo(state, 'drop', dragged)
  }

  /** Moves or ends the drag under way with this event; undefined when it is not the drag's. */
  function dragEvent(state: LaneState, event: LaneInputEvent): Promise<unknown> | undefined {
    if (event.t === 'move' || event.t === 'down' || event.t === 'up')
      state.mouse = {
        x: event.x,
        y: event.y,
        modifiers: event.modifiers,
        held: (event.buttons & 1) === 1,
      }
    const dragged = state.drag
    if (!dragged) return undefined
    if (event.t === 'move' && state.mouse.held) return dragTo(state, 'dragOver', dragged)
    if (event.t === 'up' && !state.mouse.held) {
      state.drag = undefined
      return dragTo(state, 'drop', dragged)
    }
    const escaped = event.t === 'key' && event.type === 'down' && event.key === 'Escape'
    if (!escaped && event.t !== 'move' && event.t !== 'down') return undefined
    // Given up, or let go where the pane did not see it: nothing is dropped.
    state.drag = undefined
    const cancelled = dragTo(state, 'dragCancel', dragged)
    return escaped ? cancelled : undefined
  }

  /**
   * Sends one batch's events to Chrome in order without waiting on each reply: the pipe keeps
   * their order. A copy reads the selection first, so the batch then waits for it before a cut
   * can change the page.
   */
  function dispatchBatch(state: LaneState, batch: LaneInputBatch): Promise<void> | undefined {
    const platform = options.platform ?? process.platform
    let last: Promise<unknown> | undefined
    const send = (event: LaneInputEvent) => {
      if (event.t === 'down' || (event.t === 'key' && event.type === 'down'))
        state.lastHumanInputAt = now()
      if (event.t === 'key' && event.type === 'down' && event.key === 'Escape')
        options.onEscape?.(state.lane.id)
      if (event.t === 'wheel') state.metricsAt = 0
      if (event.t === 'popup') {
        last = commitPopup(state, event)
        return
      }
      if (event.t === 'sign-in') {
        last = signIn(state, event)
        return
      }
      const dragged = dragEvent(state, event)
      if (dragged) {
        last = dragged
        return
      }
      const call = cdpInputFor(event, platform)
      if (!call) return
      last = state.view
        .cdp(call.method, call.params)
        .catch((error: unknown) => inputFailed(state, error))
    }
    const finish = () => {
      const handled = last ?? Promise.resolve()
      void handled.then(() => recordHandled(state, batch.seq))
    }
    const copyAt = batch.events.findIndex((event) => event.t === 'copy')
    if (copyAt === -1) {
      for (const event of batch.events) send(event)
      finish()
      return undefined
    }
    return (async () => {
      for (const event of batch.events) {
        if (event.t === 'copy') await copySelection(state, event)
        else send(event)
      }
      finish()
    })()
  }

  /**
   * Runs one input or resize frame. A batch is sent at once and returns nothing; a resize and the
   * older single-event inputs return the promise later inputs must wait behind.
   */
  function dispatchInput(state: LaneState, frame: DevStreamFrame): Promise<void> | undefined {
    if (frame.type === 'resize') {
      if (frame.cols < 1 || frame.rows < 1 || frame.cols > 4096 || frame.rows > 4096)
        return undefined
      return state.view.resize(frame.cols, frame.rows).then(() => {
        state.viewportSequence += 1
      })
    }
    if (frame.type !== 'input') return undefined
    const value = inputObject(frame.bytes)
    if (!value) return undefined
    const kind = value.kind
    if (kind === 'batch') {
      const batch = parseLaneInputBatch(value)
      return batch ? dispatchBatch(state, batch) : undefined
    }
    if (kind === 'click' && finite(value.x, 0, 4096) && finite(value.y, 0, 4096)) {
      state.lastHumanInputAt = now()
      return state.view.click(value.x, value.y)
    }
    if (kind === 'scroll' && finite(value.dx, -4096, 4096) && finite(value.dy, -4096, 4096)) {
      // A wheel under the pointer scrolls what the person is pointing at (a sidebar, a code
      // block); the view's own scroll always wheels the viewport's centre.
      if (finite(value.x, 0, 4096) && finite(value.y, 0, 4096))
        return state.view
          .cdp('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: value.x,
            y: value.y,
            deltaX: value.dx,
            deltaY: value.dy,
          })
          .then(() => undefined)
      return state.view.scroll(value.dx, value.dy)
    }
    if (kind === 'type' && typeof value.text === 'string' && value.text.length <= MAX_TEXT_INPUT)
      return state.view.type(value.text)
    if (kind === 'key') {
      const key = keyName(value.key)
      if (!key) return undefined
      state.lastHumanInputAt = now()
      if (key === 'Escape') options.onEscape?.(state.lane.id)
      return state.view.press(key)
    }
    return undefined
  }

  /** Admits one input frame (generation, viewport sequence, 240/s), then runs it in order. */
  function handleInput(state: LaneState, subscriber: Subscriber, frame: DevStreamFrame): void {
    if (frame.type !== 'input' && frame.type !== 'resize') return
    if (!ensureGeneration(state)) return
    if (frame.generation !== currentGeneration(state)) return
    if (frame.type === 'input') {
      const verdict = subscriber.pacer.admitInput(
        {
          sequence: frame.sequence,
          generation: frame.generation,
          viewportSequence: state.viewportSequence,
          bytes: frame.bytes,
        },
        currentGeneration(state)
      )
      if (!('accepted' in verdict)) {
        if (verdict.rejected === 'rate_limited' || verdict.rejected === 'limit_exceeded')
          inputFailed(state, new Error(`input ${verdict.rejected.replace('_', ' ')}`))
        return
      }
    }
    const run = () => {
      const pending = dispatchInput(state, frame)
      if (!pending) return
      const barrier: Promise<void> = pending
        .catch((error: unknown) => inputFailed(state, error))
        .finally(() => {
          if (state.inputBarrier === barrier) state.inputBarrier = undefined
        })
      state.inputBarrier = barrier
      return barrier
    }
    if (!state.inputBarrier) {
      try {
        run()
      } catch (error) {
        inputFailed(state, error)
      }
      return
    }
    // Behind a resize or an awaited input: this one waits its turn, and becomes the barrier.
    const queued: Promise<void> = state.inputBarrier
      .then(() => run())
      .catch((error: unknown) => inputFailed(state, error))
      .finally(() => {
        if (state.inputBarrier === queued) state.inputBarrier = undefined
      })
    state.inputBarrier = queued
  }

  /** A page's file input: the shell's open dialog, only right after a person used the pane. */
  async function handleFileChooser(state: LaneState, data: unknown): Promise<void> {
    const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const backendNodeId = record.backendNodeId
    if (typeof backendNodeId !== 'number' || !options.pickFiles) return
    if (now() - state.lastHumanInputAt > FILE_CHOOSER_GESTURE_MS) return
    let files: readonly string[]
    try {
      files = await options.pickFiles({
        multiple: record.mode === 'selectMultiple',
      })
    } catch (error) {
      diagnostic(state.lane.id, {
        level: 'warning',
        category: 'policy',
        message: `the file dialog could not open: ${messageFrom(error)}`,
        hostCode: 'file-dialog-failed',
      })
      return
    }
    const chosen = files.filter((file) => typeof file === 'string' && file.length > 0).slice(0, 100)
    if (chosen.length === 0) return
    await state.view
      .cdp('DOM.setFileInputFiles', {
        files: record.mode === 'selectMultiple' ? chosen : chosen.slice(0, 1),
        backendNodeId,
      })
      .catch((error: unknown) =>
        diagnostic(state.lane.id, {
          level: 'warning',
          category: 'policy',
          message: `the chosen files could not be set: ${messageFrom(error)}`,
          hostCode: 'file-set-failed',
        })
      )
  }

  /**
   * A page opening a new window (a `target=_blank` link, `window.open`). The lane shows one page,
   * so a window a person's click or key asked for opens in it, through the page's own navigation
   * gate; one the page opened by itself is refused.
   */
  function followNewWindow(state: LaneState, data: unknown): void {
    const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const url = typeof record.url === 'string' ? record.url : ''
    if (record.userGesture === true && /^https?:/i.test(url)) {
      state.view.cdp('Page.navigate', { url }).catch(() => undefined)
      return
    }
    diagnostic(state.lane.id, {
      level: 'warning',
      category: 'policy',
      message: `the page tried to open a new window: ${url || 'about:blank'}`.slice(0, 4096),
    })
  }

  /**
   * Answers a dialog of the page at once. A headless browser shows none, and one left open stops
   * the page: no frames, no input, and a navigation held at "leave this page?" never returns. An
   * alert and leaving are accepted; a question is answered Cancel, as nobody was asked.
   */
  function answerDialog(state: LaneState, data: unknown): void {
    const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const type = record.type
    const accept = type !== 'confirm' && type !== 'prompt'
    state.view.cdp('Page.handleJavaScriptDialog', { accept }).catch(() => undefined)
    if (type === 'beforeunload') return
    const text = typeof record.message === 'string' ? record.message : ''
    diagnostic(state.lane.id, {
      level: accept ? 'info' : 'warning',
      category: 'console',
      message: `${String(type)}: ${text}${accept ? '' : ' (answered Cancel)'}`.slice(0, 4096),
    })
  }

  /** A CDP call in the page's own session, an out-of-process frame's, or the windows' gate. */
  function cdpIn<T = unknown>(
    state: LaneState,
    session: string | undefined,
    method: string,
    params?: Record<string, unknown>
  ): Promise<T> {
    if (session === undefined) return state.view.cdp<T>(method, params)
    if (session === WINDOWS_SESSION) {
      if (!state.view.windows) return Promise.reject(new Error('this host has no window gate'))
      return state.view.windows.cdp<T>(method, params)
    }
    if (!state.view.frames) return Promise.reject(new Error('this host has no frame sessions'))
    return state.view.frames.cdp<T>(session, method, params)
  }

  /** Where a frame's element sits in its owner's local root, in CSS px (its content box). */
  async function ownerBox(
    state: LaneState,
    session: string | undefined,
    frameId: string
  ): Promise<{ x: number; y: number } | undefined> {
    const owner = await cdpIn<{ backendNodeId?: unknown }>(state, session, 'DOM.getFrameOwner', {
      frameId,
    }).catch(() => undefined)
    if (typeof owner?.backendNodeId !== 'number') return undefined
    const box = await cdpIn<{ model?: { content?: unknown } }>(state, session, 'DOM.getBoxModel', {
      backendNodeId: owner.backendNodeId,
    }).catch(() => undefined)
    const content = box?.model?.content
    if (!Array.isArray(content) || !finite(content[0], -1e6, 1e6) || !finite(content[1], -1e6, 1e6))
      return undefined
    return { x: content[0], y: content[1] }
  }

  /**
   * A frame's viewport origin in the page's, in CSS px. Each step adds the frame element's box in
   * its owner's local root, then continues from that root: an in-process frame's box is already
   * in the main frame's terms, and an out-of-process frame's is in its own session's root.
   */
  async function frameOffset(
    state: LaneState,
    context: AgentContext
  ): Promise<{ x: number; y: number } | undefined> {
    let session = context.session
    let frameId = context.frameId
    let x = 0
    let y = 0
    for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
      if (session === undefined && (frameId === undefined || frameId === state.rootFrameId))
        return { x, y }
      if (frameId === undefined) return undefined
      const local = session === undefined ? undefined : state.frameSessions.get(session)
      if (session !== undefined && !local) return undefined
      // A session's own root frame has its element in the parent session; any other frame has it
      // in the session it lives in.
      const owner = local && local.frameId === frameId ? local.parent : session
      const box = await ownerBox(state, owner, frameId)
      if (!box) return undefined
      x += box.x
      y += box.y
      if (owner === undefined) return { x, y }
      session = owner
      frameId = state.frameSessions.get(owner)?.frameId
    }
    return undefined
  }

  function agentWorldCreated(state: LaneState, data: unknown, session?: string): void {
    const context = (data as { context?: Record<string, unknown> } | undefined)?.context
    if (!context || context.name !== LANE_AGENT_WORLD || typeof context.id !== 'number') return
    const frameId = (context.auxData as { frameId?: unknown } | undefined)?.frameId
    const frame = typeof frameId === 'string' ? frameId : undefined
    // The main frame's world: a child frame's id is in the frame table, or not the root's.
    const main =
      session === undefined &&
      !(frame !== undefined && state.frames.has(frame)) &&
      (state.rootFrameId === undefined || frame === state.rootFrameId)
    const key = agentKey(session, context.id)
    state.agentContexts.delete(key)
    state.agentContexts.set(key, {
      ...(session === undefined ? {} : { session }),
      contextId: context.id,
      ...(frame === undefined ? {} : { frameId: frame }),
      main,
    })
    while (state.agentContexts.size > MAX_AGENT_CONTEXTS) {
      const oldest = state.agentContexts.keys().next().value
      if (oldest === undefined) break
      state.agentContexts.delete(oldest)
    }
  }

  function agentWorldsGone(
    state: LaneState,
    session: string | undefined,
    contextId?: number
  ): void {
    for (const [key, context] of state.agentContexts)
      if (
        context.session === session &&
        (contextId === undefined || context.contextId === contextId)
      )
        state.agentContexts.delete(key)
    for (const [id, open] of state.popupContexts)
      if (
        open.context.session === session &&
        (contextId === undefined || open.context.contextId === contextId)
      )
        state.popupContexts.delete(id)
  }

  function handleAgentReport(state: LaneState, data: unknown, session?: string): void {
    const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    if (record.name !== LANE_AGENT_BINDING) return
    const contextId = record.executionContextId
    // Only the agent's own worlds speak; a frame's world speaks for that frame alone.
    if (typeof contextId !== 'number') return
    const context = state.agentContexts.get(agentKey(session, contextId))
    if (!context) return
    const report = parseLaneAgentReport(record.payload)
    if (!report) return
    if (report.kind === 'page') {
      if (!context.main) return
      state.pageReport = report
      sendControl(state, report as unknown as Record<string, unknown>)
      return
    }
    if (report.kind === 'pointer') {
      // A wheel over a frame scrolls the frame first, so the pane does not scroll ahead of it.
      const pointer = context.main ? report : { ...report, scrollsDocument: false }
      state.pointer = pointer
      sendControl(state, pointer as unknown as Record<string, unknown>)
      return
    }
    if (report.kind === 'copied') {
      // Only what the person's own press or key led to: a page may not fill the clipboard alone.
      if (now() - state.lastHumanInputAt > COPY_AFTER_INPUT_MS) return
      state.copySequence += 1
      sendText(state, { kind: 'copied', id: state.copySequence }, report.text)
      return
    }
    if (report.kind === 'suggest' && report.options.length === 0) {
      sendControl(state, { kind: 'suggest', id: '', options: [] })
      return
    }
    void (async () => {
      const offset = context.main ? { x: 0, y: 0 } : await frameOffset(state, context)
      // A frame that cannot be placed on the page gets no popover rather than a misplaced one.
      if (!offset || !state.agentContexts.has(agentKey(session, contextId))) return
      const rect = {
        ...report.rect,
        x: report.rect.x + offset.x,
        y: report.rect.y + offset.y,
      }
      if (report.kind === 'notice') {
        sendControl(state, { ...report, rect })
        return
      }
      state.popupSequence = (state.popupSequence % 999_999_999) + 1
      const id = `p${state.popupSequence}`
      state.popupContexts.clear()
      state.popupContexts.set(id, { context, agentId: report.id })
      sendControl(state, {
        ...report,
        id,
        rect,
      } as unknown as Record<string, unknown>)
    })()
  }

  async function startScreencast(state: LaneState): Promise<void> {
    if (state.screencastStarted || state.subscribers.size === 0) return
    state.screencastStarted = true
    try {
      await state.view.cdp('Page.startScreencast', {
        ...SCREENCAST_FORMAT,
        ...screencastBounds(state.surface ?? state.metrics, state.metrics.deviceScaleFactor),
        everyNthFrame: 1,
      })
    } catch (error) {
      state.screencastStarted = false
      diagnostic(state.lane.id, {
        level: 'error',
        category: 'crash',
        message: `browser screencast could not start: ${messageFrom(error)}`,
        hostCode: 'screencast-start-failed',
      })
      closeSubscribers(state, 'incompatible', 'browser screencast unavailable')
    }
  }

  /**
   * The main frame now shows `url`, whoever moved it (a link, a form, script, history): the
   * address is kept for targets and the pane is told, so its URL field follows.
   */
  function pageMoved(state: LaneState, url: string): void {
    // Chrome's own error page stands in for a refused or failed load: the address stays put.
    if (url.length === 0 || url.length > 8192 || url.startsWith('chrome-error:')) return
    state.location = url
    state.signInTried = undefined
    sendControl(state, { kind: 'location', url })
  }

  function wireEvents(state: LaneState): void {
    state.view.addEventListener('Fetch.requestPaused', (event) => {
      void handlePausedRequest(state, event.data)
    })
    state.view.addEventListener('Fetch.authRequired', (event) => {
      handleAuthRequired(state, event.data)
    })
    state.view.addEventListener('Page.screencastFrame', (event) => {
      const data = event.data
      if (data && typeof data === 'object') {
        const record = data as Record<string, unknown>
        // Acked on arrival, before the frame is decoded or paced: Chrome draws the next frame
        // while this one travels to the pane.
        void ackScreencast(state, record)
        publishFrame(state, record)
      }
    })
    state.view.addEventListener('Runtime.executionContextCreated', (event) => {
      agentWorldCreated(state, event.data)
    })
    state.view.addEventListener('Runtime.executionContextDestroyed', (event) => {
      const id = (event.data as { executionContextId?: unknown } | undefined)?.executionContextId
      if (typeof id === 'number') agentWorldsGone(state, undefined, id)
    })
    state.view.addEventListener('Runtime.executionContextsCleared', () => {
      agentWorldsGone(state, undefined)
    })
    state.view.addEventListener('Runtime.bindingCalled', (event) => {
      handleAgentReport(state, event.data)
    })
    wireFrameSessions(state)
    ;(state.view.windows ?? state.view).addEventListener('Browser.downloadWillBegin', () => {
      sendControl(state, { kind: 'download' })
    })
    state.view.addEventListener('Page.fileChooserOpened', (event) => {
      void handleFileChooser(state, event.data)
    })
    state.view.addEventListener('Input.dragIntercepted', (event) => {
      dragStarted(state, event.data)
    })
    state.view.addEventListener('Page.windowOpen', (event) => {
      followNewWindow(state, event.data)
    })
    state.view.frames?.addEventListener('Page.windowOpen', (event) => {
      followNewWindow(state, event.data)
    })
    state.view.addEventListener('Page.javascriptDialogOpening', (event) => {
      answerDialog(state, event.data)
    })
    state.view.addEventListener('Page.frameNavigated', (event) => {
      const data = event.data
      const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
      const frame =
        record.frame && typeof record.frame === 'object'
          ? (record.frame as Record<string, unknown>)
          : undefined
      const id = frame?.id
      const url = frame?.url
      if (!frame || typeof id !== 'string' || typeof url !== 'string') return
      const parentId = typeof frame.parentId === 'string' ? frame.parentId : undefined
      if (!parentId) {
        state.rootFrameId = id
        // Chrome reports the fragment apart from the address.
        pageMoved(state, `${url}${typeof frame.urlFragment === 'string' ? frame.urlFragment : ''}`)
      } else
        state.frames.set(id, {
          id,
          parentId,
          url,
          title: typeof frame.name === 'string' ? frame.name : '',
        })
    })
    // A same-document move (an anchor, history.pushState or replaceState, a back or forward
    // between entries of one document) changes the address without a frameNavigated.
    state.view.addEventListener('Page.navigatedWithinDocument', (event) => {
      const data = event.data
      const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
      if (typeof record.url !== 'string') return
      if (state.rootFrameId !== undefined && record.frameId !== state.rootFrameId) return
      if (state.navigation) state.navigation.withinDocument = true
      pageMoved(state, record.url)
    })
    state.view.addEventListener('Page.frameDetached', (event) => {
      const data = event.data
      const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
      const id = record.frameId
      if (typeof id !== 'string') return
      state.frames.delete(id)
      for (const frame of state.frames.values())
        if (frame.parentId === id) state.frames.delete(frame.id)
    })
    const pageDiagnostics = createPageDiagnostics()
    for (const method of pageDiagnostics.methods) {
      const translate = (event: WebViewEvent) => {
        const translated = pageDiagnostics.translate(method, event.data)
        if (translated) diagnostic(state.lane.id, translated)
      }
      state.view.addEventListener(method, translate)
      state.view.frames?.addEventListener(method, translate)
    }
  }

  /**
   * Out-of-process frames: each attaches paused and is readied like the page (prepareFrameSession);
   * its agent worlds, reports and document requests are handled as the page's are, in its session.
   * Anything else that attaches (a worker) is simply let run.
   */
  function wireFrameSessions(state: LaneState): void {
    const frames = state.view.frames
    if (!frames) return
    const attached = (data: unknown, parent?: string) => {
      const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
      const session = record.sessionId
      const info =
        record.targetInfo && typeof record.targetInfo === 'object'
          ? (record.targetInfo as Record<string, unknown>)
          : {}
      if (typeof session !== 'string') return
      if (info.type !== 'iframe' || typeof info.targetId !== 'string') {
        void frames.cdp(session, 'Runtime.runIfWaitingForDebugger').catch(() => undefined)
        return
      }
      state.frameSessions.set(session, {
        frameId: info.targetId,
        ...(parent === undefined ? {} : { parent }),
      })
      void prepareFrameSession(frames, session)
    }
    const detached = (data: unknown) => {
      const session = (data as { sessionId?: unknown } | undefined)?.sessionId
      if (typeof session !== 'string') return
      state.frameSessions.delete(session)
      agentWorldsGone(state, session)
    }
    state.view.addEventListener('Target.attachedToTarget', (event) => attached(event.data))
    state.view.addEventListener('Target.detachedFromTarget', (event) => detached(event.data))
    frames.addEventListener('Target.attachedToTarget', (event) =>
      attached(event.data, event.sessionId)
    )
    frames.addEventListener('Target.detachedFromTarget', (event) => detached(event.data))
    frames.addEventListener('Runtime.executionContextCreated', (event) =>
      agentWorldCreated(state, event.data, event.sessionId)
    )
    frames.addEventListener('Runtime.executionContextDestroyed', (event) => {
      const id = (event.data as { executionContextId?: unknown } | undefined)?.executionContextId
      if (typeof id === 'number') agentWorldsGone(state, event.sessionId, id)
    })
    frames.addEventListener('Runtime.executionContextsCleared', (event) =>
      agentWorldsGone(state, event.sessionId)
    )
    frames.addEventListener('Runtime.bindingCalled', (event) =>
      handleAgentReport(state, event.data, event.sessionId)
    )
    frames.addEventListener('Fetch.authRequired', (event) => {
      handleAuthRequired(state, event.data, event.sessionId)
    })
    frames.addEventListener('Fetch.requestPaused', (event) => {
      void handlePausedRequest(state, event.data, event.sessionId)
    })
  }

  async function handlePausedRequest(
    state: LaneState,
    value: unknown,
    session?: string
  ): Promise<void> {
    const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
    const request =
      record.request && typeof record.request === 'object'
        ? (record.request as Record<string, unknown>)
        : {}
    const requestId = record.requestId
    const url = request.url
    if (typeof requestId !== 'string' || typeof url !== 'string') return
    const resourceType = record.resourceType
    if (resourceType !== undefined && resourceType !== 'Document') {
      try {
        await cdpIn(state, session, 'Fetch.continueRequest', { requestId })
      } catch {
        // The navigation may have ended while the subrequest was paused.
      }
      return
    }
    // A frame inside the page loading its document is not the page's navigation: it gets a gate of
    // its own, so an iframe that revisits a URL or is refused never fails (or blocks) the page.
    // Every document of an out-of-process frame is a frame's.
    const subframe =
      session !== undefined ||
      (state.rootFrameId !== undefined &&
        typeof record.frameId === 'string' &&
        record.frameId !== state.rootFrameId)
    // The explicit navigation owns only its own chain: its first document request and the
    // redirects of it. A page that navigates itself before its load event (a sign-in or bot check
    // that sends the browser to another URL and back) starts navigations of its own, each with a
    // fresh gate. Folding those into the explicit chain made Cloudflare's challenge hops on
    // claude.ai count as one redirect loop, and the third refused hop showed "claude.ai is blocked".
    const explicit = subframe ? undefined : ownedBy(state.navigation, requestId, record)
    const navigation = explicit ?? pageNavigationFor(state, requestId, record, session)
    if (!navigation) {
      try {
        await cdpIn(state, session, 'Fetch.failRequest', {
          requestId,
          errorReason: 'Aborted',
        })
      } catch {
        // The view may have closed.
      }
      return
    }
    let admission: LaneHopAdmission
    try {
      admission = await navigation.hooks.admitHop(url)
    } catch {
      admission = {
        allowed: false,
        code: 'navigation_blocked',
        reason: 'navigation admission failed',
      }
    }
    if (!admission.allowed) {
      navigation.refused = { code: admission.code, reason: admission.reason }
      diagnostic(state.lane.id, {
        level: 'warning',
        category: 'policy',
        message: admission.reason,
        hostCode: 'navigation-refused',
      })
      try {
        await cdpIn(state, session, 'Fetch.failRequest', {
          requestId,
          errorReason: 'BlockedByClient',
        })
      } catch {
        // The browser can close before the fail command is delivered.
      }
      return
    }
    navigation.hops.push({
      url: admission.normalizedUrl,
      status: Number(record.responseStatusCode) || 200,
    })
    try {
      await cdpIn(state, session, 'Fetch.continueRequest', {
        requestId,
        // Chromium follows the exact URL admitted by the provider. The
        // provider's pinned address ledger remains the source of truth for
        // redirect policy; engines without request interception are rejected.
        url: admission.normalizedUrl,
      })
    } catch (error) {
      navigation.refused = {
        code: 'navigation_blocked',
        reason: messageFrom(error),
      }
    }
  }

  /** The explicit navigation when this request is its first or a redirect of its chain. */
  function ownedBy(
    navigation: NavigationState | undefined,
    requestId: string,
    record: Record<string, unknown>
  ): NavigationState | undefined {
    if (!navigation) return undefined
    const chain = (navigation.requestIds ??= new Set())
    const redirectedFrom = record.redirectedRequestId
    const owned =
      chain.size === 0 ||
      chain.has(requestId) ||
      (typeof redirectedFrom === 'string' && chain.has(redirectedFrom))
    if (!owned) return undefined
    chain.add(requestId)
    return navigation
  }

  /**
   * A document request outside an explicit `navigate` comes from the page itself (a link click or
   * a form submit in the live view). It goes through the provider's page-navigation gate: a new
   * navigation opens a fresh gate, and a redirect continues the gate of the hop it came from, so
   * every hop is admitted by the same per-hop policy. Without a gate the request stays refused.
   */
  function pageNavigationFor(
    state: LaneState,
    requestId: string,
    record: Record<string, unknown>,
    session?: string
  ): NavigationState | undefined {
    // Request ids are only unique within the session that paused them.
    const key = (id: string) => `${session ?? ''}#${id}`
    const redirectedFrom = record.redirectedRequestId
    const previous =
      typeof redirectedFrom === 'string'
        ? state.pageNavigations.get(key(redirectedFrom))
        : undefined
    if (previous) state.pageNavigations.delete(key(redirectedFrom as string))
    const gate = state.pageNavigationGate
    const navigation = previous ?? (gate ? { hooks: gate(), hops: [] } : undefined)
    if (!navigation) return undefined
    state.pageNavigations.set(key(requestId), navigation)
    // Only the latest hop of each live navigation is kept, and only a bounded number of them.
    while (state.pageNavigations.size > MAX_PAGE_NAVIGATIONS) {
      const oldest = state.pageNavigations.keys().next().value
      if (oldest === undefined) break
      state.pageNavigations.delete(oldest)
    }
    return navigation
  }

  async function refreshFrameTree(state: LaneState): Promise<void> {
    const result = await state.view.cdp<{
      frameTree?: {
        frame?: { id?: string; url?: string; name?: string }
        childFrames?: unknown[]
      }
    }>('Page.getFrameTree')
    const tree = result.frameTree
    if (!tree?.frame || typeof tree.frame.id !== 'string' || typeof tree.frame.url !== 'string')
      return
    state.rootFrameId = tree.frame.id
    const frames = new Map<string, FrameState>()
    const visit = (entry: unknown, parentId?: string): void => {
      if (!entry || typeof entry !== 'object') return
      const item = entry as {
        frame?: { id?: string; url?: string; name?: string }
        childFrames?: unknown[]
      }
      const frame = item.frame
      if (!frame || typeof frame.id !== 'string' || typeof frame.url !== 'string') return
      if (parentId)
        frames.set(frame.id, {
          id: frame.id,
          parentId,
          url: frame.url,
          title: typeof frame.name === 'string' ? frame.name : '',
        })
      for (const child of item.childFrames ?? []) visit(child, frame.id)
    }
    visit(tree)
    state.frames = frames
  }

  /** A lane's view being provisioned: everyone who asks meanwhile shares it and its progress. */
  type Provisioning = {
    promise: Promise<LaneState>
    listeners: Set<(progress: HeadlessShellProgress) => void>
    last?: HeadlessShellProgress
  }
  const provisioning = new Map<string, Provisioning>()

  function stateFor(
    lane: BrowserLaneRecord,
    onInstall?: (progress: HeadlessShellProgress) => void
  ): Promise<LaneState> {
    const existing = lanes.get(lane.id)
    if (existing) {
      // The registry owns the generation and state. A takeover/release can
      // update that record while the WebView stays alive; keep the engine's
      // immutable identity fields and refresh the authoritative record.
      existing.lane = lane
      existing.lastActiveAt = now()
      // A lane still being prepared: a viewport fit sent while the pane opens reached the browser
      // target before the page session existed (measured on macOS, "'Emulation.
      // setDeviceMetricsOverride' wasn't found"), and the preparation's own resize then put the
      // page back to its first 16:9 size, which the pane drew stretched. Callers wait for it.
      return existing.ready ? existing.ready.then(() => existing) : Promise.resolve(existing)
    }
    const running = provisioning.get(lane.id)
    if (running) {
      if (onInstall) {
        running.listeners.add(onInstall)
        if (running.last) onInstall(running.last)
      }
      return running.promise.then((state) => {
        state.lane = lane
        return state
      })
    }
    const entry: Provisioning = {
      promise: Promise.resolve(undefined as unknown as LaneState),
      listeners: new Set(onInstall ? [onInstall] : []),
    }
    // A lane whose Chrome was closed for idleness comes back where it was: the page it showed is
    // opened again (through the provider's gate) before anyone waiting is handed the lane.
    const resting = idle.get(lane.id)
    idle.delete(lane.id)
    entry.promise = provision(lane, (progress) => {
      entry.last = progress
      for (const listener of entry.listeners) listener(progress)
    }).then(async (state) => {
      if (!resting) return state
      options.onIdleResume?.(lane.id)
      const restore = options.restoreNavigation
      if (resting.url && restore)
        await restore(options.laneLookup?.(lane.id) ?? state.lane, resting.url).catch(
          (error: unknown) =>
            diagnostic(lane.id, {
              level: 'warning',
              category: 'network',
              message: `the page open before the lane rested did not open again: ${messageFrom(error)}`,
            })
        )
      // A page that takes the browser down as it opens again: nobody is handed the dead view.
      if (idle.has(lane.id) && !lanes.has(lane.id)) throw new Error('the browser stopped')
      return state
    })
    provisioning.set(lane.id, entry)
    const settled = () => {
      if (provisioning.get(lane.id) === entry) provisioning.delete(lane.id)
    }
    entry.promise.then(settled, () => {
      settled()
      // A Chrome that would not start again leaves the lane resting where it was.
      if (resting && !lanes.has(lane.id) && !idle.has(lane.id)) idle.set(lane.id, resting)
    })
    return entry.promise
  }

  // ── Idle lanes ───────────────────────────────────────────────────────────────
  // Each lane runs its own Chrome (150–400 MB). One nobody has watched or used for
  // `idleAfterMs` has it closed; the lane stays, resting as suspended with the page it showed,
  // and the next attach or engine call starts Chrome again through `stateFor`.
  const idleAfterMs = Math.max(1, options.idleAfterMs ?? LANE_IDLE_AFTER_MS)
  const idleTimer = options.idleTimer ?? defaultIdleTimer
  /** Lanes whose Chrome was closed for idleness, with the page each showed. */
  const idle = new Map<string, { url?: string }>()
  let stopIdleCheck: (() => void) | undefined

  /** The idle check runs only while some lane has a Chrome, so the last one closing ends it. */
  function watchIdle(): void {
    if (lanes.size > 0 && !stopIdleCheck)
      stopIdleCheck = idleTimer(reapIdle, Math.min(LANE_IDLE_CHECK_MS, idleAfterMs))
    else if (lanes.size === 0 && stopIdleCheck) {
      stopIdleCheck()
      stopIdleCheck = undefined
    }
  }

  /** The page a lane shows, worth opening again; a blank or error page is not. */
  function restorableUrl(state: LaneState): string | undefined {
    const url = state.location ?? state.view.url
    return /^https?:/i.test(url) ? url : undefined
  }

  function reapIdle(): void {
    const at = now()
    for (const state of lanes.values()) {
      // A watched lane is in use: its idle clock starts when the last pane leaves.
      if (state.subscribers.size > 0) {
        state.lastActiveAt = at
        continue
      }
      if (at - state.lastActiveAt < idleAfterMs) continue
      // Mid-preparation, mid-navigation or mid-input lanes are busy, whatever the clock says.
      if (state.ready || state.viewportApplying || state.inputBarrier) continue
      const record = options.laneLookup?.(state.lane.id) ?? state.lane
      if (
        record.state !== 'ready' &&
        record.state !== 'suspended' &&
        record.state !== 'provisioning'
      )
        continue
      rest(state)
    }
    watchIdle()
  }

  /** Closes an idle lane's Chrome and keeps the lane, to come back on the page it showed. */
  function rest(state: LaneState): void {
    drop(state, 'normal', 'browser lane resting')
  }

  /**
   * The lane's browser or its page died (killed for memory, a crashed renderer). The lane rests on
   * the page it showed and its panes are told their stream ended, so Reconnect, or whatever uses
   * the lane next, starts Chrome again. Kept, the dead view failed every later call for good.
   */
  function viewGone(state: LaneState, reason: string): void {
    // A view still being prepared fails its preparation, which cleans up after itself.
    if (lanes.get(state.lane.id) !== state || state.ready) return
    diagnostic(state.lane.id, {
      level: 'error',
      category: 'crash',
      message: `the browser stopped: ${reason}`,
      hostCode: 'browser-gone',
    })
    drop(state, 'incompatible', 'browser stopped')
    watchIdle()
  }

  function drop(state: LaneState, code: 'normal' | 'incompatible', reason: string): void {
    const laneId = state.lane.id
    idle.set(laneId, { url: restorableUrl(state) })
    closeSubscribers(state, code, reason)
    lanes.delete(laneId)
    profileOwners.delete(directoryFor(state.lane))
    try {
      state.view.close()
    } catch {
      // A view that already went is closed.
    }
    options.onIdleSuspend?.(laneId)
  }

  async function provision(
    lane: BrowserLaneRecord,
    report: (progress: HeadlessShellProgress) => void
  ): Promise<LaneState> {
    // An injected factory owns its own failure semantics. The default path
    // must refuse typed-unavailable BEFORE any profile directory is created
    // or leased, so an environmental absence never surfaces as the bare
    // factory TypeError (which the provider would misclassify as crash_loop)
    // and never strands a profile lease behind it.
    const backendReady =
      options.webViewFactory !== undefined ||
      (options.webViewBackendProbe ?? probeBunWebViewBackend)()
    if (!backendReady)
      throw Object.assign(
        new Error('this host does not provide the headless WebView backend browser lanes require'),
        { code: 'capability_unavailable' }
      )
    let executable: string | undefined
    if (resolveExecutable) {
      try {
        executable = await resolveExecutable(report)
      } catch (error) {
        diagnostic(lane.id, {
          level: 'error',
          category: 'crash',
          message: `no browser for the lane: ${messageFrom(error)}`,
          hostCode: 'no-browser',
        })
        throw Object.assign(new Error(`no browser for the lane: ${messageFrom(error)}`), {
          code: 'capability_unavailable',
          cause: error,
          noBrowser: true,
        })
      }
      // The lane may have been provisioned by another path while the browser was resolved.
      const raced = lanes.get(lane.id)
      if (raced) return raced
    }
    const directory = profileDirectory(lane)
    let view: BrowserWebView
    try {
      view = factory({
        width: lane.viewport.width,
        height: lane.viewport.height,
        headless: true,
        backend: {
          type: 'chrome',
          url: false,
          argv: LANE_CHROME_ARGV,
          ...(executable ? { path: executable } : {}),
        },
        dataStore: { directory },
        console: (type, ...args) => {
          diagnostic(lane.id, {
            level: type === 'error' ? 'error' : type === 'warn' ? 'warning' : 'info',
            category: 'console',
            message: boundedConsoleLog(type, args),
          })
        },
      })
    } catch (error) {
      profileOwners.delete(directory)
      throw error
    }
    const created: LaneState = {
      lane,
      view,
      targetId: `browser-target-${lane.id}`,
      viewportSequence: 1,
      frameSequence: 0n,
      screencastStarted: false,
      subscribers: new Set(),
      frames: new Map(),
      pageNavigations: new Map(),
      agentContexts: new Map(),
      popupContexts: new Map(),
      popupSequence: 0,
      signInSequence: 0,
      copySequence: 0,
      frameSessions: new Map(),
      handledInputs: [],
      lastHumanInputAt: 0,
      mouse: { x: 0, y: 0, modifiers: 0, held: false },
      metricsAt: 0,
      metricsPending: false,
      inputWarnedAt: 0,
      metrics: laneMetrics(lane.viewport, lane.viewport.mobile),
      frameMismatches: 0,
      metricsReassertedAt: 0,
      lastActiveAt: now(),
    }
    lanes.set(lane.id, created)
    watchIdle()
    wireEvents(created)
    view.onGone?.((reason) => viewGone(created, reason))
    // Preparation reads the lane's metrics as they are when it applies them, so a viewport fit that
    // lands meanwhile is not undone by the preparation's own first resize.
    created.ready = (async () => {
      await prepareBrowserView(created.view, () => created.metrics)
      await created.view.windows?.gateDocuments((event) => {
        void handlePausedRequest(created, event.data, WINDOWS_SESSION)
      })
      const store = createLiveLaneCookieStore((method, params) => created.view.cdp(method, params))
      // One this Chrome refuses leaves the person signed out of its site; the others still go in.
      for (const cookie of options.startCookies?.(lane) ?? [])
        await store.write([cookie]).catch(() => undefined)
    })()
    try {
      await created.ready
      // Prepared: later callers (and a stream attach) take the lane at once.
      created.ready = undefined
    } catch (error) {
      lanes.delete(lane.id)
      watchIdle()
      profileOwners.delete(directory)
      try {
        created.view.close()
      } catch {
        // A partially initialized view may already be gone.
      }
      throw error
    }
    return created
  }

  const engine: LaneEngine & {
    attachStream(session: BrowserFrameStream): void
    close(lane: BrowserLaneRecord): void
    generationChanged(laneId: string, generation: number): void
  } = {
    targets(lane) {
      requireCdpLane(lane)
      const state = lanes.get(lane.id)
      const page = {
        id: state?.targetId ?? `browser-target-${lane.id}`,
        type: 'page' as const,
        url: state?.location ?? state?.view.url ?? idle.get(lane.id)?.url ?? 'about:blank',
        title: state?.view.title ?? '',
      }
      const frames = state
        ? [...state.frames.values()].map((frame) => ({
            id: frameTargetId(lane.id, frame.id),
            type: 'frame' as const,
            url: frame.url,
            title: frame.title,
          }))
        : []
      return [page, ...frames]
    },

    async cookies(lane) {
      if (!lanes.has(lane.id) && !provisioning.has(lane.id)) return undefined
      const { view } = await stateFor(lane)
      return createLiveLaneCookieStore((method, params) => view.cdp(method, params))
    },

    async screenshot(lane, input) {
      requireCdpLane(lane)
      const state = await stateFor(lane)
      const bytes = await state.view.screenshot({
        encoding: 'buffer',
        format: input.format,
        ...(input.quality === undefined ? {} : { quality: input.quality }),
      })
      return {
        bytes: new Uint8Array(bytes),
        width: lane.viewport.width,
        height: lane.viewport.height,
      }
    },

    async capture(lane, input) {
      requireCdpLane(lane)
      const state = await stateFor(lane)
      if (input.targetId !== state.targetId)
        throw new CaptureError('not_found', 'captures are taken of the page target')
      const cdp = <T>(method: string, params?: Record<string, unknown>) =>
        state.view.cdp<T>(method, params)
      return captureFitted(cdp, {
        ...input,
        worldName: `adea-capture-${lane.id}`,
      })
    },

    async inspect(lane, input) {
      requireCdpLane(lane)
      const state = await stateFor(lane)
      if (input.point) {
        if (input.targetId !== state.targetId) return {}
        return inspectPoint(state.view, lane.id, state.rootFrameId, input.point)
      }
      const selector = assertSafeSelector(input.selector ?? 'body')
      const frame = [...state.frames.values()].find(
        (candidate) => frameTargetId(lane.id, candidate.id) === input.targetId
      )
      if (frame) return inspectFrame(state.view, lane.id, frame, selector)
      if (input.targetId !== state.targetId) return {}
      const document = await state.view.cdp<{ root: { nodeId: number } }>('DOM.getDocument', {
        depth: 1,
        pierce: true,
      })
      const found = await state.view.cdp<{ nodeId: number }>('DOM.querySelector', {
        nodeId: document.root.nodeId,
        selector,
      })
      if (!found.nodeId) return {}
      const described = await state.view.cdp<{
        node?: { attributes?: string[] }
      }>('DOM.describeNode', {
        nodeId: found.nodeId,
      })
      let box: { model?: { border?: number[]; content?: number[] } } = {}
      try {
        box = await state.view.cdp<{
          model?: { border?: number[]; content?: number[] }
        }>('DOM.getBoxModel', {
          nodeId: found.nodeId,
        })
      } catch (error) {
        if (!isUnavailableBoxModelError(error)) throw error
      }
      const attributes = described.node?.attributes ?? []
      const roleIndex = attributes.indexOf('role')
      const ariaIndex = attributes.indexOf('aria-label')
      const role = roleIndex >= 0 ? attributes[roleIndex + 1] : undefined
      const ariaLabel = ariaIndex >= 0 ? attributes[ariaIndex + 1] : undefined
      // The selector reached the DOM as DATA (`DOM.querySelector` above), so
      // the text read needs no code construction: resolve the node the query
      // already found and call a constant function on it. The earlier form
      // interpolated the selector into an expression string; the allow-list
      // check made that safe, but a remote debugging surface deserves no
      // second code path that builds code.
      const resolved = await state.view.cdp<{ object?: { objectId?: string } }>('DOM.resolveNode', {
        nodeId: found.nodeId,
      })
      const objectId = resolved.object?.objectId
      const value: { result?: { value?: { text?: string } } } = objectId
        ? await state.view.cdp<{ result?: { value?: { text?: string } } }>(
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration:
                "function () { return { text: this.textContent?.trim()?.slice(0, 2048) ?? '' } }",
              returnByValue: true,
            }
          )
        : {}
      return {
        nodeId: String(found.nodeId),
        ...(role ? { role } : {}),
        name: ariaLabel ?? value.result?.value?.text ?? '',
        ...(boundsFromQuad(box.model?.border ?? box.model?.content)
          ? { bounds: boundsFromQuad(box.model?.border ?? box.model?.content) }
          : {}),
      }
    },

    async navigate(lane, url, hooks): Promise<LaneNavigationOutcome> {
      requireCdpLane(lane)
      // A navigation of its own replaces the page a resting lane would have opened again.
      if (!provisioning.has(lane.id)) idle.delete(lane.id)
      const state = await stateFor(lane)
      const navigation: NavigationState = { hooks, hops: [] }
      state.navigation = navigation
      // Links and forms the page follows after this navigation are admitted through the same
      // provider policy, one fresh gate per page-started navigation.
      state.pageNavigationGate = hooks.pageNavigation
      state.pageNavigations.clear()
      try {
        // The provider has already admitted the requested URL. Fetch.requestPaused
        // is the engine's second sight of that initial hop and the first point
        // at which Chromium can be continued, so the listener below re-runs the
        // gate before any request leaves the browser process. Calling the hook
        // here as well would turn the provider's intentional initial re-check
        // into a false redirect-loop refusal.
        // Opening the address on screen again loads it again. With a fragment Chrome only moves
        // within the document, so a reload of a hash-routed page needs a reload.
        const load = async () => {
          if (state.location) await stopStuckPage(state)
          // A newer address took over meanwhile.
          hooks.signal?.throwIfAborted()
          if (url.includes('#') && state.location === url && state.view.reload)
            await state.view.reload()
          else await state.view.navigate(url)
          await refreshFrameTree(state)
        }
        await untilAborted(hooks.signal, load, () =>
          state.view.cdp('Page.stopLoading').catch(() => undefined)
        )
      } catch (error) {
        if (navigation.refused)
          throw Object.assign(new Error(navigation.refused.reason), navigation.refused)
        if (hooks.signal?.aborted) throw error
        const reason = messageFrom(error)
        // A download or an empty answer: Chrome stays on the page it shows, and so does the lane.
        if (reason.includes('ERR_ABORTED'))
          throw Object.assign(
            new Error('this address opened no page; it may be a file to download'),
            { code: 'navigation_blocked' }
          )
        const failure = /ERR_[A-Z_0-9]+/.exec(reason)?.[0]
        // Not a failure to tell the person about: they are being asked to sign in.
        if (!navigation.signIn)
          throw Object.assign(
            new Error(
              failure ? `the page could not be opened (${failure})` : 'browser navigation failed'
            ),
            { code: 'crash_loop', cause: error }
          )
      } finally {
        if (state.navigation === navigation) state.navigation = undefined
      }
      if (navigation.refused)
        throw Object.assign(new Error(navigation.refused.reason), navigation.refused)
      if (navigation.hops.length === 0 && !navigation.withinDocument)
        throw Object.assign(
          new Error('browser engine did not expose the CDP request interception boundary'),
          { code: 'capability_unavailable' }
        )
      const finalUrl = navigation.hops.at(-1)?.url ?? url
      return {
        targetId: state.targetId,
        finalUrl,
        status: navigation.hops.at(-1)?.status,
        hops: navigation.hops.length > 0 ? navigation.hops : [{ url: finalUrl, status: 200 }],
      }
    },

    /**
     * Viewport changes run one at a time, and only the newest waiting one runs: two fits sent
     * close together (a pane resized while a panel opens) used to interleave, the older one's
     * resize or screencast bounds landing last, and the frame kept the older size.
     */
    async applyViewport(lane, viewport: LaneViewport): Promise<void> {
      requireCdpLane(lane)
      const state = await stateFor(lane)
      state.pendingViewport = viewport
      if (state.viewportApplying) return state.viewportApplying
      const run = (async () => {
        try {
          while (state.pendingViewport) {
            const next = state.pendingViewport
            state.pendingViewport = undefined
            await applyOneViewport(state, next).catch((error: unknown) =>
              diagnostic(state.lane.id, {
                level: 'warning',
                category: 'crash',
                message: `the page could not take its new size: ${messageFrom(error)}`,
                hostCode: 'resize-failed',
              })
            )
          }
        } finally {
          state.viewportApplying = undefined
        }
      })()
      state.viewportApplying = run
      return run
    },

    attachStream(session) {
      const laneId = session.grant.resource.id
      const lane = options.laneLookup?.(laneId) ?? lanes.get(laneId)?.lane
      if (!lane || session.grant.resource.generation !== lane.generation) {
        session.close('stale_generation', 'browser lane generation changed')
        return
      }
      let closed = false
      // Control frames before the view exists (a browser download's progress) share the stream's
      // numbering with the ones after it.
      let installSequence = 0n
      let cleanup: (() => void) | undefined
      session.onClose = () => {
        closed = true
        cleanup?.()
      }
      const attachToState = (state: LaneState, opened = false): void => {
        if (closed) return
        if (
          !ensureGeneration(state) ||
          session.grant.resource.generation !== state.lane.generation
        ) {
          session.close('stale_generation', 'browser lane generation changed')
          return
        }
        // The pane's input stream is a write grant: it takes input and is sent no frames.
        const watches = session.grant.direction !== 'write'
        let subscriber: Subscriber
        subscriber = {
          session,
          creditBytes: session.grant.maxFrameBytes,
          controlSequence: installSequence,
          watches,
          pacer: createLaneScreencast({
            budget: { maxFps: laneFps(state.lane.viewport) },
            onFrame: (frame) => {
              if (subscriber.creditBytes < frame.bytes.byteLength) return
              subscriber.creditBytes -= frame.bytes.byteLength
              try {
                session.send({
                  type: 'video',
                  sequence: frame.sequence,
                  timestampMs: now(),
                  generation: frame.generation,
                  viewportSequence: frame.viewportSequence,
                  width: frame.width,
                  height: frame.height,
                  keyframe: frame.keyframe,
                  bytes: frame.bytes,
                  ...(frame.page ? { page: frame.page } : {}),
                })
              } catch {
                removeSubscriber(state, subscriber)
              }
            },
          }),
        }
        if (watches) {
          state.subscribers.add(subscriber)
          // A pane that attaches later still learns the cursor and the page colour.
          for (const known of [state.pointer, state.pageReport])
            if (known)
              sendControlTo(subscriber, encodeCbor(known as unknown as Record<string, unknown>))
          // The browser this pane waited for is up: from here a page with nothing loaded is blank.
          if (opened) sendControlTo(subscriber, encodeCbor({ kind: 'opened' }))
        }
        cleanup = () => {
          if (!cleanup) return
          cleanup = undefined
          removeSubscriber(state, subscriber)
        }
        // Inputs reach Chrome in the order they came (one pipe), without waiting on each
        // reply: a scroll never lands before the click the person made first.
        session.onFrame = (frame) => {
          if (frame.type === 'ack') {
            subscriber.creditBytes = frame.availableCreditBytes
            subscriber.pacer.ack(frame.throughSequence, subscriber.creditBytes > 0 ? 1 : 0)
          } else if (frame.type === 'input' || frame.type === 'resize') {
            handleInput(state, subscriber, frame)
          }
        }
        if (watches) void startScreencast(state)
      }
      const existing = lanes.get(laneId)
      if (existing && !existing.ready) {
        // Keep the already-provisioned path synchronous so an input frame
        // arriving in the same turn as attach cannot be dropped.
        existing.lane = lane
        attachToState(existing)
        return
      }
      // A stream may be attached immediately after laneCreate, before the
      // first navigate/screenshot call has provisioned the view. Provision
      // that view here instead of misclassifying a valid grant as stale.
      // A view another call is still preparing is waited for the same way: the
      // screencast started before its page session existed failed on macOS,
      // which closed the stream before its first frame and left the pane
      // saying the page view was not available.
      // A first-use browser download reports its progress to the pane meanwhile.
      const early = (message: Record<string, unknown>) => {
        if (closed || session.grant.direction === 'write') return
        installSequence += 1n
        try {
          session.send({
            type: 'data',
            sequence: installSequence.toString(10),
            bytes: encodeCbor(message),
          })
        } catch {
          // The socket is closing.
        }
      }
      const installing = (progress: HeadlessShellProgress | { phase: 'failed' }) => {
        const percent =
          'totalBytes' in progress && progress.totalBytes > 0
            ? Math.min(100, Math.floor((progress.receivedBytes / progress.totalBytes) * 100))
            : 0
        early({ kind: 'install', phase: progress.phase, percent })
      }
      // The browser is starting (a lane's first, or one resting after idleness): the pane keeps
      // saying it is opening the page rather than offering a blank one, until `opened`.
      early({ kind: 'opening' })
      void stateFor(lane, installing)
        .then((state) => {
          const current = options.laneLookup?.(laneId) ?? state.lane
          if (!current || session.grant.resource.generation !== current.generation) {
            session.close('stale_generation', 'browser lane generation changed')
            return
          }
          state.lane = current
          attachToState(state, true)
        })
        .catch((error) => {
          if (closed) return
          diagnostic(laneId, {
            level: 'error',
            category: 'crash',
            message: `browser stream setup failed: ${messageFrom(error)}`,
            hostCode: 'stream-setup-failed',
          })
          // Any other failure is no failed download, and the pane tries again by itself.
          if ((error as { noBrowser?: boolean }).noBrowser) installing({ phase: 'failed' })
          session.close('incompatible', 'browser stream setup unavailable')
        })
    },

    close(lane) {
      idle.delete(lane.id)
      const state = lanes.get(lane.id)
      if (!state) return
      closeSubscribers(state, 'normal', 'browser lane closed')
      try {
        state.view.close()
      } catch {
        // Closing a crashed view is idempotent.
      }
      profileOwners.delete(directoryFor(lane))
      lanes.delete(lane.id)
      watchIdle()
    },

    generationChanged(laneId, generation) {
      const state = lanes.get(laneId)
      if (!state || state.lane.generation === generation) return
      closeSubscribers(state, 'stale_generation', 'browser lane generation changed')
    },
  }
  return engine
}
