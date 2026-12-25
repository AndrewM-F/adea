// dev.browser.* command providers and the browser-frames-v1 stream mapping.
//
// Handlers run behind the M10 gate (which has already verified the channel,
// proof, replay, expiry, registry capabilities, and scope shape); these
// handlers enforce the resource-level preconditions: lane existence, scope
// identity, expected generation, lane permission policy, and the navigation
// SSRF policy. Operations that require a live lane engine (Bun.WebView for
// the task-owned lane, CDP for the user-context lane) are wired through an
// injectable engine seam; without one they return the typed
// `capability_unavailable` instead of pretending success.
import type {
  BrowserAnnotation,
  BrowserCapture,
  BrowserInspectedElement,
  DevCommand,
  DevErrorCode,
  DevStreamGrant,
  MutationPlan,
  ScreenshotRef,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  BROWSER_VIDEO_FRAME_BYTES_MAX,
  chatAttachmentLimits,
} from '../../../../../../packages/types/src/dev-runtime'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type { ChannelIdentity } from '../channel/authority'

import {
  CookieImportError,
  type CookieImportPlan,
  type CookieImportService,
  type ImportedCookie,
  type LaneCookieStore,
} from './cookie-import'
import { detectCookieSources, type KeychainSecretReader } from './cookie-sources'
import { CappedMap } from '../bounded-map'
import { createLaneDiagnostics, type LaneDiagnostics } from './diagnostics'
import {
  BrowserLaneError,
  type BrowserLaneRegistry,
  type BrowserLaneRecord,
  type LaneKind,
} from './lane-registry'
import {
  evaluateNavigation,
  isLoopbackHostname,
  type AdeaOwnedService,
  type LaneHostAddress,
  type NavigationDecisionCode,
} from './navigation-policy'
import { ScreenshotStoreError } from './screenshots'
import { CaptureError, type CaptureMode, type CaptureRect, type FittedCapture } from './capture'

/** A capture for chat fits one chat attachment, so it can be staged as one without re-encoding. */
const CHAT_CAPTURE_BYTES_MAX = chatAttachmentLimits.maxBytes

export class DevCommandProviderError extends Error {
  readonly code: DevErrorCode
  readonly retryable: boolean
  constructor(code: DevErrorCode, message: string, retryable = false) {
    super(message)
    this.name = 'DevCommandProviderError'
    this.code = code
    this.retryable = retryable
  }
}

/** One navigation/target view of a lane owned by a live engine. */

/**
 * The provider's admission decision for one network hop. `pinnedAddresses`
 * carries the freshly resolved addresses the decision was made on: an engine
 * that cannot pin its connection to them (CDP request interception, native
 * resolver hooks) MUST NOT treat the hop as admitted.
 */
/**
 * One redirect chain's ledger: the URLs the provider's gate admitted, in order, and whether the
 * engine already re-checked the initial hop once (a real engine's interception layer sees the
 * initial request too; a THIRD sight of any admitted URL is a loop).
 */
type NavigationLedger = { urls: string[]; initialRegated: boolean }

export type LaneHopAdmission =
  | Readonly<{
      allowed: true
      normalizedUrl: string
      pinnedAddresses: readonly LaneHostAddress[]
    }>
  | Readonly<{ allowed: false; code: NavigationDecisionCode; reason: string }>

export type LaneNavigationHooks = Readonly<{
  /**
   * Provider-controlled admission gate. The engine MUST call this before
   * opening any network connection — the initial URL and EVERY redirect
   * target — and MUST NOT connect until it resolves. The provider resolves
   * DNS itself and re-runs the full navigation policy per hop, so a redirect
   * to loopback, a private range, cloud metadata, or a rebound DNS answer is
   * refused before the engine ever connects. On refusal the engine aborts
   * the navigation (it must never follow the refused hop).
   */
  admitHop(targetUrl: string): Promise<LaneHopAdmission>
  /**
   * Opens the gate for one navigation the page starts itself (a link click or a form submit in
   * the live view), after the explicit navigation has finished. Each call returns hooks with
   * their own hop ledger, so the page's document request and every redirect it follows pass the
   * same per-hop policy as `admitHop`, and its loop and hop limits count that navigation alone.
   * An engine without it refuses page-started document requests.
   */
  pageNavigation?(): Readonly<{
    admitHop(targetUrl: string): Promise<LaneHopAdmission>
  }>
  /**
   * Aborted when a newer navigation of the lane takes over. The engine stops loading and rejects
   * with `navigation_blocked`; the newer one starts only once this one has settled.
   */
  signal?: AbortSignal
}>

export type LaneNavigationOutcome = Readonly<{
  targetId: string
  /**
   * Where the engine landed. This value is NEVER trusted on its own: the
   * provider verifies it equals the last URL its own gate admitted, and the
   * reply reports the provider-admitted URL, not this one.
   */
  finalUrl: string
  status?: number
  /** The hops the engine actually connected to, in order, per the gate. */
  hops: readonly Readonly<{ url: string; status: number }>[]
}>

export type LaneEngine = Readonly<{
  /** Lists live targets (pages/frames/workers) for the lane. */
  targets(lane: BrowserLaneRecord): readonly Readonly<{
    id: string
    type: 'page' | 'frame' | 'worker'
    url: string
    title: string
  }>[]
  /** Captures a PNG/JPEG/WebP screenshot of the lane's active target. */
  screenshot(
    lane: BrowserLaneRecord,
    input: Readonly<{
      targetId?: string
      format: 'png' | 'jpeg' | 'webp'
      quality?: number
    }>
  ): Promise<Readonly<{ bytes: Uint8Array; width: number; height: number }>>
  /**
   * A screenshot fitted to a byte budget for a chat message (visible area, whole page or one
   * element), with the element's description when it was cropped to one. Optional: an engine
   * without it answers `capability_unavailable`.
   */
  capture?(
    lane: BrowserLaneRecord,
    input: Readonly<{
      targetId: string
      mode: CaptureMode
      selector?: string
      clip?: CaptureRect
      maxBytes: number
    }>
  ): Promise<FittedCapture>
  /**
   * Reads a DOM element description for the picker/inspect flow: the element a selector matches,
   * or the one under a point of the page (the interactive picker).
   */
  inspect(
    lane: BrowserLaneRecord,
    input: Readonly<{
      targetId: string
      selector?: string
      point?: { x: number; y: number }
    }>
  ): Promise<
    Readonly<{
      nodeId?: string
      role?: string
      name?: string
      bounds?: { x: number; y: number; width: number; height: number }
      element?: BrowserInspectedElement
    }>
  >
  /**
   * Applies a navigation inside the engine. Policy is NOT the engine's job:
   * the provider hands it the admission gate and the engine must route every
   * connection (initial URL and every redirect hop) through `hooks.admitHop`
   * before connecting. A real engine implements this with per-request
   * interception (for example CDP `Fetch.requestPaused`); it must never
   * follow a redirect the gate refused and must never connect ahead of an
   * admission.
   */
  navigate(
    lane: BrowserLaneRecord,
    url: string,
    hooks: LaneNavigationHooks
  ): Promise<LaneNavigationOutcome>
  /** The cookies of the lane's browser while it runs; undefined while it does not. */
  cookies?(lane: BrowserLaneRecord): Promise<LaneCookieStore | undefined>
  /** Applies a viewport/emulation change to the lane's active target. */
  applyViewport?(
    lane: BrowserLaneRecord,
    viewport: Readonly<{
      width: number
      height: number
      deviceScaleFactor: number
      mobile: boolean
    }>
  ): Promise<void>
  /** Releases the engine view and attached frame streams for a closed lane. */
  close?(lane: BrowserLaneRecord): void
  /** Invalidates streams as soon as lane ownership generation changes. */
  generationChanged?(laneId: string, generation: number): void
}>

export type ScreenshotRecorder = Readonly<{
  record(input: {
    bytes: Uint8Array
    format: 'png' | 'jpeg' | 'webp'
    width: number
    height: number
    provenance: {
      ownerId: string
      laneKind: 'human_embedded' | 'task_owned' | 'user_context' | 'device'
      profileId?: string
      origin: string
      viewport: { width: number; height: number; deviceScaleFactor: number }
      redacted: boolean
    }
  }): ScreenshotRef
}>

export type BrowserProvidersInput = Readonly<{
  lanes: BrowserLaneRegistry
  mintStreamGrant?: (input: {
    identity: ChannelIdentity
    scope: DevCommand['scope']
    resource: { kind: 'browser_lane'; id: string; generation: number }
    direction: 'read' | 'write'
    fromSequence?: string
    maxFrameBytes?: number
  }) => DevStreamGrant
  diagnostics?: Map<string, LaneDiagnostics>
  /** Resolves a hostname to addresses for the SSRF/rebinding check. */
  resolveDns: (hostname: string) => Promise<readonly LaneHostAddress[]>
  /** Proven Adea-owned loopback services on this runtime node. */
  ownedServices: () => readonly AdeaOwnedService[]
  /** Servers running in one session's terminals, observed now. Only that session's lanes open them. */
  sessionServices?: (runtimeSessionId: string, port: number) => Promise<readonly AdeaOwnedService[]>
  /**
   * The address on this computer of a server that `url` names in the session's own machine: a
   * Sandbox session's `localhost` is its guest. Undefined to open `url` as it is.
   */
  sessionAddress?: (runtimeSessionId: string, url: URL) => Promise<string | undefined>
  /** Live lane engine seam; absent engines fail typed-unavailable. */
  engine?: LaneEngine
  screenshotRecorder: ScreenshotRecorder
  /**
   * Home directory the cookie-source detection scans (#610). Defaults to the
   * real home; tests script it so detection never depends on the machine.
   */
  cookieSourceHomeDir?: () => string
  /** The platform whose browser layout detection looks for; defaults to this host's. */
  cookieSourcePlatform?: NodeJS.Platform
  /** Keychain read for the Chromium family; defaults to the host's own. */
  keychainSecret?: KeychainSecretReader
  /**
   * Cookie import (#610). The plan/commit pair needs a reader over a detected
   * source and a store over the lane's own profile; without this seam both
   * answer typed-unavailable rather than pretending an import happened.
   */
  cookieImport?: Readonly<{
    service: CookieImportService
    /**
     * Reads one detected source by its `<kind>:<profile>` id; with `domains`, only the rows under
     * those domains' families.
     */
    readSource: (
      sourceProfileId: string,
      domains?: readonly string[]
    ) => Promise<readonly ImportedCookie[]>
    /** The domain families one source holds cookies under, with counts; never a name or value. */
    sourceDomains?: (sourceProfileId: string) => readonly Readonly<{
      domain: string
      cookies: number
      importable: boolean
    }>[]
    /** The write target: the lane profile's own cookie store. */
    targetStore: (lane: BrowserLaneRecord) => LaneCookieStore
    /**
     * Refuses a commit while the lane still owns its profile. A running engine
     * holds the cookie database open and rewrites it from memory, so a write
     * into a live profile would be lost — the host states that precondition,
     * this provider only enforces it.
     */
    assertTargetIdle: (lane: BrowserLaneRecord) => void
  }>
}>

function assertScopeMatch(command: DevCommand, lane: BrowserLaneRecord): void {
  const scope = command.scope
  if (
    lane.scope.accountId !== scope.accountId ||
    lane.scope.workspaceId !== scope.workspaceId ||
    lane.scope.runtimeNodeId !== scope.runtimeNodeId
  )
    throw new DevCommandProviderError(
      'profile_scope_denied',
      'lane belongs to another account/workspace/runtime node'
    )
}

function body(command: DevCommand): Record<string, unknown> {
  return command.body as Record<string, unknown>
}

function refused(
  laneId: string,
  code: NavigationDecisionCode,
  reason: string,
  report: (laneId: string) => LaneDiagnostics
): LaneHopAdmission {
  report(laneId).policy(reason)
  return { allowed: false, code, reason }
}

/** The picker's page point, in CSS pixels of the page's viewport; absent unless both are finite. */
function inspectPoint(value: unknown): { x: number; y: number } | undefined {
  if (value === undefined) return undefined
  const point = value as { x?: unknown; y?: unknown } | null
  if (
    point === null ||
    typeof point !== 'object' ||
    typeof point.x !== 'number' ||
    typeof point.y !== 'number' ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    point.x < 0 ||
    point.y < 0 ||
    point.x > 16_384 ||
    point.y > 16_384
  )
    throw new DevCommandProviderError('invalid_state', 'body.point must be page coordinates')
  return { x: Math.round(point.x), y: Math.round(point.y) }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new DevCommandProviderError('invalid_state', `body.${field} is required`)
  return value
}

/** Lanes whose console and network rings are kept at once. */
const LANE_DIAGNOSTICS_MAX = 32

export function createBrowserProviders(input: BrowserProvidersInput) {
  // A lane's ring goes when the lane closes. The cap covers the lanes nobody closes (an archived
  // session's): the oldest ring goes, and its lane starts a new one, which readers tell apart.
  const diagnostics = input.diagnostics ?? new CappedMap<LaneDiagnostics>(LANE_DIAGNOSTICS_MAX)
  const diagnosticsFor = (laneId: string): LaneDiagnostics => {
    const existing = diagnostics.get(laneId)
    if (existing) return existing
    const created = createLaneDiagnostics()
    diagnostics.set(laneId, created)
    return created
  }

  function laneFor(command: DevCommand): BrowserLaneRecord {
    const laneId = requireString(body(command).browserLaneId, 'browserLaneId')
    const lane = input.lanes.get(laneId)
    assertScopeMatch(command, lane)
    return lane
  }

  /**
   * The lane a command is bound to through its resource. Operations whose wire
   * body carries only a plan and a digest (the plan/commit pairs) address the
   * lane this way: the resource binding is the authority on which lane the
   * command may touch, and the body is left to the operation's own contract.
   */
  function laneFromResource(command: DevCommand): BrowserLaneRecord {
    const resource = command.resource
    if (!resource || resource.kind !== 'browser_lane')
      throw new DevCommandProviderError(
        'invalid_state',
        'the command is not bound to a browser lane resource'
      )
    const lane = input.lanes.get(resource.id)
    assertScopeMatch(command, lane)
    return lane
  }

  function expectedGeneration(command: DevCommand): number {
    const value = body(command).expectedGeneration
    if (typeof value !== 'number')
      throw new DevCommandProviderError('stale_generation', 'body.expectedGeneration is required')
    return value
  }

  function assertGeneration(lane: BrowserLaneRecord, expected: number): void {
    if (lane.generation !== expected)
      throw new DevCommandProviderError(
        'stale_generation',
        `lane generation is ${lane.generation}, command expected ${expected}`
      )
  }

  const unavailableEngine = (): never => {
    throw new DevCommandProviderError(
      'capability_unavailable',
      'no lane engine is attached for this browser lane',
      true
    )
  }

  /** Redirect ceiling; a chain longer than this is refused, never followed. */
  const MAX_NAVIGATION_HOPS = 10
  /** The last URL a lane actually navigated to (the provider-admitted one). */
  const lastAdmittedUrlByLane = new Map<string, string>()
  /** Engine seam is mutable so the registrar can install a production engine. */
  let engine = input.engine

  /**
   * The page a lane shows, as its browser committed it: a link or a move within the document
   * changes it after the last navigation asked for here, and passed the same gate.
   */
  function pageAddress(lane: BrowserLaneRecord, reported = ''): string {
    let shown: string | undefined
    try {
      shown = engine?.targets(lane).find((target) => target.type === 'page')?.url
    } catch {
      // A lane whose engine lists no target keeps the address it was sent to.
    }
    if (shown !== undefined && /^https?:/i.test(shown)) return shown
    return (lastAdmittedUrlByLane.get(lane.id) ?? reported) || 'about:blank'
  }

  /**
   * The provider-controlled admission gate every hop passes — including the
   * initial URL and every redirect target. DNS is resolved fresh per call
   * and the full navigation policy re-runs, so a redirect to loopback, a
   * private range, cloud metadata, or a rebound DNS answer is refused before
   * the engine may connect. Admitted URLs are pinned to the addresses the
   * decision was made on.
   */
  async function admitHopFor(
    laneId: string,
    targetUrl: string,
    report: (id: string) => LaneDiagnostics,
    ledger: NavigationLedger
  ): Promise<LaneHopAdmission> {
    if (ledger.urls.length >= MAX_NAVIGATION_HOPS)
      return refused(
        laneId,
        'navigation_blocked',
        `redirect limit of ${MAX_NAVIGATION_HOPS} hops exceeded`,
        report
      )
    let parsed: URL
    try {
      parsed = new URL(targetUrl)
    } catch {
      return refused(laneId, 'navigation_blocked', 'redirect target did not parse as a URL', report)
    }
    const normalized = parsed.href
    // The engine may re-gate the initial URL exactly once (its interception
    // layer observes the first request like any other).
    if (ledger.urls.length === 1 && ledger.urls[0] === normalized && !ledger.initialRegated) {
      ledger.initialRegated = true
      return revalidateTail(laneId, targetUrl, parsed, report)
    }
    // A revisit alone is not a loop: sites bounce through a cookie or consent step and back
    // (A -> B -> A), and Chromium can show the gate one hop twice. A URL seen a third time is.
    if (ledger.urls.filter((url) => url === normalized).length >= 2)
      return refused(
        laneId,
        'navigation_blocked',
        `redirect loop: ${parsed.protocol}//${parsed.host}${parsed.pathname} was already visited twice`,
        report
      )
    const resolved = await resolveFor(parsed)
    const decision = evaluateNavigation({
      url: targetUrl,
      resolvedAddresses: resolved,
      ownedServices: await servicesFor(laneId, parsed),
    })
    if (!decision.allowed)
      return refused(
        laneId,
        decision.code,
        `hop ${parsed.protocol}//${parsed.host} refused: ${decision.reason}`,
        report
      )
    ledger.urls.push(decision.normalizedUrl)
    return {
      allowed: true,
      normalizedUrl: decision.normalizedUrl,
      pinnedAddresses: resolved,
    }
  }

  /** What the lane may open on this machine. A public address needs no look at the processes. */
  async function servicesFor(laneId: string, hop: URL): Promise<readonly AdeaOwnedService[]> {
    const owned = input.ownedServices()
    if (!input.sessionServices || !isLoopbackHostname(hop.hostname)) return owned
    const { runtimeSessionId } = input.lanes.get(laneId)
    const own = await input.sessionServices(runtimeSessionId, Number(hop.port) || 0).catch(() => [])
    return [...owned, ...own]
  }

  /** What a typed address opens: a Sandbox session's own servers are reached through this computer. */
  async function addressFor(lane: BrowserLaneRecord, url: string): Promise<string> {
    if (!input.sessionAddress || !URL.canParse(url)) return url
    const parsed = new URL(url)
    if (!isLoopbackHostname(parsed.hostname)) return url
    const { runtimeSessionId } = lane
    return (await input.sessionAddress(runtimeSessionId, parsed).catch(() => undefined)) ?? url
  }

  function resolveFor(hop: URL): Promise<readonly LaneHostAddress[]> {
    return input.resolveDns(hop.hostname).catch(() => [] as LaneHostAddress[])
  }

  async function revalidateTail(
    laneId: string,
    url: string,
    hop: URL,
    report: (laneId: string) => LaneDiagnostics
  ): Promise<LaneHopAdmission> {
    const resolved = await resolveFor(hop)
    const decision = evaluateNavigation({
      url,
      resolvedAddresses: resolved,
      ownedServices: await servicesFor(laneId, hop),
    })
    if (!decision.allowed)
      return refused(
        laneId,
        decision.code,
        `hop ${hop.protocol}//${hop.host} refused on re-check: ${decision.reason}`,
        report
      )
    return {
      allowed: true,
      normalizedUrl: decision.normalizedUrl,
      pinnedAddresses: resolved,
    }
  }

  /** The navigation each lane is running, for a newer one to stop. */
  const running = new Map<string, { abort: AbortController; settled: Promise<void> }>()
  /** Navigations in the order they were asked for, and the newest each lane has started. */
  let asked = 0
  const newestStarted = new Map<string, number>()

  /**
   * One navigation through the provider's gate: the person's or agent's (`dev.browser.navigate`),
   * or the page a lane resting after idleness showed, opened again when its browser restarts.
   */
  async function navigateLane(
    lane: BrowserLaneRecord,
    url: string,
    { takeOver = true }: { takeOver?: boolean } = {}
  ) {
    // First pass: the requested URL is evaluated before any state mutates,
    // so a policy refusal never even enters `navigating`.
    // Each navigation the person or agent starts gets its own ledger, captured by every hop
    // callback below: a late hop from an earlier chain can never count against this one.
    const ledger: NavigationLedger = { urls: [], initialRegated: false }
    const order = (asked += 1)
    const initial = await admitHopFor(lane.id, await addressFor(lane, url), diagnosticsFor, ledger)
    if (!initial.allowed) {
      diagnosticsFor(lane.id).policy(`navigation refused: ${initial.reason}`)
      throw new DevCommandProviderError(
        initial.code === 'ssrf_blocked' ? 'ssrf_blocked' : 'navigation_blocked',
        initial.reason
      )
    }
    // A new address takes over from one still loading, as in any browser: a page that never
    // answers would otherwise refuse every other address until it timed out.
    for (let older = takeOver && running.get(lane.id); older; older = running.get(lane.id)) {
      if (order < (newestStarted.get(lane.id) ?? 0)) break
      older.abort.abort()
      await older.settled
    }
    // An address whose name was slow to look up must not replace one asked for after it.
    if (takeOver && order < (newestStarted.get(lane.id) ?? 0))
      throw new DevCommandProviderError('navigation_blocked', 'another address was opened')
    input.lanes.navigate(lane.id)
    if (takeOver) newestStarted.set(lane.id, order)
    const abort = new AbortController()
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>()
    running.set(lane.id, { abort, settled })
    let engineViolatedContract = false
    try {
      const result = engine
        ? await engine.navigate(lane, initial.normalizedUrl, {
            admitHop: (targetUrl) => admitHopFor(lane.id, targetUrl, diagnosticsFor, ledger),
            signal: abort.signal,
            // A page-started navigation was never admitted up front, so its first hop gets the
            // full policy check rather than the initial-URL re-check.
            pageNavigation: () => {
              const pageLedger: NavigationLedger = {
                urls: [],
                initialRegated: true,
              }
              return {
                admitHop: (targetUrl) =>
                  admitHopFor(lane.id, targetUrl, diagnosticsFor, pageLedger),
              }
            },
          })
        : unavailableEngine()
      // The engine's reported final URL is untrusted: it must equal the
      // last URL this provider's own gate admitted. Anything else means the
      // engine landed somewhere policy never admitted, or reported a hop it
      // did not take — either way it can no longer be trusted.
      const hopsTaken = ledger.urls.length
      const finalUrl = ledger.urls[hopsTaken - 1]
      if (finalUrl === undefined || result.finalUrl !== finalUrl) {
        engineViolatedContract = true
        input.lanes.markCrashed(lane.id)
        diagnosticsFor(lane.id).crash(
          'lane engine violated navigation policy: reported a final URL the provider never admitted'
        )
        throw new DevCommandProviderError(
          'ssrf_blocked',
          'lane engine reported a final URL the navigation policy never admitted'
        )
      }
      lastAdmittedUrlByLane.set(lane.id, finalUrl)
      const ready = input.lanes.markReady(lane.id)
      if (hopsTaken > 1)
        diagnosticsFor(lane.id).network(
          'info',
          `navigation admitted across ${hopsTaken} hops; landed on ${finalUrl}`
        )
      return {
        browserLaneId: ready.id,
        targetId: result.targetId,
        finalUrl,
        ...(result.status !== undefined ? { status: result.status } : {}),
        generation: ready.generation,
        observedAt: new Date().toISOString(),
      }
    } catch (error) {
      // A contract-violating engine was already crashed and diagnosed.
      if (engineViolatedContract) throw error
      const engineCode =
        error instanceof Error ? (error as Error & { code?: unknown }).code : undefined
      if (
        engineCode === 'capability_unavailable' ||
        engineCode === 'ssrf_blocked' ||
        engineCode === 'navigation_blocked'
      ) {
        input.lanes.markIdle(lane.id)
        throw new DevCommandProviderError(
          engineCode,
          error instanceof Error ? error.message : 'navigation refused'
        )
      }
      if (error instanceof DevCommandProviderError) {
        // A gate refusal (the engine aborted a redirect) and an unavailable
        // engine both roll back the transient navigating state so recovery
        // can retry; any other engine fault is terminal for this lane.
        if (
          error.code === 'capability_unavailable' ||
          error.code === 'ssrf_blocked' ||
          error.code === 'navigation_blocked'
        ) {
          input.lanes.markIdle(lane.id)
          throw error
        }
      }
      input.lanes.markCrashed(lane.id)
      diagnosticsFor(lane.id).crash('lane crashed during navigation')
      throw new DevCommandProviderError(
        'crash_loop',
        engineCode === 'crash_loop' && error instanceof Error
          ? error.message
          : 'lane engine crashed during navigation',
        true
      )
    } finally {
      running.delete(lane.id)
      settle()
    }
  }

  function closeLane(lane: BrowserLaneRecord): BrowserLaneRecord {
    const closed = input.lanes.close(lane.id, lane.generation)
    engine?.close?.(closed)
    diagnostics.delete(lane.id)
    return closed
  }

  const providers: Partial<
    Record<string, (command: DevCommand, identity?: ChannelIdentity) => unknown | Promise<unknown>>
  > = {
    'dev.browser.laneCreate': (command) => {
      const req = body(command)
      const runtimeSessionId = requireString(req.runtimeSessionId, 'runtimeSessionId')
      const kind = requireString(req.kind, 'kind') as LaneKind
      if (!['human_embedded', 'task_owned', 'user_context'].includes(kind))
        throw new DevCommandProviderError('invalid_state', 'unknown lane kind')
      // Lanes of one kind in a session share a profile, which one browser at a time can hold: a
      // second one would never open, so asking again answers with the first.
      const open = input.lanes
        .list({ scope: command.scope, runtimeSessionId, kind }, { limit: 500 })
        .items.find((lane) => lane.state !== 'closed' && lane.state !== 'closing')
      if (open) return open
      const lane = input.lanes.create({
        scope: command.scope,
        runtimeSessionId,
        kind,
        profilePolicyId: typeof req.profilePolicyId === 'string' ? req.profilePolicyId : undefined,
      })
      diagnosticsFor(lane.id)
      return lane
    },
    'dev.browser.lanes': (command) => {
      const req = body(command)
      const page = input.lanes.list(
        {
          scope: command.scope,
          runtimeSessionId:
            typeof req.runtimeSessionId === 'string' ? req.runtimeSessionId : undefined,
          kind: typeof req.kind === 'string' ? (req.kind as LaneKind) : undefined,
        },
        {
          cursor: typeof req.cursor === 'string' ? req.cursor : undefined,
          limit: typeof req.limit === 'number' ? req.limit : undefined,
        }
      )
      return {
        items: page.items,
        nextCursor: page.nextCursor,
        observedAt: new Date().toISOString(),
      }
    },
    'dev.browser.laneClose': (command) => {
      const lane = laneFor(command)
      const expected = expectedGeneration(command)
      assertGeneration(lane, expected)
      return closeLane(lane)
    },
    'dev.browser.navigate': async (command) => {
      const lane = laneFor(command)
      assertGeneration(lane, expectedGeneration(command))
      const url = requireString(body(command).url, 'url')
      return navigateLane(lane, url)
    },
    'dev.browser.targets': (command) => {
      const lane = laneFor(command)
      const targets = engine ? engine.targets(lane) : unavailableEngine()
      return {
        items: targets.map((target) => ({
          ...target,
          browserLaneId: lane.id,
          generation: lane.generation,
        })),
        observedAt: new Date().toISOString(),
      }
    },
    'dev.browser.viewport': (command) => {
      const lane = laneFor(command)
      const req = body(command)
      const viewport = {
        width: Number(req.width),
        height: Number(req.height),
        deviceScaleFactor: Number(req.deviceScaleFactor),
        mobile: req.mobile === true,
      }
      const updated = input.lanes.viewport(lane.id, expectedGeneration(command), viewport)
      // Responsive emulation reaches the live target through the engine when
      // one is attached; the registry state stays authoritative either way.
      void Promise.resolve(engine?.applyViewport?.(updated, viewport)).catch(() => undefined)
      return updated
    },
    'dev.browser.screenshot': async (command) => {
      const lane = laneFor(command)
      assertGeneration(lane, expectedGeneration(command))
      const req = body(command)
      const format = requireString(req.format, 'format') as 'png' | 'jpeg' | 'webp'
      const capture = engine
        ? await engine.screenshot(lane, {
            targetId: typeof req.targetId === 'string' ? req.targetId : undefined,
            format,
            quality: typeof req.quality === 'number' ? req.quality : undefined,
          })
        : unavailableEngine()
      // Provenance records the page the lane actually navigated to (the
      // provider-admitted URL), never the bare lane state string.
      return input.screenshotRecorder.record({
        bytes: capture.bytes,
        format,
        width: capture.width,
        height: capture.height,
        provenance: {
          ownerId: lane.id,
          laneKind: lane.kind,
          profileId: lane.profileId,
          origin: pageAddress(lane),
          viewport: {
            width: lane.viewport.width,
            height: lane.viewport.height,
            deviceScaleFactor: lane.viewport.deviceScaleFactor,
          },
          // No redaction pass runs on captures today; recording `true` would
          // be false provenance. The classification/redaction integration
          // owns flipping this once it exists.
          redacted: false,
        },
      })
    },
    'dev.browser.capture': async (command): Promise<BrowserCapture> => {
      const lane = laneFor(command)
      assertGeneration(lane, expectedGeneration(command))
      const req = body(command)
      const targetId = requireString(req.targetId, 'targetId')
      const mode = req.mode as CaptureMode
      const maxBytes = typeof req.maxBytes === 'number' ? req.maxBytes : CHAT_CAPTURE_BYTES_MAX
      const clip = req.clip as CaptureRect | undefined
      if (!engine?.capture) return unavailableEngine()
      const capture = await engine.capture(lane, {
        targetId,
        mode,
        ...(typeof req.selector === 'string' ? { selector: req.selector } : {}),
        ...(clip ? { clip } : {}),
        maxBytes: Math.min(maxBytes, CHAT_CAPTURE_BYTES_MAX),
      })
      const screenshot = input.screenshotRecorder.record({
        bytes: capture.bytes,
        format: capture.format,
        width: capture.width,
        height: capture.height,
        provenance: {
          ownerId: lane.id,
          laneKind: lane.kind,
          profileId: lane.profileId,
          origin: pageAddress(lane),
          viewport: {
            width: lane.viewport.width,
            height: lane.viewport.height,
            deviceScaleFactor: lane.viewport.deviceScaleFactor,
          },
          redacted: false,
        },
      })
      return {
        screenshot,
        contentBase64: Buffer.from(capture.bytes).toString('base64'),
        mode,
        page: {
          ...capture.page,
          // The page's scripts can answer for its address; the reply carries the browser's own.
          url: pageAddress(lane, capture.page.url),
          title: capture.page.title.slice(0, 1024),
        },
        clip: capture.clip,
        scale: capture.scale,
        ...(capture.element ? { element: capture.element } : {}),
        observedAt: new Date().toISOString(),
      }
    },
    'dev.browser.annotate': async (command) => {
      const lane = laneFor(command)
      assertGeneration(lane, expectedGeneration(command))
      const req = body(command)
      const targetId = requireString(req.targetId, 'targetId')
      const annotation = req.annotation
      if (!annotation || typeof annotation !== 'object' || Array.isArray(annotation))
        throw new DevCommandProviderError('invalid_state', 'body.annotation is required')
      const raw = annotation as Record<string, unknown>
      const kind = raw.kind
      if (kind !== 'point' && kind !== 'rect' && kind !== 'text')
        throw new DevCommandProviderError('invalid_state', 'annotation kind is invalid')
      const numberField = (name: string): number => {
        const value = raw[name]
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
          throw new DevCommandProviderError('invalid_state', `annotation ${name} is invalid`)
        return value
      }
      const x = numberField('x')
      const y = numberField('y')
      const width = raw.width === undefined ? undefined : numberField('width')
      const height = raw.height === undefined ? undefined : numberField('height')
      if (kind === 'rect' && (width === undefined || height === undefined))
        throw new DevCommandProviderError('invalid_state', 'rect annotation requires width/height')
      const text = raw.text
      if (kind === 'text' && (typeof text !== 'string' || text.length > 4096))
        throw new DevCommandProviderError('invalid_state', 'text annotation requires bounded text')
      const capture = engine
        ? await engine.screenshot(lane, { targetId, format: 'png' })
        : unavailableEngine()
      const screenshot = input.screenshotRecorder.record({
        bytes: capture.bytes,
        format: 'png',
        width: capture.width,
        height: capture.height,
        provenance: {
          ownerId: lane.id,
          laneKind: lane.kind,
          profileId: lane.profileId,
          origin: pageAddress(lane),
          viewport: {
            width: lane.viewport.width,
            height: lane.viewport.height,
            deviceScaleFactor: lane.viewport.deviceScaleFactor,
          },
          redacted: false,
        },
      })
      const result: BrowserAnnotation = {
        targetId,
        kind,
        x,
        y,
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        ...(text === undefined ? {} : { text: text as string }),
        id: randomUUID(),
        screenshotId: screenshot.id,
        createdAt: new Date().toISOString(),
      }
      return result
    },
    'dev.browser.inspect': async (command) => {
      const lane = laneFor(command)
      assertGeneration(lane, expectedGeneration(command))
      const req = body(command)
      const targetId = requireString(req.targetId, 'targetId')
      const point = inspectPoint(req.point)
      const inspection = engine
        ? await engine.inspect(lane, {
            targetId,
            selector: typeof req.selector === 'string' ? req.selector : undefined,
            ...(point ? { point } : {}),
          })
        : unavailableEngine()
      return { ...inspection, targetId, observedAt: new Date().toISOString() }
    },
    'dev.browser.diagnostics': (command) => {
      const lane = laneFor(command)
      const req = body(command)
      const page = diagnosticsFor(lane.id).page(
        typeof req.cursor === 'string' ? req.cursor : undefined,
        typeof req.limit === 'number' ? req.limit : undefined
      )
      return {
        items: page.items,
        nextCursor: page.nextCursor,
        epoch: page.epoch,
        observedAt: new Date().toISOString(),
      }
    },
    'dev.browser.takeover': (command) => {
      const lane = laneFor(command)
      const updated = input.lanes.takeover(lane.id, expectedGeneration(command))
      engine?.generationChanged?.(updated.id, updated.generation)
      return updated
    },
    'dev.browser.release': (command) => {
      const lane = laneFor(command)
      const updated = input.lanes.release(lane.id, expectedGeneration(command))
      engine?.generationChanged?.(updated.id, updated.generation)
      return updated
    },
    'dev.browser.profileReset': (command) => {
      const lane = laneFor(command)
      const confirmationId = requireString(body(command).confirmationId, 'confirmationId')
      const updated = input.lanes.profileReset(lane.id, expectedGeneration(command), confirmationId)
      engine?.close?.(updated)
      return updated
    },
    'dev.browser.profilePolicies': () => ({
      items: input.lanes.profilePolicies(),
      observedAt: new Date().toISOString(),
    }),
    'dev.browser.attach': (command, identity) => {
      const lane = laneFor(command)
      assertGeneration(lane, expectedGeneration(command))
      const requestBody = body(command)
      if (!identity || !input.mintStreamGrant)
        throw new DevCommandProviderError(
          'capability_unavailable',
          'channel stream grant unavailable',
          true
        )
      return input.mintStreamGrant({
        identity,
        scope: command.scope,
        resource: {
          kind: 'browser_lane',
          id: lane.id,
          generation: lane.generation,
        },
        direction: 'read',
        maxFrameBytes: BROWSER_VIDEO_FRAME_BYTES_MAX,
        fromSequence:
          typeof requestBody.fromSequence === 'string' ? requestBody.fromSequence : undefined,
      })
    },
    'dev.browser.input': (command, identity) => {
      const lane = laneFor(command)
      assertGeneration(lane, expectedGeneration(command))
      const requestBody = body(command)
      if (!identity || !input.mintStreamGrant)
        throw new DevCommandProviderError(
          'capability_unavailable',
          'channel stream grant unavailable',
          true
        )
      return input.mintStreamGrant({
        identity,
        scope: command.scope,
        resource: {
          kind: 'browser_lane',
          id: lane.id,
          generation: lane.generation,
        },
        direction: 'write',
        fromSequence:
          typeof requestBody.fromSequence === 'string' ? requestBody.fromSequence : undefined,
      })
    },
    'dev.browser.cookieSources': () => {
      // The detected sources are host facts, not lane state: the op reports
      // what this machine has, typed — a browser that exists but cannot be
      // parsed or read appears as a typed row rather than being hidden.
      const home = input.cookieSourceHomeDir?.() ?? homedir()
      const rows = detectCookieSources(home, {
        ...(input.cookieSourcePlatform ? { platform: input.cookieSourcePlatform } : {}),
        // A scripted home is the whole layout: the host's XDG and AppData paths stay out of it.
        env: input.cookieSourceHomeDir ? {} : process.env,
      }).map((source) => ({
        id: source.id,
        kind: source.kind,
        label: source.label,
        availability: source.availability,
        ...(source.detail !== undefined ? { detail: source.detail } : {}),
      }))
      // The page shape the operation's own decoder admits (`DevRuntimePage`:
      // items + observedAt, optional string nextCursor). A `total` count, a
      // null cursor, or a missing observedAt would fail `decodeDevReply` on
      // the client, so detection is one complete page like every other
      // browser listing.
      return { items: rows, observedAt: new Date().toISOString() }
    },
    'dev.browser.cookieSourceDomains': (command) => {
      const seam = input.cookieImport
      if (!seam?.sourceDomains) return unavailableEngine()
      const req = body(command)
      const sourceProfileId = requireString(req.sourceProfileId, 'sourceProfileId')
      const query =
        typeof req.query === 'string' ? req.query.trim().toLowerCase().slice(0, 253) : ''
      const limit = typeof req.limit === 'number' ? Math.min(Math.max(req.limit, 1), 500) : 200
      const offset = typeof req.cursor === 'string' ? Number.parseInt(req.cursor, 10) || 0 : 0
      const all = seam
        .sourceDomains(sourceProfileId)
        .filter((entry) => query.length === 0 || entry.domain.includes(query))
      const items = all.slice(offset, offset + limit)
      return {
        items,
        ...(offset + limit < all.length ? { nextCursor: String(offset + limit) } : {}),
        observedAt: new Date().toISOString(),
      }
    },
    'dev.browser.cookieImportPlan': async (command) => {
      const lane = laneFor(command)
      assertGeneration(lane, expectedGeneration(command))
      const seam = input.cookieImport
      // Without a seam the plan/commit pair stays typed-unavailable: an import
      // that cannot read a source or reach the lane profile must never look
      // like an import that staged nothing.
      if (!seam) return unavailableEngine()
      const req = body(command)
      const sourceProfileId = String(req.sourceProfileId ?? '')
      const domains = Array.isArray(req.domains) ? req.domains.map((domain) => String(domain)) : []
      const plan = await seam.service.plan({
        browserLaneId: lane.id,
        laneGeneration: lane.generation,
        sourceProfileId,
        domains,
        includeExcluded: req.includeExcluded === true,
        readSource: () => seam.readSource(sourceProfileId, domains),
        targetStore: (await engine?.cookies?.(lane)) ?? seam.targetStore(lane),
      })
      return cookieMutationPlan(command, plan)
    },
    'dev.browser.cookieImportCommit': async (command) => {
      const lane = laneFromResource(command)
      const seam = input.cookieImport
      if (!seam) return unavailableEngine()
      const live = await engine?.cookies?.(lane)
      if (!live) seam.assertTargetIdle(lane)
      const req = body(command)
      // The commit body is exactly the plan id plus its digest — the wire
      // contract carries no generation here — so freshness is settled against
      // the generation the plan was staged at, not against a claimed one.
      return seam.service.commit(
        String(req.planId ?? ''),
        String(req.planDigest ?? ''),
        live ?? seam.targetStore(lane),
        undefined,
        { browserLaneId: lane.id, laneGeneration: lane.generation }
      )
    },
  }

  // Every handler is wrapped async so provider failures surface as typed
  // DevError codes through the M10 execute reply, never as raw throws.
  const mapped: Partial<
    Record<string, (command: DevCommand, identity?: ChannelIdentity) => Promise<unknown>>
  > = {}
  for (const [operation, handler] of Object.entries(providers)) {
    if (!handler) continue
    mapped[operation] = async (command: DevCommand, identity?: ChannelIdentity) => {
      try {
        return await handler(command, identity)
      } catch (error) {
        throw browserProviderError(error)
      }
    }
  }

  return {
    providers: mapped,
    diagnosticsFor,
    /** Closes the lanes of a session that was closed, archived or deleted, and their browsers. */
    closeSession(runtimeSessionId: string): void {
      for (const lane of input.lanes.list({ runtimeSessionId }, { limit: 500 }).items)
        if (lane.state !== 'closed') closeLane(lane)
    },
    /** Registrar composition seam: installs (or clears) the live lane engine. */
    setEngine(next: LaneEngine | undefined): void {
      engine = next
    },
    /**
     * Opens `url` again in a lane whose browser was closed for idleness, through the same gate as
     * any navigation (DNS and policy are checked afresh). The engine calls it as the browser
     * restarts.
     */
    restoreNavigation(laneId: string, url: string): Promise<unknown> {
      // Never takes over: a navigation already running waits for the browser this restore is part
      // of starting, and its page is the one wanted.
      return navigateLane(input.lanes.get(laneId), url, { takeOver: false })
    },
  }
}

/**
 * The preview a plan/commit mutation returns. Cookie VALUES stay inside the
 * service's own plan record: the wire plan carries what the transaction is
 * bound to (the source, the accepted domains, how many rows each step touches)
 * so a preview can be shown and a commit can be refused if the facts moved —
 * and never a value, a name, or a digest of them.
 */
function cookieMutationPlan(command: DevCommand, plan: CookieImportPlan): MutationPlan {
  return {
    id: plan.id,
    operation: 'dev.browser.cookieImportCommit',
    scope: command.scope,
    resource: {
      kind: 'browser_lane',
      id: plan.browserLaneId,
      generation: plan.laneGeneration,
    },
    factVersions: {
      sourceProfileId: plan.scope.sourceProfileId,
      domains: [...plan.scope.domains].toSorted().join(','),
      stagedWrites: String(plan.stagedWrites.length),
      stagedRemovals: String(plan.stagedRemovals.length),
      skipped: String(plan.skipped),
    },
    steps: [
      {
        id: 'remove',
        kind: 'cookie_remove',
        targetId: plan.browserLaneId,
        dependsOn: [],
      },
      {
        id: 'write',
        kind: 'cookie_write',
        targetId: plan.browserLaneId,
        dependsOn: ['remove'],
      },
    ],
    blockers: [],
    requiredApprovalIds: [],
    digest: plan.digest,
    expiresAt: plan.expiresAt,
  }
}

export function browserProviderError(error: unknown): DevCommandProviderError {
  if (error instanceof DevCommandProviderError) return error
  if (error instanceof BrowserLaneError)
    return new DevCommandProviderError(
      error.code as DevErrorCode,
      error.message,
      error.code === 'invalid_state'
    )
  if (error instanceof CookieImportError)
    return new DevCommandProviderError(error.code as DevErrorCode, error.message)
  if (error instanceof ScreenshotStoreError)
    return new DevCommandProviderError(error.code as DevErrorCode, error.message)
  if (error instanceof CaptureError) return new DevCommandProviderError(error.code, error.message)
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code
    if (
      code === 'capability_unavailable' ||
      code === 'crash_loop' ||
      code === 'navigation_blocked' ||
      code === 'ssrf_blocked'
    )
      return new DevCommandProviderError(code, error.message, code === 'capability_unavailable')
  }
  return new DevCommandProviderError('invalid_state', 'browser provider failed', false)
}
