import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test } from 'bun:test'

import {
  browserLaneProfileDirectory,
  createBunWebViewLaneEngine,
  LANE_RENDER_SCALE,
  laneFps,
  screencastBounds,
  type BrowserWebView,
  type BrowserWebViewFactory,
} from '../shell/src/dev-runtime/browser/engine'
import { LANE_AGENT_BINDING, LANE_AGENT_WORLD } from '../shell/src/dev-runtime/browser/lane-agent'
import { queueCdp } from '../shell/src/dev-runtime/browser/webview-host'
import { desktopDataDir } from '../shell/src/desktop-profile'
import {
  createBrowserLaneRegistry,
  type BrowserLaneRecord,
} from '../shell/src/dev-runtime/browser/lane-registry'
import { decodeCbor, encodeCbor } from '../../../packages/types/src/dev-runtime'
import type { DevStreamFrame } from '../../../packages/types/src/dev-runtime'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const

type Listener = (event: { data: unknown }) => void

class FakeWebView implements BrowserWebView {
  url = 'about:blank'
  title = ''
  private readonly listeners = new Map<string, Listener[]>()
  readonly cdpCalls: { method: string; params?: Record<string, unknown> }[] = []
  readonly options: Parameters<BrowserWebViewFactory>[0]
  private nextUrl: string | undefined
  boxModelError: Error | undefined
  /** What the page agent answers for the selection. */
  selection: string | undefined
  /** What the page does after its first document request and before its load event. */
  beforeLoad: (() => Promise<void>) | undefined
  /** The page's script is in an endless loop: it answers nothing until it is stopped. */
  looping = false

  constructor(options: Parameters<BrowserWebViewFactory>[0]) {
    this.options = options
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  private dispatch(type: string, data: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data })
  }

  async navigate(url: string): Promise<void> {
    if (url === 'about:blank') {
      this.url = url
      return
    }
    this.nextUrl = url
    this.dispatch('Fetch.requestPaused', {
      requestId: 'request-1',
      resourceType: 'Document',
      request: { url },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await this.beforeLoad?.()
    this.url = this.nextUrl ?? url
    this.title = 'Example'
    this.dispatch('Page.loadEventFired', {})
  }

  async evaluate<T = unknown>(_script: string): Promise<T> {
    return { text: 'Example' } as T
  }

  async screenshot(_options: {
    encoding: 'buffer'
    format: 'png' | 'jpeg' | 'webp'
    quality?: number
  }): Promise<Buffer> {
    return Buffer.from([137, 80, 78, 71])
  }

  async cdp<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.cdpCalls.push({ method, ...(params ? { params } : {}) })
    if (method === 'Runtime.terminateExecution') this.looping = false
    if (method === 'Runtime.evaluate' && this.looping) return new Promise<T>(() => {})
    if (method === 'Fetch.continueRequest') this.nextUrl = String(params?.url ?? this.nextUrl)
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } } as T
    if (method === 'DOM.querySelector') {
      if (params?.selector === '[') throw new Error('invalid CSS selector')
      return { nodeId: 2 } as T
    }
    if (method === 'DOM.describeNode') return { node: { attributes: ['role', 'button'] } } as T
    if (method === 'DOM.getBoxModel' && this.boxModelError) throw this.boxModelError
    if (method === 'DOM.getBoxModel')
      return {
        model: {
          border: [1, 2, 21, 2, 21, 12, 1, 12],
          content: [100, 50, 300, 50, 300, 150, 100, 150],
        },
      } as T
    if (method === 'DOM.getFrameOwner') return { backendNodeId: 70 } as T
    if (method === 'DOM.requestNode') return { nodeId: 3 } as T
    // The text read resolves the node the query already found and calls a
    // constant function on it (no selector interpolated into code), so the
    // scripted surface answers the resolve the way the real one does.
    if (method === 'DOM.resolveNode') return { object: { objectId: 'resolved-node' } } as T
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 } as T
    if (method === 'Page.getFrameTree')
      return {
        frameTree: {
          frame: { id: 'root-frame', url: 'https://example.test/' },
          childFrames: [{ frame: { id: 'child-frame', url: 'https://embed.test/' } }],
        },
      } as T
    if (this.selection !== undefined && String(params?.expression).includes('LaneSelection'))
      return { result: { value: this.selection } } as T
    if (method === 'Runtime.evaluate') {
      if (params?.contextId === 42) return { result: { objectId: 'child-node' } } as T
      return { result: { value: { text: 'Example' } } } as T
    }
    if (method === 'Runtime.callFunctionOn') {
      // Main-target and frame-target inspection both read text through this
      // method; frame inspection also uses it to measure the selected node.
      if (String(params?.functionDeclaration ?? '').includes('getBoundingClientRect'))
        return {
          result: {
            value: {
              role: 'button',
              name: 'Embedded action',
              bounds: { x: 3, y: 4, width: 50, height: 20 },
            },
          },
        } as T
      return { result: { value: { text: 'Example' } } } as T
    }
    return {} as T
  }

  async resize(_width: number, _height: number): Promise<void> {}
  readonly inputs: unknown[][] = []
  async click(x: number, y: number): Promise<void> {
    this.inputs.push(['click', x, y])
  }
  async type(_text: string): Promise<void> {}
  async press(_key: string): Promise<void> {}
  async scroll(dx: number, dy: number): Promise<void> {
    this.inputs.push(['scroll', dx, dy])
  }
  close(): void {}

  /** A document request the page starts itself, as a link click or form submit does. */
  async pageRequest(url: string, requestId: string, redirectedRequestId?: string): Promise<void> {
    this.dispatch('Fetch.requestPaused', {
      requestId,
      resourceType: 'Document',
      request: { url },
      ...(redirectedRequestId ? { redirectedRequestId } : {}),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  /** Any CDP event, as Chrome would send it. */
  emit(type: string, data: unknown): void {
    this.dispatch(type, data)
  }

  screencast(bytes = [1, 2, 3]): void {
    this.dispatch('Page.screencastFrame', {
      sessionId: 9,
      data: Buffer.from(bytes).toString('base64'),
      metadata: { isKeyFrame: true, deviceWidth: 1920, deviceHeight: 1080 },
    })
  }
}

/** A host with out-of-process frames: each frame session answers its own CDP calls. */
class FramedWebView extends FakeWebView {
  readonly frameCalls: {
    session: string
    method: string
    params?: Record<string, unknown>
  }[] = []
  private readonly frameListeners = new Map<
    string,
    ((event: { data: unknown; sessionId: string }) => void)[]
  >()
  /** Where each session's frame element sits in its parent, as getBoxModel's content origin. */
  readonly ownerOrigins = new Map<string, [number, number]>()

  readonly frames = {
    cdp: async <T = unknown>(
      session: string,
      method: string,
      params?: Record<string, unknown>
    ): Promise<T> => {
      this.frameCalls.push({ session, method, ...(params ? { params } : {}) })
      if (method === 'DOM.getFrameOwner') return { backendNodeId: 80 } as T
      if (method === 'DOM.getBoxModel') {
        const [x, y] = this.ownerOrigins.get(session) ?? [0, 0]
        return {
          model: { content: [x, y, x + 10, y, x + 10, y + 10, x, y + 10] },
        } as T
      }
      return {} as T
    },
    addEventListener: (
      type: string,
      listener: (event: { data: unknown; sessionId: string }) => void
    ) => {
      this.frameListeners.set(type, [...(this.frameListeners.get(type) ?? []), listener])
    },
  }

  emitIn(sessionId: string, type: string, data: unknown): void {
    for (const listener of this.frameListeners.get(type) ?? []) listener({ data, sessionId })
  }
}

function lane(kind: BrowserLaneRecord['kind'] = 'task_owned'): BrowserLaneRecord {
  const lanes = createBrowserLaneRegistry()
  return lanes.create({ scope, runtimeSessionId: 'session-1', kind })
}

/** A task-owned lane at the viewport its pane sends: the pane's size at its device pixel ratio. */
function laneAt(viewport: Readonly<{ width: number; height: number; deviceScaleFactor: number }>) {
  const lanes = createBrowserLaneRegistry()
  const created = lanes.create({ scope, runtimeSessionId: 'session-1', kind: 'task_owned' })
  return lanes.viewport(created.id, created.generation, { ...viewport, mobile: false })
}

function fakeFactory(created: FakeWebView[]): BrowserWebViewFactory {
  return (options) => {
    const view = new FakeWebView(options)
    created.push(view)
    return view
  }
}

function admission(url: string) {
  return Promise.resolve({
    allowed: true as const,
    normalizedUrl: url,
    pinnedAddresses: [{ address: '93.184.216.34', family: 4 as const }],
  })
}

describe('live Bun WebView/CDP browser engine', () => {
  test('does not pretend the shell CEF context is a Bun CDP target', async () => {
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory([]),
    })
    expect(() => engine.targets(lane('human_embedded'))).toThrow(
      'packaged CEF BrowserView/CDP handle is not exposed'
    )
  })

  test('refuses live-target operations typed-unavailable on an engine-less host', async () => {
    const lanes = createBrowserLaneRegistry()
    const browserLane = lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    const engine = createBunWebViewLaneEngine({
      webViewBackendProbe: () => false,
    })
    // The missing WebView backend is an environmental absence: the refusal is
    // the typed capability_unavailable (which the provider maps to a
    // retryable, lane-recovering error), never the bare factory TypeError
    // that would be misclassified as crash_loop.
    await expect(
      engine.navigate(browserLane, 'https://example.test/', {
        admitHop: admission,
      })
    ).rejects.toMatchObject({ code: 'capability_unavailable' })
    await expect(engine.screenshot(browserLane, { format: 'png' })).rejects.toMatchObject({
      code: 'capability_unavailable',
    })
    await expect(
      engine.inspect(browserLane, {
        targetId: `browser-target-${browserLane.id}`,
      })
    ).rejects.toMatchObject({ code: 'capability_unavailable' })
    // Nothing was provisioned behind the refusal: no lease, no state, and
    // close stays a safe no-op so a later retry is unobstructed.
    engine.close(browserLane)
    expect(lanes.get(browserLane.id).state).toBe('provisioning')
  })

  test('admits the initial document at Fetch.requestPaused and exposes targets, screenshot, and inspection', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      dataDir: join(tmpdir(), 'adea-browser-engine-test'),
      webViewFactory: fakeFactory(views),
    })
    const browserLane = lane()
    const result = await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })
    expect(result).toMatchObject({
      targetId: `browser-target-${browserLane.id}`,
      finalUrl: 'https://example.test/',
    })
    expect(views).toHaveLength(1)
    expect(views[0]?.cdpCalls.map((call) => call.method)).toEqual([
      'Emulation.setDeviceMetricsOverride',
      'Page.enable',
      'Runtime.enable',
      'DOM.enable',
      'Network.enable',
      'Fetch.enable',
      'Browser.setDownloadBehavior',
      'Runtime.addBinding',
      'Page.addScriptToEvaluateOnNewDocument',
      'Page.addScriptToEvaluateOnNewDocument',
      'Log.enable',
      'Page.setInterceptFileChooserDialog',
      'Input.setInterceptDrags',
      'Emulation.setFocusEmulationEnabled',
      'Fetch.continueRequest',
      'Page.getFrameTree',
    ])
    // Downloads are default denied for a lane.
    expect(
      views[0]?.cdpCalls.find((call) => call.method === 'Browser.setDownloadBehavior')?.params
    ).toEqual({ behavior: 'deny', eventsEnabled: true })
    expect(engine.targets(browserLane)[0]).toMatchObject({
      url: 'https://example.test/',
      title: 'Example',
    })
    expect(engine.targets(browserLane)).toContainEqual({
      id: `browser-frame-${browserLane.id}-child-frame`,
      type: 'frame',
      url: 'https://embed.test/',
      title: '',
    })
    expect((await engine.screenshot(browserLane, { format: 'png' })).bytes).toEqual(
      new Uint8Array([137, 80, 78, 71])
    )
    expect(
      await engine.inspect(browserLane, {
        targetId: `browser-target-${browserLane.id}`,
        selector: '#submit',
      })
    ).toMatchObject({
      nodeId: '2',
      role: 'button',
      bounds: { x: 1, y: 2, width: 20, height: 10 },
    })
  })

  test('inspects iframe targets through a frame-specific execution context', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
    })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })
    const frameTarget = engine.targets(browserLane).find((target) => target.type === 'frame')
    expect(frameTarget).toBeDefined()
    const inspection = await engine.inspect(browserLane, {
      targetId: frameTarget?.id ?? '',
      selector: '#embedded-action',
    })
    expect(inspection).toEqual({
      nodeId: '3',
      role: 'button',
      name: 'Embedded action',
      bounds: { x: 3, y: 4, width: 50, height: 20 },
    })
    expect(views[0]?.cdpCalls.map((call) => call.method)).toContain('Page.createIsolatedWorld')
    expect(views[0]?.cdpCalls.map((call) => call.method)).toContain('Runtime.callFunctionOn')
  })

  test('validates page selectors and preserves CDP selector errors', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
    })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })

    await expect(
      engine.inspect(browserLane, {
        targetId: `browser-target-${browserLane.id}`,
        selector: 'body\\',
      })
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    expect(views[0]?.cdpCalls.map((call) => call.method)).not.toContain('DOM.querySelector')

    await expect(
      engine.inspect(browserLane, {
        targetId: `browser-target-${browserLane.id}`,
        selector: '[',
      })
    ).rejects.toThrow('invalid CSS selector')
  })

  test('returns matched elements without bounds when CDP has no box model', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
    })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })
    const view = views[0]
    if (!view) throw new Error('expected fake WebView')

    view.boxModelError = new Error('Protocol error (DOM.getBoxModel): Could not compute box model.')
    await expect(
      engine.inspect(browserLane, {
        targetId: `browser-target-${browserLane.id}`,
        selector: 'script',
      })
    ).resolves.toEqual({ nodeId: '2', role: 'button', name: 'Example' })

    view.boxModelError = new Error('CDP connection closed')
    await expect(
      engine.inspect(browserLane, {
        targetId: `browser-target-${browserLane.id}`,
        selector: 'button',
      })
    ).rejects.toThrow('CDP connection closed')
  })

  test('refuses simultaneous reuse of one persistent profile and releases the lease on close', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      dataDir: join(tmpdir(), 'adea-browser-engine-profile-lease-test'),
      webViewFactory: fakeFactory(views),
    })
    const first = lane()
    const second = lane()
    await engine.navigate(first, 'https://example.test/', {
      admitHop: admission,
    })
    await expect(
      engine.navigate(second, 'https://example.test/', { admitHop: admission })
    ).rejects.toMatchObject({ code: 'capability_unavailable' })
    engine.close(first)
    await expect(
      engine.navigate(second, 'https://example.test/', { admitHop: admission })
    ).resolves.toMatchObject({
      finalUrl: 'https://example.test/',
    })
  })

  test('publishes bounded video frames and admits CBOR input/resize through the live view', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
    })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })
    const frames: DevStreamFrame[] = []
    const session = {
      grant: {
        maxFrameBytes: 8 * 1024 * 1024,
        resource: { id: browserLane.id, generation: browserLane.generation },
      },
      send: (frame: DevStreamFrame) => frames.push(frame),
      close: () => {},
      onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
    }
    engine.attachStream(session)
    await new Promise((resolve) => setTimeout(resolve, 0))
    views[0]?.screencast([5, 6, 7])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(frames.find((frame) => frame.type === 'video')).toMatchObject({
      type: 'video',
      sequence: '1',
      generation: browserLane.generation,
      viewportSequence: 1,
      width: 1920,
      height: 1080,
      keyframe: true,
    })

    const input = encodeCbor({ kind: 'click', x: 4, y: 5 })
    session.onFrame?.({
      type: 'input',
      sequence: '0',
      generation: browserLane.generation,
      bytes: input,
    })
    session.onFrame?.({
      type: 'resize',
      sequence: '1',
      generation: browserLane.generation,
      cols: 900,
      rows: 600,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(views[0]?.cdpCalls.some((call) => call.method === 'Page.startScreencast')).toBe(true)
  })

  test('provisions a lane when the first frames stream attaches before navigation', async () => {
    const views: FakeWebView[] = []
    const lanes = createBrowserLaneRegistry()
    const browserLane = lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
      laneLookup: (laneId) => {
        try {
          return lanes.get(laneId)
        } catch {
          return undefined
        }
      },
    })
    const frames: DevStreamFrame[] = []
    const session = {
      grant: {
        maxFrameBytes: 8 * 1024 * 1024,
        resource: { id: browserLane.id, generation: browserLane.generation },
      },
      send: (frame: DevStreamFrame) => frames.push(frame),
      close: () => {},
      onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
    }
    engine.attachStream(session)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(views).toHaveLength(1)
    views[0]?.screencast([8, 9, 10])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(frames.find((frame) => frame.type === 'video')).toMatchObject({
      type: 'video',
      sequence: '1',
      keyframe: true,
    })
    engine.close(browserLane)
  })

  test('a stream that attaches while another call is still preparing the view waits for it', async () => {
    // Measured on macOS: the pane's fit or first read provisions the view, and the screencast
    // stream attaches while the view is still being prepared. Started before the page session
    // exists, the screencast failed, the stream closed before its first frame, and the pane said
    // the page view was not available until Dev view was reopened.
    let releasePrepare!: () => void
    const prepare = new Promise<void>((resolve) => {
      releasePrepare = resolve
    })
    class PreparingWebView extends FakeWebView {
      private pageEnabled = false
      override async navigate(url: string): Promise<void> {
        if (url === 'about:blank') await prepare
        return super.navigate(url)
      }
      override async cdp<T = unknown>(
        method: string,
        params?: Record<string, unknown>
      ): Promise<T> {
        if (method === 'Page.enable') this.pageEnabled = true
        if (method === 'Page.startScreencast' && !this.pageEnabled)
          throw new Error("'Page.startScreencast' wasn't found")
        return super.cdp<T>(method, params)
      }
    }
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: (options) => {
        const view = new PreparingWebView(options)
        views.push(view)
        return view
      },
    })
    const browserLane = lane()
    const shot = engine.screenshot(browserLane, { format: 'png' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(views).toHaveLength(1)

    const frames: DevStreamFrame[] = []
    const closes: string[] = []
    const session = {
      grant: {
        direction: 'read' as const,
        maxFrameBytes: 8 * 1024 * 1024,
        resource: { id: browserLane.id, generation: browserLane.generation },
      },
      send: (frame: DevStreamFrame) => frames.push(frame),
      close: (code: string) => closes.push(code),
      onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
    }
    engine.attachStream(session)
    await new Promise((resolve) => setTimeout(resolve, 0))
    releasePrepare()
    await shot
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(closes).toEqual([])
    views[0]?.screencast([4, 5, 6])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(frames.find((frame) => frame.type === 'video')).toMatchObject({
      type: 'video',
      keyframe: true,
    })
    engine.close(browserLane)
  })

  test('does not attach a stream after its socket closes during first-view provisioning', async () => {
    const views: FakeWebView[] = []
    let releasePrepare!: () => void
    const prepare = new Promise<void>((resolve) => {
      releasePrepare = resolve
    })
    const lanes = createBrowserLaneRegistry()
    const browserLane = lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    const engine = createBunWebViewLaneEngine({
      webViewFactory: (options) => {
        const view = new (class extends FakeWebView {
          override async navigate(url: string): Promise<void> {
            if (url === 'about:blank') await prepare
            await super.navigate(url)
          }
        })(options)
        views.push(view)
        return view
      },
      laneLookup: (laneId) => {
        try {
          return lanes.get(laneId)
        } catch {
          return undefined
        }
      },
    })
    const frames: DevStreamFrame[] = []
    let closeCalls = 0
    const session = {
      grant: {
        maxFrameBytes: 8 * 1024 * 1024,
        resource: { id: browserLane.id, generation: browserLane.generation },
      },
      send: (frame: DevStreamFrame) => frames.push(frame),
      close: () => {
        closeCalls += 1
      },
      onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
    }
    engine.attachStream(session)
    expect(session.onClose).toBeDefined()
    session.onClose?.()
    releasePrepare()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(views).toHaveLength(1)
    views[0]?.screencast([11, 12, 13])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(frames.find((frame) => frame.type === 'video')).toBeUndefined()
    expect(closeCalls).toBe(0)
    engine.close(browserLane)
  })

  test('refuses a first attach when lane ownership changes during provisioning', async () => {
    let releasePrepare!: () => void
    const prepare = new Promise<void>((resolve) => {
      releasePrepare = resolve
    })
    const lanes = createBrowserLaneRegistry()
    const browserLane = lanes.create({
      scope,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
    })
    const engine = createBunWebViewLaneEngine({
      webViewFactory: (options) =>
        new (class extends FakeWebView {
          override async navigate(url: string): Promise<void> {
            if (url === 'about:blank') await prepare
            await super.navigate(url)
          }
        })(options),
      laneLookup: (laneId) => {
        try {
          return lanes.get(laneId)
        } catch {
          return undefined
        }
      },
    })
    let refused: { code: string; reason?: string } | undefined
    const session = {
      grant: {
        maxFrameBytes: 8 * 1024 * 1024,
        resource: { id: browserLane.id, generation: browserLane.generation },
      },
      send: () => {},
      close: (code: string, reason?: string) => {
        refused = { code, ...(reason ? { reason } : {}) }
      },
      onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
    }
    engine.attachStream(session)
    const takenOver = lanes.takeover(browserLane.id, browserLane.generation)
    releasePrepare()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(refused).toEqual({
      code: 'stale_generation',
      reason: 'browser lane generation changed',
    })
    engine.close(takenOver)
  })

  test('Escape invokes the generation-fenced release hook', async () => {
    const views: FakeWebView[] = []
    const released: string[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
      onEscape: (laneId) => released.push(laneId),
    })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })
    const session = {
      grant: {
        maxFrameBytes: 1024,
        resource: { id: browserLane.id, generation: browserLane.generation },
      },
      send: () => {},
      close: () => {},
      onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
    }
    engine.attachStream(session)
    session.onFrame?.({
      type: 'input',
      sequence: '0',
      generation: browserLane.generation,
      bytes: encodeCbor({ kind: 'key', key: 'Escape' }),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(released).toEqual([browserLane.id])
  })

  test('admits a document the page starts after navigation through the page-navigation gate', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
    })
    const browserLane = lane()
    const gates: string[][] = []
    const pageNavigation = () => {
      const seen: string[] = []
      gates.push(seen)
      return {
        admitHop: (url: string) => {
          seen.push(url)
          return url.includes('blocked')
            ? Promise.resolve({
                allowed: false as const,
                code: 'navigation_blocked' as const,
                reason: 'blocked by policy',
              })
            : admission(url)
        },
      }
    }
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
      pageNavigation,
    })
    const view = views[0]!
    const calls = () =>
      view.cdpCalls.filter((call) => call.method.startsWith('Fetch.') && call.params)

    // A same-origin link click: the page's document request is admitted and followed.
    await view.pageRequest('https://example.test/next', 'page-1')
    expect(calls().at(-1)).toEqual({
      method: 'Fetch.continueRequest',
      params: { requestId: 'page-1', url: 'https://example.test/next' },
    })
    // Its redirect continues the same gate, hop by hop.
    await view.pageRequest('https://example.test/landing', 'page-2', 'page-1')
    expect(calls().at(-1)).toEqual({
      method: 'Fetch.continueRequest',
      params: { requestId: 'page-2', url: 'https://example.test/landing' },
    })
    expect(gates).toEqual([['https://example.test/next', 'https://example.test/landing']])

    // A new page navigation gets a fresh gate, and a refused hop is never followed.
    await view.pageRequest('https://blocked.test/', 'page-3')
    expect(calls().at(-1)).toEqual({
      method: 'Fetch.failRequest',
      params: { requestId: 'page-3', errorReason: 'BlockedByClient' },
    })
    expect(gates).toHaveLength(2)
  })

  test('a page that navigates itself before load gets fresh gates, so a bot check is no loop', async () => {
    // claude.ai sends a fresh visitor to /api/challenge_redirect before the artifact page loads,
    // and Cloudflare's check revisits that URL. Counted in the explicit navigation's chain, the
    // third visit was refused as a redirect loop and Chromium showed "claude.ai is blocked".
    const views: FakeWebView[] = []
    const challenge =
      'https://claude.ai/api/challenge_redirect?to=https%3A%2F%2Fclaude.ai%2Fartifact%2Fa'
    const engine = createBunWebViewLaneEngine({
      webViewFactory: (options) => {
        const view = new FakeWebView(options)
        view.beforeLoad = async () => {
          // The explicit navigation's own redirect stays in its chain.
          await view.pageRequest('https://claude.ai/artifact/a/', 'request-2', 'request-1')
          await view.pageRequest(challenge, 'page-1')
          await view.pageRequest(challenge, 'page-2')
          await view.pageRequest(`${challenge}&__cf_chl_f_tk=x`, 'page-3')
          await view.pageRequest(challenge, 'page-4', 'page-3')
          await view.pageRequest('https://claude.ai/artifact/a', 'page-5', 'page-4')
        }
        views.push(view)
        return view
      },
    })
    const explicit: string[] = []
    const gates: string[][] = []
    const loopGuard = (seen: string[]) => (url: string) => {
      const visits = seen.filter((entry) => entry === url).length
      seen.push(url)
      return visits >= 2
        ? Promise.resolve({
            allowed: false as const,
            code: 'navigation_blocked' as const,
            reason: 'redirect loop',
          })
        : admission(url)
    }
    const outcome = await engine.navigate(lane(), 'https://claude.ai/artifact/a', {
      admitHop: loopGuard(explicit),
      pageNavigation: () => {
        const seen: string[] = []
        gates.push(seen)
        return { admitHop: loopGuard(seen) }
      },
    })
    const fetchCalls = views[0]!.cdpCalls.filter((call) => call.method.startsWith('Fetch.'))
    expect(fetchCalls.some((call) => call.method === 'Fetch.failRequest')).toBe(false)
    expect(explicit).toEqual(['https://claude.ai/artifact/a', 'https://claude.ai/artifact/a/'])
    expect(gates).toEqual([
      [challenge],
      [challenge],
      [`${challenge}&__cf_chl_f_tk=x`, challenge, 'https://claude.ai/artifact/a'],
    ])
    expect(outcome.finalUrl).toBe('https://claude.ai/artifact/a/')
  })

  test('refuses a page-started document when the navigation offered no page gate', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
    })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })
    await views[0]!.pageRequest('https://example.test/next', 'page-1')
    expect(views[0]!.cdpCalls.at(-1)).toEqual({
      method: 'Fetch.failRequest',
      params: { requestId: 'page-1', errorReason: 'Aborted' },
    })
  })
})

describe('browser engine rendering and input', () => {
  function streamSession(
    browserLane: BrowserLaneRecord,
    direction: 'read' | 'write',
    frames: DevStreamFrame[]
  ) {
    return {
      grant: {
        direction,
        maxFrameBytes: direction === 'read' ? 8 * 1024 * 1024 : 65_536,
        resource: { id: browserLane.id, generation: browserLane.generation },
      },
      send: (frame: DevStreamFrame) => frames.push(frame),
      close: () => {},
      onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
    }
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

  test('Chrome renders at the Retina scale and the screencast keeps its device pixels', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
    })
    const browserLane = laneAt({ width: 1280, height: 720, deviceScaleFactor: 2 })
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })
    expect(LANE_RENDER_SCALE).toBe(2)
    expect(views[0]?.options.backend.argv).toContain('--force-device-scale-factor=2')
    engine.attachStream(streamSession(browserLane, 'read', []))
    await tick()
    const start = views[0]?.cdpCalls.find((call) => call.method === 'Page.startScreencast')
    expect(start?.params).toMatchObject({
      format: 'jpeg',
      maxWidth: browserLane.viewport.width * 2,
      maxHeight: browserLane.viewport.height * 2,
    })

    await engine.applyViewport?.(browserLane, {
      width: 900,
      height: 600,
      deviceScaleFactor: 2,
      mobile: false,
    })
    expect(views[0]?.cdpCalls).toContainEqual({
      method: 'Emulation.setDeviceMetricsOverride',
      params: { width: 900, height: 600, deviceScaleFactor: 2, mobile: false },
    })
    const restarted = views[0]?.cdpCalls.filter((call) => call.method === 'Page.startScreencast')
    expect(restarted?.at(-1)?.params).toMatchObject({
      maxWidth: 1800,
      maxHeight: 1200,
    })
  })

  test('a 1x or 1.5x pane is sent frames at its own pixels, and a resize follows its scale', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({ webViewFactory: fakeFactory(views) })
    const browserLane = laneAt({ width: 1280, height: 720, deviceScaleFactor: 1 })
    await engine.navigate(browserLane, 'https://example.test/', { admitHop: admission })
    const read: DevStreamFrame[] = []
    engine.attachStream(streamSession(browserLane, 'read', read))
    await tick()
    const view = views[0]!
    const starts = () => view.cdpCalls.filter((call) => call.method === 'Page.startScreencast')
    expect(starts().at(-1)?.params).toMatchObject({ maxWidth: 1280, maxHeight: 720 })
    // The frame is the size of the pane's pixels, so its aspect check passes and it is shown.
    view.emit('Page.screencastFrame', {
      sessionId: 1,
      data: Buffer.from(jpegHeader(1280, 720)).toString('base64'),
      metadata: { deviceWidth: 1280, deviceHeight: 720, scrollOffsetX: 0, scrollOffsetY: 0 },
    })
    await tick()
    expect(read.findLast((frame) => frame.type === 'video')).toMatchObject({
      width: 1280,
      height: 720,
    })
    // The frame-rate ceiling is still counted at the render scale: a 1x pane stays at 30.
    expect(laneFps({ width: 1280, height: 720 })).toBe(30)
    await engine.applyViewport?.(browserLane, {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1.5,
      mobile: false,
    })
    expect(starts().at(-1)?.params).toMatchObject({ maxWidth: 1920, maxHeight: 1080 })
  })

  test('the screencast stops when the last pane detaches and starts again for the next', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({ webViewFactory: fakeFactory(views) })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', { admitHop: admission })
    const calls = (method: string) =>
      views[0]?.cdpCalls.filter((call) => call.method === method).length ?? 0
    const first = streamSession(browserLane, 'read', [])
    const second = streamSession(browserLane, 'read', [])
    engine.attachStream(first)
    engine.attachStream(second)
    await tick()
    expect(calls('Page.startScreencast')).toBe(1)
    first.onClose?.()
    await tick()
    // Another pane still watches.
    expect(calls('Page.stopScreencast')).toBe(0)
    second.onClose?.()
    await tick()
    expect(calls('Page.stopScreencast')).toBe(1)
    // A resize with nobody watching does not start it again.
    await engine.applyViewport?.(browserLane, {
      width: 900,
      height: 600,
      deviceScaleFactor: 2,
      mobile: false,
    })
    expect(calls('Page.startScreencast')).toBe(1)
    engine.attachStream(streamSession(browserLane, 'read', []))
    await tick()
    expect(calls('Page.startScreencast')).toBe(2)
    expect(
      views[0]?.cdpCalls.findLast((call) => call.method === 'Page.startScreencast')
    ).toMatchObject({ params: { maxWidth: 1800, maxHeight: 1200 } })
  })

  test('screencast bounds are device pixels at the pane scale, capped at the render scale', () => {
    // A 1x pane gets 1x frames, a 1.5x pane 1.5x, a Retina pane the 2x frame.
    expect(screencastBounds({ width: 1280, height: 800 }, 1)).toEqual({
      maxWidth: 1280,
      maxHeight: 800,
    })
    expect(screencastBounds({ width: 1280, height: 800 }, 1.5)).toEqual({
      maxWidth: 1920,
      maxHeight: 1200,
    })
    expect(screencastBounds({ width: 1280, height: 800 }, 2)).toEqual({
      maxWidth: 2560,
      maxHeight: 1600,
    })
    // Past the render scale the frame stays at it: a phone at 3x streams 2x frames.
    expect(screencastBounds({ width: 390, height: 844 }, 3)).toEqual({
      maxWidth: 780,
      maxHeight: 1688,
    })
    // A scale that is not usable falls back to the render scale, as laneMetrics does.
    expect(screencastBounds({ width: 1280, height: 800 }, Number.NaN)).toEqual({
      maxWidth: 2560,
      maxHeight: 1600,
    })
    expect(screencastBounds({ width: 1, height: 1 }, 0.25)).toEqual({ maxWidth: 1, maxHeight: 1 })
    expect(screencastBounds({ width: 3000, height: 2100 }, 2)).toEqual({
      maxWidth: 4096,
      maxHeight: 4096,
    })
  })

  test('the input stream takes input in order and is sent no frames', async () => {
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
    })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })
    const readFrames: DevStreamFrame[] = []
    const writeFrames: DevStreamFrame[] = []
    const write = streamSession(browserLane, 'write', writeFrames)
    engine.attachStream(write)
    await tick()
    expect(views[0]?.cdpCalls.some((call) => call.method === 'Page.startScreencast')).toBe(false)
    engine.attachStream(streamSession(browserLane, 'read', readFrames))
    await tick()
    views[0]?.screencast([0xff, 0xd8, 1])
    await tick()
    expect(readFrames.some((frame) => frame.type === 'video')).toBe(true)
    expect(writeFrames).toEqual([])

    const send = (value: Record<string, unknown>, sequence: string) =>
      write.onFrame?.({
        type: 'input',
        sequence,
        generation: browserLane.generation,
        bytes: encodeCbor(value),
      })
    send({ kind: 'click', x: 40, y: 50 }, '0')
    send({ kind: 'scroll', dx: 0, dy: 120, x: 40, y: 50 }, '20')
    send({ kind: 'scroll', dx: 0, dy: -30 }, '50')
    await tick()
    await tick()
    expect(views[0]?.inputs).toEqual([
      ['click', 40, 50],
      ['scroll', 0, -30],
    ])
    expect(views[0]?.cdpCalls).toContainEqual({
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseWheel', x: 40, y: 50, deltaX: 0, deltaY: 120 },
    })
  })
})

/** A JPEG header with just a start-of-frame segment, enough for its size. */
function jpegHeader(width: number, height: number): number[] {
  return [
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
  ]
}

describe('the lane fast path', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  function session(
    browserLane: BrowserLaneRecord,
    direction: 'read' | 'write',
    frames: DevStreamFrame[]
  ) {
    return {
      grant: {
        direction,
        maxFrameBytes: direction === 'read' ? 8 * 1024 * 1024 : 65_536,
        resource: { id: browserLane.id, generation: browserLane.generation },
      },
      send: (frame: DevStreamFrame) => frames.push(frame),
      close: () => {},
      onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
    }
  }
  async function live({
    webViewFactory,
    ...options
  }: Partial<Omit<Parameters<typeof createBunWebViewLaneEngine>[0], 'webViewFactory'>> & {
    webViewFactory?: (options: Parameters<BrowserWebViewFactory>[0]) => FakeWebView
  } = {}) {
    const views: FakeWebView[] = []
    const makeView = webViewFactory ?? fakeFactory(views)
    const engine = createBunWebViewLaneEngine({
      webViewFactory: (viewOptions) => {
        const view = makeView(viewOptions)
        if (webViewFactory) views.push(view as FakeWebView)
        return view
      },
      ...options,
    })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
    })
    const read: DevStreamFrame[] = []
    const write = session(browserLane, 'write', [])
    engine.attachStream(write)
    engine.attachStream(session(browserLane, 'read', read))
    await tick()
    const view = views[0]!
    let inputSequence = 0
    const send = (value: Record<string, unknown>) =>
      write.onFrame?.({
        type: 'input',
        sequence: String(inputSequence++ * 200),
        generation: browserLane.generation,
        bytes: encodeCbor(value),
      })
    const controls = () =>
      read.flatMap((frame) =>
        frame.type === 'data' ? [decodeCbor(frame.bytes).value as Record<string, unknown>] : []
      )
    return { engine, browserLane, view, read, send, controls }
  }
  const inputCalls = (view: FakeWebView) =>
    view.cdpCalls.filter((call) => call.method.startsWith('Input.dispatch'))

  test('a page in an endless loop is stopped before another address opens', async () => {
    const { engine, browserLane, view } = await live({ pageStuckMs: 5 })
    view.emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://example.test/' } })
    view.cdpCalls.length = 0
    await engine.navigate(browserLane, 'https://example.test/two', { admitHop: admission })
    expect(view.cdpCalls.map((call) => call.method)).not.toContain('Runtime.terminateExecution')

    view.looping = true
    view.cdpCalls.length = 0
    await engine.navigate(browserLane, 'https://example.test/three', { admitHop: admission })
    const methods = view.cdpCalls.map((call) => call.method)
    expect(methods).toContain('Runtime.terminateExecution')
    // Chrome takes no word about the old page once the new one is on its way.
    expect(methods.indexOf('Runtime.terminateExecution')).toBeLessThan(
      methods.indexOf('Fetch.continueRequest')
    )
  })

  test('a batch goes to Chrome in order, one CDP call per event, without waiting on replies', async () => {
    const { view, send } = await live({ platform: 'linux' })
    send({
      kind: 'batch',
      seq: 1,
      events: [
        { t: 'move', x: 10, y: 10, b: 0, m: 0 },
        { t: 'down', x: 10, y: 10, button: 0, b: 1, n: 1, m: 0 },
        { t: 'up', x: 10, y: 10, button: 0, b: 0, n: 1, m: 0 },
        { t: 'wheel', x: 10, y: 10, dx: 0, dy: 53.5, m: 0 },
        {
          t: 'key',
          type: 'down',
          key: 'a',
          code: 'KeyA',
          kc: 65,
          text: 'a',
          m: 0,
          loc: 0,
        },
        { t: 'key', type: 'up', key: 'a', code: 'KeyA', kc: 65, m: 0, loc: 0 },
      ],
    })
    // Sent in the same turn: nothing waited on a reply.
    expect(inputCalls(view).map((call) => call.params?.type)).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
      'mouseWheel',
      'keyDown',
      'keyUp',
    ])
    expect(inputCalls(view)[3]?.params).toMatchObject({ deltaY: 53.5 })
  })

  test('a move with a button held names that button, or Chrome drags nothing', async () => {
    const { view, send } = await live()
    send({
      kind: 'batch',
      seq: 1,
      events: [0, 1, 2, 4, 3].map((b) => ({ t: 'move', x: 10, y: 10, b, m: 0 })),
    })
    expect(inputCalls(view).map(({ params }) => [params?.buttons, params?.button])).toEqual([
      [0, 'none'],
      [1, 'left'],
      [2, 'right'],
      [4, 'middle'],
      [3, 'left'],
    ])
  })

  test('something the page drags follows the pointer and is dropped, or given up with Escape', async () => {
    const { view, send } = await live()
    let seq = 0
    const batch = (...events: Record<string, unknown>[]) => {
      view.cdpCalls.length = 0
      send({ kind: 'batch', seq: ++seq, events })
      return inputCalls(view).map(({ params }) => [params?.type, params?.x])
    }
    const move = (x: number, b = 1) => ({ t: 'move', x, y: 5, b, m: 0 })
    const down = { t: 'down', x: 1, y: 5, button: 0, b: 1, n: 1, m: 0 }
    const up = (x: number) => ({ t: 'up', x, y: 5, button: 0, b: 0, n: 1, m: 0 })
    const escape = { t: 'key', type: 'down', key: 'Escape', code: 'Escape', kc: 27, m: 0, loc: 0 }
    const card = { items: [{ mimeType: 'text/plain', data: 'card' }], dragOperationsMask: 1 }
    const pick = () => {
      view.cdpCalls.length = 0
      view.emit('Input.dragIntercepted', { data: card })
      return inputCalls(view).map(({ params }) => [params?.type, params?.x])
    }

    batch(down, move(20))
    expect(pick()).toEqual([
      ['dragEnter', 20],
      ['dragOver', 20],
    ])
    expect(batch(move(30), move(40), up(40))).toEqual([
      ['dragOver', 30],
      ['dragOver', 40],
      ['drop', 40],
    ])
    expect(inputCalls(view)[0]?.params?.data).toEqual(card)
    expect(batch(move(50, 0))).toEqual([['mouseMoved', 50]])

    // Let go before the page said it was dragging: dropped at once.
    batch(down, move(20), up(60))
    expect(pick()).toEqual([
      ['dragEnter', 60],
      ['dragOver', 60],
      ['drop', 60],
    ])

    batch(down, move(20))
    pick()
    expect(batch(escape, up(20))).toEqual([
      ['dragCancel', 20],
      ['mouseReleased', 20],
    ])
  })

  test('the first frame Chrome drew after a batch carries its sequence and the page scroll', async () => {
    const { view, send, read } = await live()
    send({
      kind: 'batch',
      seq: 7,
      events: [{ t: 'wheel', x: 1, y: 1, dx: 0, dy: 100, m: 0 }],
    })
    await tick()
    view.emit('Page.screencastFrame', {
      sessionId: 3,
      data: Buffer.from(jpegHeader(2560, 1440)).toString('base64'),
      metadata: {
        deviceWidth: 1280,
        deviceHeight: 720,
        pageScaleFactor: 1,
        scrollOffsetX: 0,
        scrollOffsetY: 100,
        timestamp: Date.now() / 1000 + 1,
      },
    })
    await tick()
    const video = read.findLast((frame) => frame.type === 'video')
    expect(video).toMatchObject({
      width: 1280,
      height: 720,
      page: { scrollY: 100, scale: 1, inputSequence: 7 },
    })
  })

  test('a frame whose pixels are of another shape than its metadata is acked and not shown', async () => {
    const { view, read } = await live()
    const frame = (width: number, height: number, sessionId: number) =>
      view.emit('Page.screencastFrame', {
        sessionId,
        data: Buffer.from(jpegHeader(width, height)).toString('base64'),
        metadata: {
          deviceWidth: 640,
          deviceHeight: 400,
          scrollOffsetX: 0,
          scrollOffsetY: 0,
        },
      })
    frame(1280, 626, 1)
    await tick()
    expect(read.some((entry) => entry.type === 'video')).toBe(false)
    expect(view.cdpCalls).toContainEqual({
      method: 'Page.screencastFrameAck',
      params: { sessionId: 1 },
    })
    frame(1280, 800, 2)
    await tick()
    expect(read.filter((entry) => entry.type === 'video')).toHaveLength(1)
  })

  test('the Phone preset draws the page, not the window around it, at full scale', async () => {
    const { engine, browserLane, view, read } = await live()
    const phone = {
      width: 390,
      height: 844,
      deviceScaleFactor: 3,
      mobile: true,
    }
    await engine.applyViewport(browserLane, phone)
    expect(
      view.cdpCalls.findLast((call) => call.method === 'Emulation.setDeviceMetricsOverride')
    ).toEqual({ method: 'Emulation.setDeviceMetricsOverride', params: phone })
    view.emit('Page.screencastFrame', {
      sessionId: 4,
      data: Buffer.from(jpegHeader(780, 1317)).toString('base64'),
      metadata: {
        deviceWidth: 390,
        deviceHeight: 844,
        scrollOffsetX: 0,
        scrollOffsetY: 0,
      },
    })
    await tick()
    const video = read.findLast((entry) => entry.type === 'video')
    expect(video).toMatchObject({
      width: 390,
      height: 844,
      page: { surfaceWidth: 500, surfaceHeight: 844 },
    })
    // The screencast is started again with room for the whole surface at the render scale.
    expect(view.cdpCalls.findLast((call) => call.method === 'Page.startScreencast')).toMatchObject({
      params: { maxWidth: 1000, maxHeight: 1688 },
    })
  })

  test('viewport changes apply one at a time, the newest last, skipping ones it overtook', async () => {
    const { engine, browserLane, view } = await live()
    // A resize that takes a while, as a real window's does.
    const resized: number[] = []
    view.resize = async (width: number) => {
      await tick()
      resized.push(width)
    }
    const size = (width: number) => ({
      width,
      height: 600,
      deviceScaleFactor: 2,
      mobile: false,
    })
    await Promise.all([
      engine.applyViewport(browserLane, size(700)),
      engine.applyViewport(browserLane, size(800)),
      engine.applyViewport(browserLane, size(900)),
    ])
    // 700 was already under way; 800 was overtaken by 900 before it started.
    expect(resized).toEqual([700, 900])
    const overrides = view.cdpCalls
      .filter((call) => call.method === 'Emulation.setDeviceMetricsOverride')
      .map((call) => call.params?.width)
    expect(overrides.slice(-2)).toEqual([700, 900])
    expect(view.cdpCalls.findLast((call) => call.method === 'Page.startScreencast')).toMatchObject({
      params: { maxWidth: 1800, maxHeight: 1200 },
    })
  })

  test('frames that keep disagreeing with the lane size get the size applied again', async () => {
    const { view } = await live()
    const before = view.cdpCalls.filter(
      (call) => call.method === 'Emulation.setDeviceMetricsOverride'
    ).length
    for (let index = 0; index < 10; index += 1)
      view.emit('Page.screencastFrame', {
        sessionId: index,
        data: Buffer.from(jpegHeader(1280, 452)).toString('base64'),
        metadata: { deviceWidth: 640, deviceHeight: 226 },
      })
    await tick()
    const after = view.cdpCalls.filter(
      (call) => call.method === 'Emulation.setDeviceMetricsOverride'
    )
    expect(after.length).toBe(before + 1)
  })

  test('a refused download is told to the pane, once per attempt', async () => {
    const { view, controls } = await live()
    const told = () => controls().filter((message) => message.kind === 'download')
    expect(told()).toEqual([])
    view.emit('Browser.downloadWillBegin', { guid: 'a', url: 'https://example.test/a.zip' })
    expect(told()).toEqual([{ kind: 'download' }])
    view.emit('Browser.downloadWillBegin', { guid: 'b', url: 'https://example.test/a.zip' })
    expect(told()).toHaveLength(2)
  })

  test('a window the page opens passes the gate of a page navigation, hop by hop', async () => {
    const calls: { method: string; params?: Record<string, unknown> }[] = []
    let gated: Listener = () => undefined
    const views: FakeWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: (options) => {
        const view = new (class extends FakeWebView {
          readonly windows = {
            gateDocuments: async (listener: Listener) => {
              gated = listener
            },
            cdp: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
              calls.push({ method, ...(params ? { params } : {}) })
              return {} as T
            },
            addEventListener: () => undefined,
          }
        })(options)
        views.push(view)
        return view
      },
    })
    let gates = 0
    await engine.navigate(lane(), 'https://example.test/', {
      admitHop: admission,
      pageNavigation: () => {
        gates += 1
        return {
          admitHop: async (url) =>
            url.startsWith('https://private.test/')
              ? { allowed: false, code: 'ssrf_blocked', reason: 'refused' }
              : admission(url),
        }
      },
    })
    calls.length = 0
    const request = async (requestId: string, url: string, redirectedRequestId?: string) => {
      gated({
        data: {
          requestId,
          frameId: 'window-frame',
          resourceType: 'Document',
          request: { url },
          ...(redirectedRequestId ? { redirectedRequestId } : {}),
        },
      })
      await tick()
    }
    await request('w1', 'https://login.test/')
    await request('w2', 'https://private.test/', 'w1')
    expect(gates).toBe(1)
    expect(calls).toEqual([
      {
        method: 'Fetch.continueRequest',
        params: { requestId: 'w1', url: 'https://login.test/' },
      },
      {
        method: 'Fetch.failRequest',
        params: { requestId: 'w2', errorReason: 'BlockedByClient' },
      },
    ])
  })

  test('a link, a history push and a same-page anchor move the address the pane shows', async () => {
    const { engine, browserLane, view, controls } = await live()
    view.emit('Page.frameNavigated', {
      frame: { id: 'root-frame', url: 'https://example.test/html' },
    })
    expect(controls()).toContainEqual({
      kind: 'location',
      url: 'https://example.test/html',
    })
    expect(engine.targets(browserLane)[0]?.url).toBe('https://example.test/html')
    view.emit('Page.navigatedWithinDocument', {
      frameId: 'root-frame',
      url: 'https://example.test/html#select',
    })
    expect(engine.targets(browserLane)[0]?.url).toBe('https://example.test/html#select')
    // A child frame's move and Chrome's error page leave the address alone.
    view.emit('Page.navigatedWithinDocument', {
      frameId: 'child',
      url: 'https://embed.test/#x',
    })
    view.emit('Page.frameNavigated', {
      frame: { id: 'root-frame', url: 'chrome-error://chromewebdata/' },
    })
    expect(engine.targets(browserLane)[0]?.url).toBe('https://example.test/html#select')
    expect(controls().filter((message) => message.kind === 'location')).toHaveLength(2)
  })

  test('an address that differs by its fragment opens, and opening it again reloads', async () => {
    const reloads: string[] = []
    class HashView extends FakeWebView {
      override async navigate(url: string): Promise<void> {
        if (!url.includes('#')) return super.navigate(url)
        // Chrome moves within the document: no request, no load.
        this.emit('Page.navigatedWithinDocument', { frameId: 'root-frame', url })
      }
      async reload(): Promise<void> {
        reloads.push(this.url)
        this.emit('Page.frameNavigated', {
          frame: { id: 'root-frame', url: 'https://example.test/', urlFragment: '#/a' },
        })
        await super.navigate('https://example.test/')
      }
    }
    const { engine, browserLane } = await live({
      webViewFactory: (options) => new HashView(options),
    })
    const open = () =>
      engine.navigate(browserLane, 'https://example.test/#/a', { admitHop: admission })
    await open()
    expect(engine.targets(browserLane)[0]?.url).toBe('https://example.test/#/a')
    expect(reloads).toHaveLength(0)
    await open()
    expect(reloads).toHaveLength(1)
    expect(engine.targets(browserLane)[0]?.url).toBe('https://example.test/#/a')
  })

  test("a page's dialogs are answered at once, so none freezes the page or holds a navigation", async () => {
    const seen: string[] = []
    const { view } = await live({ onDiagnostic: (_lane, row) => seen.push(row.message) })
    for (const type of ['alert', 'beforeunload', 'confirm', 'prompt'])
      view.emit('Page.javascriptDialogOpening', { type, message: 'Sure?', url: 'https://x.test/' })
    expect(
      view.cdpCalls
        .filter((call) => call.method === 'Page.handleJavaScriptDialog')
        .map((call) => call.params?.accept)
    ).toEqual([true, true, false, false])
    expect(seen).toEqual([
      'alert: Sure?',
      'confirm: Sure? (answered Cancel)',
      'prompt: Sure? (answered Cancel)',
    ])
  })

  test('a link that opens a new window opens in the lane, and a window nobody asked for is refused', async () => {
    const seen: string[] = []
    const { view } = await live({ onDiagnostic: (_lane, row) => seen.push(row.message) })
    const opened = () => view.cdpCalls.filter((call) => call.method === 'Page.navigate')
    view.emit('Page.windowOpen', { url: 'https://example.test/next', userGesture: true })
    expect(opened()).toEqual([
      { method: 'Page.navigate', params: { url: 'https://example.test/next' } },
    ])
    view.emit('Page.windowOpen', { url: 'https://ads.test/', userGesture: false })
    view.emit('Page.windowOpen', { url: 'javascript:alert(1)', userGesture: true })
    expect(opened()).toHaveLength(1)
    expect(seen).toEqual([
      'the page tried to open a new window: https://ads.test/',
      'the page tried to open a new window: javascript:alert(1)',
    ])
  })

  test('a navigation told to stop stops loading and leaves the next one its own', async () => {
    class HangingView extends FakeWebView {
      override navigate(url: string): Promise<void> {
        return url.includes('hang') ? new Promise(() => {}) : super.navigate(url)
      }
    }
    const { engine, browserLane, view } = await live({
      webViewFactory: (options) => new HangingView(options),
    })
    const abort = new AbortController()
    const hanging = engine.navigate(browserLane, 'https://example.test/hang', {
      admitHop: admission,
      signal: abort.signal,
    })
    const refused = expect(hanging).rejects.toMatchObject({ code: 'navigation_blocked' })
    await tick()
    abort.abort()
    const next = engine.navigate(browserLane, 'https://example.test/next', { admitHop: admission })
    await refused
    expect(view.cdpCalls.some((call) => call.method === 'Page.stopLoading')).toBe(true)
    expect((await next).finalUrl).toBe('https://example.test/next')
  })

  test('a download is refused without failing the lane, and a dead address says why', async () => {
    let failure = ''
    class FailingView extends FakeWebView {
      override async navigate(url: string): Promise<void> {
        if (failure) throw new Error(failure)
        return super.navigate(url)
      }
    }
    const { engine, browserLane } = await live({
      webViewFactory: (options) => new FailingView(options),
    })
    const open = () =>
      engine.navigate(browserLane, 'https://example.test/file', { admitHop: admission })
    failure = 'net::ERR_ABORTED'
    await expect(open()).rejects.toMatchObject({
      code: 'navigation_blocked',
      message: 'this address opened no page; it may be a file to download',
    })
    failure = 'net::ERR_CONNECTION_REFUSED'
    await expect(open()).rejects.toMatchObject({
      code: 'crash_loop',
      message: 'the page could not be opened (ERR_CONNECTION_REFUSED)',
    })
  })

  test('a long copied selection reaches the pane whole, in parts that fit a control frame', async () => {
    const copied = `${'a'.repeat(15_999)}😀${'日'.repeat(70_000)}`
    const { view, send, read, controls } = await live()
    view.emit('Runtime.executionContextCreated', {
      context: { id: 9, name: LANE_AGENT_WORLD, auxData: { frameId: 'root-frame' } },
    })
    view.selection = copied
    send({ kind: 'batch', seq: 1, events: [{ t: 'copy', id: 3, cut: false }] })
    await tick()
    const parts = controls().filter((message) => message.kind === 'clipboard')
    expect(parts.map((part) => part.text).join('')).toBe(copied)
    expect(parts.map((part) => part.more === true)).toEqual([
      ...parts.slice(1).map(() => true),
      false,
    ])
    for (const frame of read)
      if (frame.type === 'data') expect(frame.bytes.byteLength).toBeLessThanOrEqual(60_000)
  })

  test('a copied selection that fits one message goes whole, as a pane of an older Adea expects', async () => {
    const { view, send, controls } = await live()
    view.emit('Runtime.executionContextCreated', {
      context: { id: 9, name: LANE_AGENT_WORLD, auxData: { frameId: 'root-frame' } },
    })
    view.selection = 'a'.repeat(50_000)
    send({ kind: 'batch', seq: 1, events: [{ t: 'copy', id: 3, cut: false }] })
    await tick()
    expect(controls().filter((message) => message.kind === 'clipboard')).toEqual([
      { kind: 'clipboard', id: 3, text: view.selection },
    ])
  })

  test("a page's own copy reaches the pane only after the person pressed something", async () => {
    let at = 1_000_000
    const { view, send, controls } = await live({ now: () => at })
    view.emit('Runtime.executionContextCreated', {
      context: { id: 9, name: LANE_AGENT_WORLD, auxData: { frameId: 'root-frame' } },
    })
    const copies = (text: string) =>
      view.emit('Runtime.bindingCalled', {
        name: LANE_AGENT_BINDING,
        executionContextId: 9,
        payload: JSON.stringify({ kind: 'copied', text }),
      })
    copies('taken alone')
    send({
      kind: 'batch',
      seq: 1,
      events: [{ t: 'down', x: 1, y: 1, button: 0, b: 1, n: 1, m: 0 }],
    })
    await tick()
    copies('a'.repeat(100_000))
    at += 6000
    copies('too late')
    const parts = controls().filter((message) => message.kind === 'copied')
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.map((part) => part.text).join('')).toBe('a'.repeat(100_000))
  })

  test('a page that wants a name and password asks the person, and says when it was wrong', async () => {
    const { view, send, controls } = await live()
    const challenge = (requestId: string) =>
      view.emit('Fetch.authRequired', {
        requestId,
        resourceType: 'Document',
        request: { url: 'https://example.test/' },
        authChallenge: { origin: 'https://example.test', scheme: 'basic', realm: 'Staff' },
      })
    const answers = () =>
      view.cdpCalls
        .filter((call) => call.method === 'Fetch.continueWithAuth')
        .map((call) => call.params?.authChallengeResponse)
    const asked = () => controls().filter((message) => message.kind === 'sign-in')
    challenge('a1')
    // Nothing waits on the person: the load ends, and the answer loads the page again.
    expect(answers()).toEqual([{ response: 'CancelAuth' }])
    expect(asked()).toEqual([
      {
        kind: 'sign-in',
        id: 's1',
        origin: 'https://example.test',
        realm: 'Staff',
        wrong: false,
      },
    ])
    // An answer to another question is not used.
    send({
      kind: 'batch',
      seq: 1,
      events: [{ t: 'sign-in', id: 's9', username: 'x', password: 'x' }],
    })
    await tick()
    expect(view.cdpCalls.some((call) => call.method === 'Page.reload')).toBe(false)
    send({
      kind: 'batch',
      seq: 2,
      events: [{ t: 'sign-in', id: 's1', username: 'me', password: 'no' }],
    })
    await tick()
    expect(view.cdpCalls.some((call) => call.method === 'Page.reload')).toBe(true)
    challenge('a2')
    expect(answers().at(-1)).toEqual({
      response: 'ProvideCredentials',
      username: 'me',
      password: 'no',
    })
    // Asked again: it was wrong, and is not sent a second time.
    challenge('a3')
    expect(answers().at(-1)).toEqual({ response: 'CancelAuth' })
    expect(asked().at(-1)).toMatchObject({ id: 's2', wrong: true })
  })

  test('text being composed is shown in the page, and committed when it is done', async () => {
    const { view, send } = await live()
    send({
      kind: 'batch',
      seq: 1,
      events: [
        { t: 'compose', text: 'にほ' },
        { t: 'text', text: '日本' },
      ],
    })
    await tick()
    expect(
      view.cdpCalls.filter((call) => /imeSetComposition|insertText/.test(call.method))
    ).toEqual([
      {
        method: 'Input.imeSetComposition',
        params: { text: 'にほ', selectionStart: 2, selectionEnd: 2 },
      },
      { method: 'Input.insertText', params: { text: '日本' } },
    ])
  })

  test('cookies held for a lane go into its browser as it starts', async () => {
    const cookie = {
      domain: 'example.test',
      name: 'sid',
      value: '7',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax' as const,
    }
    const { view } = await live({ startCookies: () => [cookie] })
    expect(view.cdpCalls.filter((call) => call.method === 'Network.setCookie')).toMatchObject([
      { params: { name: 'sid', value: '7', url: 'https://example.test/' } },
    ])
  })

  test("a page's JS error, 404 and console call reach the lane diagnostics", async () => {
    const seen: {
      laneId: string
      category: string
      level: string
      message: string
    }[] = []
    const { view, browserLane } = await live({
      onDiagnostic: (laneId, diagnostic) => seen.push({ laneId, ...diagnostic }),
    })
    expect(view.cdpCalls.map((call) => call.method)).toContain('Log.enable')
    view.emit('Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'Uncaught',
        exception: { description: 'TypeError: x is null' },
      },
    })
    view.emit('Network.responseReceived', {
      requestId: 'r1',
      response: {
        status: 404,
        statusText: 'Not Found',
        url: 'https://example.test/gone.css',
      },
    })
    view.emit('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'hi' }],
    })
    expect(seen).toEqual([
      {
        laneId: browserLane.id,
        category: 'console',
        level: 'error',
        message: 'TypeError: x is null',
      },
      {
        laneId: browserLane.id,
        category: 'network',
        level: 'warning',
        message: '404 Not Found: https://example.test/gone.css',
      },
      {
        laneId: browserLane.id,
        category: 'console',
        level: 'info',
        message: 'log: hi',
      },
    ])
  })

  test('page diagnostics stay in the lane and never reach the durable host log', async () => {
    const scoped: string[] = []
    const hostLines: string[] = []
    const { view } = await live({
      onDiagnostic: (_laneId, diagnostic) => scoped.push(diagnostic.message),
      hostLog: (line) => hostLines.push(line),
    })
    view.emit('Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'Uncaught',
        exception: { description: 'TypeError: /Users/someone/private/app.js' },
      },
    })
    view.emit('Network.responseReceived', {
      requestId: 'r1',
      response: {
        status: 403,
        statusText: 'Forbidden for account someone',
        url: 'https://example.test/accounts/someone/settings',
      },
    })
    expect(scoped).toEqual([
      'TypeError: /Users/someone/private/app.js',
      '403 Forbidden for account someone: https://example.test/accounts/someone/settings',
    ])
    expect(hostLines).toEqual([])
  })

  test('browser console rows stop formatting large arguments past their 4096 cap', async () => {
    const seen: { level: string; category: string; message: string }[] = []
    const { view } = await live({
      onDiagnostic: (_laneId, diagnostic) => seen.push(diagnostic),
    })
    const payloads = Array.from({ length: 500 }, (_, index) => `${'c'.repeat(120)}-${index}`)
    let descriptionReads = 0
    const args = payloads.map((payload) => ({
      get description() {
        descriptionReads += 1
        return payload
      },
    }))
    view.options.console('log', ...args)
    expect(descriptionReads).toBeLessThan(50)
    expect(seen).toEqual([
      {
        level: 'info',
        category: 'console',
        message: `log: ${payloads.join(' ')}`.slice(0, 4096),
      },
    ])

    seen.length = 0
    view.options.console('error', 'x'.repeat(4092), 'tail')
    expect(seen).toEqual([
      {
        level: 'error',
        category: 'console',
        message: `error: ${'x'.repeat(4092)} tail`.slice(0, 4096),
      },
    ])

    seen.length = 0
    view.options.console('w'.repeat(5000), 'tail')
    expect(seen).toEqual([
      {
        level: 'info',
        category: 'console',
        message: `${'w'.repeat(5000)}: tail`.slice(0, 4096),
      },
    ])
  })

  test('a popup in an in-process frame is placed on the page and committed in that frame', async () => {
    const { view, send, controls } = await live()
    // The frame tree (Page.getFrameTree) knows `child-frame`; its agent world is not the main one.
    view.emit('Runtime.executionContextCreated', {
      context: {
        id: 5,
        name: 'adea-lane-agent',
        auxData: { frameId: 'root-frame' },
      },
    })
    view.emit('Runtime.executionContextCreated', {
      context: {
        id: 9,
        name: 'adea-lane-agent',
        auxData: { frameId: 'child-frame' },
      },
    })
    view.emit('Runtime.bindingCalled', {
      name: '__adeaLaneReport',
      executionContextId: 9,
      payload: JSON.stringify({
        kind: 'popup',
        id: 'p1',
        control: 'select',
        rect: { x: 10, y: 20, width: 80, height: 24 },
        selectedIndex: 0,
        options: [{ label: 'One' }, { label: 'Two' }],
      }),
    })
    await tick()
    const popup = controls().find((message) => message.kind === 'popup')
    // The frame element's content box starts at (100, 50) on the page.
    expect(popup).toMatchObject({
      rect: { x: 110, y: 70, width: 80, height: 24 },
    })
    expect(view.cdpCalls).toContainEqual({
      method: 'DOM.getFrameOwner',
      params: { frameId: 'child-frame' },
    })
    send({
      kind: 'batch',
      seq: 1,
      events: [{ t: 'popup', id: popup!.id, choice: { index: 1 } }],
    })
    await tick()
    expect(view.cdpCalls).toContainEqual({
      method: 'Runtime.evaluate',
      params: {
        contextId: 9,
        expression: 'globalThis.__adeaLaneCommit("p1", {"index":1})',
        returnByValue: true,
      },
    })
    // A frame's background is not the page's, and its pointer never scrolls the page ahead.
    view.emit('Runtime.bindingCalled', {
      name: '__adeaLaneReport',
      executionContextId: 9,
      payload: JSON.stringify({ kind: 'page', background: 'rgb(0, 0, 0)' }),
    })
    view.emit('Runtime.bindingCalled', {
      name: '__adeaLaneReport',
      executionContextId: 9,
      payload: JSON.stringify({
        kind: 'pointer',
        cursor: 'text',
        scrollsDocument: true,
      }),
    })
    expect(controls().filter((message) => message.kind === 'page')).toEqual([])
    expect(controls().at(-1)).toEqual({
      kind: 'pointer',
      cursor: 'text',
      scrollsDocument: false,
    })
  })

  test('a cross-site frame attaches paused, gets the agent, runs, and its popup lands on the page', async () => {
    const views: FramedWebView[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: (options) => {
        const view = new FramedWebView(options)
        views.push(view)
        return view
      },
    })
    const browserLane = lane()
    await engine.navigate(browserLane, 'https://example.test/', {
      admitHop: admission,
      pageNavigation: () => ({ admitHop: admission }),
    })
    const read: DevStreamFrame[] = []
    const write = session(browserLane, 'write', [])
    engine.attachStream(write)
    engine.attachStream(session(browserLane, 'read', read))
    await tick()
    const view = views[0]!
    expect(view.cdpCalls).toContainEqual({
      method: 'Target.setAutoAttach',
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    })
    view.emit('Target.attachedToTarget', {
      sessionId: 'oopif-1',
      targetInfo: { type: 'iframe', targetId: 'frame-a' },
      waitingForDebugger: true,
    })
    // A nested cross-site frame inside it attaches through its session.
    view.emitIn('oopif-1', 'Target.attachedToTarget', {
      sessionId: 'oopif-2',
      targetInfo: { type: 'iframe', targetId: 'frame-b' },
      waitingForDebugger: true,
    })
    // A worker is let run and nothing more.
    view.emit('Target.attachedToTarget', {
      sessionId: 'worker-1',
      targetInfo: { type: 'worker', targetId: 'worker-a' },
    })
    await tick()
    const methodsIn = (id: string) =>
      view.frameCalls.filter((call) => call.session === id).map((call) => call.method)
    expect(methodsIn('oopif-1')).toEqual([
      'Page.enable',
      'Runtime.addBinding',
      'Page.addScriptToEvaluateOnNewDocument',
      'Page.addScriptToEvaluateOnNewDocument',
      'Runtime.enable',
      'DOM.enable',
      'Network.enable',
      'Log.enable',
      'Fetch.enable',
      'Target.setAutoAttach',
      'Runtime.runIfWaitingForDebugger',
    ])
    expect(methodsIn('worker-1')).toEqual(['Runtime.runIfWaitingForDebugger'])

    // frame-a's element is at (100, 50) on the page (the page's own DOM answers); frame-b's is at
    // (30, 40) inside frame-a.
    view.ownerOrigins.set('oopif-1', [30, 40])
    view.emitIn('oopif-2', 'Runtime.executionContextCreated', {
      context: {
        id: 3,
        name: 'adea-lane-agent',
        auxData: { frameId: 'frame-b' },
      },
    })
    view.emitIn('oopif-2', 'Runtime.bindingCalled', {
      name: '__adeaLaneReport',
      executionContextId: 3,
      payload: JSON.stringify({
        kind: 'popup',
        id: 'p1',
        control: 'date',
        rect: { x: 1, y: 2, width: 100, height: 20 },
        value: '2026-01-01',
      }),
    })
    await tick()
    const controls = read.flatMap((frame) =>
      frame.type === 'data' ? [decodeCbor(frame.bytes).value as Record<string, unknown>] : []
    )
    const popup = controls.find((message) => message.kind === 'popup')
    expect(popup).toMatchObject({
      control: 'date',
      rect: { x: 131, y: 92, width: 100, height: 20 },
    })
    // frame-b's owner was asked of its parent's session, frame-a's of the page.
    expect(view.frameCalls).toContainEqual({
      session: 'oopif-1',
      method: 'DOM.getFrameOwner',
      params: { frameId: 'frame-b' },
    })
    expect(view.cdpCalls).toContainEqual({
      method: 'DOM.getFrameOwner',
      params: { frameId: 'frame-a' },
    })
    write.onFrame?.({
      type: 'input',
      sequence: '0',
      generation: browserLane.generation,
      bytes: encodeCbor({
        kind: 'batch',
        seq: 1,
        events: [{ t: 'popup', id: popup!.id, choice: { value: '2026-02-03' } }],
      }),
    })
    await tick()
    expect(view.frameCalls).toContainEqual({
      session: 'oopif-2',
      method: 'Runtime.evaluate',
      params: {
        contextId: 3,
        expression: 'globalThis.__adeaLaneCommit("p1", {"value":"2026-02-03"})',
        returnByValue: true,
      },
    })

    // A document the frame navigates to is gated in the frame's own session.
    view.emitIn('oopif-1', 'Fetch.requestPaused', {
      requestId: 'frame-doc-1',
      resourceType: 'Document',
      frameId: 'frame-a',
      request: { url: 'https://embed.test/next' },
    })
    await tick()
    expect(view.frameCalls).toContainEqual({
      session: 'oopif-1',
      method: 'Fetch.continueRequest',
      params: { requestId: 'frame-doc-1', url: 'https://embed.test/next' },
    })
    // A detached frame's worlds are gone: its reports no longer reach the pane.
    view.emit('Target.detachedFromTarget', { sessionId: 'oopif-2' })
    const before = read.length
    view.emitIn('oopif-2', 'Runtime.bindingCalled', {
      name: '__adeaLaneReport',
      executionContextId: 3,
      payload: JSON.stringify({ kind: 'pointer', cursor: 'text' }),
    })
    expect(read.length).toBe(before)
  })

  test('a page popup reaches the pane, and the choice is committed in the agent world that opened it', async () => {
    const { view, send, controls } = await live()
    view.emit('Runtime.executionContextCreated', {
      context: {
        id: 5,
        name: 'adea-lane-agent',
        auxData: { frameId: 'root-frame' },
      },
    })
    view.emit('Runtime.bindingCalled', {
      name: '__adeaLaneReport',
      executionContextId: 5,
      payload: JSON.stringify({
        kind: 'popup',
        id: 'p1',
        control: 'select',
        rect: { x: 1, y: 2, width: 3, height: 4 },
        selectedIndex: 0,
        options: [{ label: 'One' }, { label: 'Two' }],
      }),
    })
    // A report from another world is not the page's.
    view.emit('Runtime.bindingCalled', {
      name: '__adeaLaneReport',
      executionContextId: 6,
      payload: JSON.stringify({ kind: 'pointer', cursor: 'text' }),
    })
    expect(controls()).toEqual([
      expect.objectContaining({
        kind: 'popup',
        id: 'p1',
        control: 'select',
        selectedIndex: 0,
      }),
    ])
    send({
      kind: 'batch',
      seq: 1,
      events: [{ t: 'popup', id: 'p1', choice: { index: 1 } }],
    })
    await tick()
    expect(view.cdpCalls).toContainEqual({
      method: 'Runtime.evaluate',
      params: {
        contextId: 5,
        expression: 'globalThis.__adeaLaneCommit("p1", {"index":1})',
        returnByValue: true,
      },
    })
  })

  test('a file input opens the dialog only right after a person used the page', async () => {
    const picks: boolean[] = []
    let clock = 1_000_000
    const { view, send } = await live({
      now: () => clock,
      pickFiles: async ({ multiple }) => {
        picks.push(multiple)
        return ['/home/a/one.txt', '/home/a/two.txt']
      },
    })
    // No gesture: a page that opens its own chooser gets nothing.
    view.emit('Page.fileChooserOpened', {
      backendNodeId: 9,
      mode: 'selectSingle',
    })
    await tick()
    expect(picks).toEqual([])
    send({
      kind: 'batch',
      seq: 1,
      events: [{ t: 'down', x: 1, y: 1, button: 0, b: 1, n: 1, m: 0 }],
    })
    view.emit('Page.fileChooserOpened', {
      backendNodeId: 9,
      mode: 'selectSingle',
    })
    await tick()
    await tick()
    expect(picks).toEqual([false])
    expect(view.cdpCalls).toContainEqual({
      method: 'DOM.setFileInputFiles',
      params: { files: ['/home/a/one.txt'], backendNodeId: 9 },
    })
    clock += 60_000
    view.emit('Page.fileChooserOpened', {
      backendNodeId: 9,
      mode: 'selectMultiple',
    })
    await tick()
    expect(picks).toEqual([false])
  })

  test('a first-use browser download reports its progress to the pane before the page streams', async () => {
    const views: FakeWebView[] = []
    const browserLane = lane()
    let finish: (() => void) | undefined
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory(views),
      laneLookup: (id) => (id === browserLane.id ? browserLane : undefined),
      resolveExecutable: async (report) => {
        report({ phase: 'downloading', receivedBytes: 50, totalBytes: 200 })
        await new Promise<void>((resolve) => (finish = resolve))
        report({ phase: 'verifying', receivedBytes: 200, totalBytes: 200 })
        return '/chrome'
      },
    })
    const read: DevStreamFrame[] = []
    engine.attachStream(session(browserLane, 'read', read))
    await tick()
    const installs = () =>
      read.flatMap((frame) => (frame.type === 'data' ? [decodeCbor(frame.bytes).value] : []))
    expect(installs()).toEqual([
      { kind: 'opening' },
      { kind: 'install', phase: 'downloading', percent: 25 },
    ])
    finish?.()
    await tick()
    await tick()
    expect(installs()).toContainEqual({
      kind: 'install',
      phase: 'verifying',
      percent: 100,
    })
    expect((views[0]!.options.backend as { path?: string }).path).toBe('/chrome')
    expect(read.map((frame) => frame.sequence)).toEqual(read.map((_, index) => String(index + 1)))
  })

  test.each([
    ['part way', true],
    ['offline from the start', false],
  ])('a failed download tells the pane before the stream closes: %s', async (_, started) => {
    const browserLane = lane()
    const closed: string[] = []
    const engine = createBunWebViewLaneEngine({
      webViewFactory: fakeFactory([]),
      laneLookup: (id) => (id === browserLane.id ? browserLane : undefined),
      resolveExecutable: async (report) => {
        if (started) report({ phase: 'downloading', receivedBytes: 0, totalBytes: 200 })
        throw new Error('offline')
      },
    })
    const read: DevStreamFrame[] = []
    const stream = {
      ...session(browserLane, 'read', read),
      close: (code: string) => closed.push(code),
    }
    engine.attachStream(stream)
    await tick()
    await tick()
    const last = read.at(-1)
    expect(last?.type === 'data' ? decodeCbor(last.bytes).value : undefined).toEqual({
      kind: 'install',
      phase: 'failed',
      percent: 0,
    })
    expect(closed).toEqual(['incompatible'])
  })
})

// Bun's WebView refuses a cdp() while another is pending; a refused screencast acknowledgement
// stopped the pane's frames after the first click.
test('a Bun view runs its CDP calls one at a time, in order', async () => {
  const order: string[] = []
  let pending = 0
  const view = {
    async cdp(method: string) {
      if (pending > 0) throw new Error('Invalid state: a cdp() is already pending')
      pending += 1
      order.push(`start ${method}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
      order.push(`end ${method}`)
      pending -= 1
      return method
    },
  } as unknown as BrowserWebView
  queueCdp(view)
  const results = await Promise.all([
    view.cdp('Page.screencastFrameAck'),
    view.cdp('Input.dispatchMouseEvent'),
  ])
  expect(results).toEqual(['Page.screencastFrameAck', 'Input.dispatchMouseEvent'])
  expect(order).toEqual([
    'start Page.screencastFrameAck',
    'end Page.screencastFrameAck',
    'start Input.dispatchMouseEvent',
    'end Input.dispatchMouseEvent',
  ])
})

test('a viewport fit sent while the lane is being prepared lands after preparation, not under it', async () => {
  const views: FakeWebView[] = []
  let releaseBlank: (() => void) | undefined
  const factory: BrowserWebViewFactory = (options) => {
    const view = new FakeWebView(options)
    const navigate = view.navigate.bind(view)
    // Preparation's first step waits until the test lets it go.
    view.navigate = async (url: string) => {
      if (url === 'about:blank' && !releaseBlank) {
        await new Promise<void>((resolve) => (releaseBlank = resolve))
        return
      }
      return navigate(url)
    }
    views.push(view)
    return view
  }
  const engine = createBunWebViewLaneEngine({ webViewFactory: factory })
  const browserLane = lane()
  const navigation = engine.navigate(browserLane, 'https://example.test/', {
    admitHop: admission,
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  const fit = engine.applyViewport?.(browserLane, {
    width: 429,
    height: 711,
    deviceScaleFactor: 2,
    mobile: false,
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  // Nothing reached the view before preparation finished.
  expect(views[0]?.cdpCalls).toEqual([])
  releaseBlank?.()
  await Promise.all([navigation, fit])
  const overrides = views[0]!.cdpCalls.filter(
    (call) => call.method === 'Emulation.setDeviceMetricsOverride'
  )
  // The last size applied is the pane's.
  expect(overrides.at(-1)?.params).toMatchObject({
    width: 429,
    height: 711,
    deviceScaleFactor: 2,
  })
})

describe('the lane profile root', () => {
  test("follows the shell's data directory: ADEA_DATA_DIR, else the platform default", () => {
    const saved = process.env.ADEA_DATA_DIR
    try {
      const iso = join(tmpdir(), 'adea-iso')
      process.env.ADEA_DATA_DIR = iso
      expect(browserLaneProfileDirectory({ profileDirectory: 'p1' })).toBe(
        join(iso, 'dev-runtime', 'browser', 'profiles', 'p1')
      )
      delete process.env.ADEA_DATA_DIR
      expect(browserLaneProfileDirectory({ profileDirectory: 'p1' })).toBe(
        join(desktopDataDir({ ...process.env }), 'dev-runtime', 'browser', 'profiles', 'p1')
      )
      // An explicit data directory still wins over both.
      expect(browserLaneProfileDirectory({ profileDirectory: 'p1' }, tmpdir())).toBe(
        join(tmpdir(), 'dev-runtime', 'browser', 'profiles', 'p1')
      )
    } finally {
      if (saved === undefined) delete process.env.ADEA_DATA_DIR
      else process.env.ADEA_DATA_DIR = saved
    }
  })
})

describe('idle lanes', () => {
  class ClosableWebView extends FakeWebView {
    closed = false
    die: (reason: string) => void = () => {}
    onGone(listener: (reason: string) => void): void {
      this.die = listener
    }
    override close(): void {
      this.closed = true
    }
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  const IDLE = 10 * 60_000

  function idleHarness() {
    const registry = createBrowserLaneRegistry()
    const views: ClosableWebView[] = []
    let clock = 1_000
    const timers: { run: () => void; ms: number; stopped: boolean }[] = []
    const restored: { laneId: string; url: string }[] = []
    const events: string[] = []
    const engine: ReturnType<typeof createBunWebViewLaneEngine> = createBunWebViewLaneEngine({
      webViewFactory: (options) => {
        const view = new ClosableWebView(options)
        views.push(view)
        return view
      },
      now: () => clock,
      laneLookup: (id) => {
        try {
          return registry.get(id)
        } catch {
          return undefined
        }
      },
      idleTimer: (run, ms) => {
        const timer = { run, ms, stopped: false }
        timers.push(timer)
        return () => {
          timer.stopped = true
        }
      },
      onIdleSuspend: (laneId) => {
        events.push(`suspend:${laneId}`)
        registry.markResting(laneId)
      },
      onIdleResume: (laneId) => {
        events.push(`resume:${laneId}`)
        registry.markAwake(laneId)
      },
      // The provider's gate in production; here the engine's own navigation with an admission.
      restoreNavigation: async (browserLane, url) => {
        restored.push({ laneId: browserLane.id, url })
        await engine.navigate(browserLane, url, { admitHop: admission })
      },
    })
    // Each lane in its own session, so each has its own profile.
    let sessions = 0
    const create = () =>
      registry.create({ scope, runtimeSessionId: `idle-session-${++sessions}`, kind: 'task_owned' })
    const open = async (url: string) => {
      const browserLane = create()
      registry.navigate(browserLane.id)
      await engine.navigate(browserLane, url, { admitHop: admission })
      registry.markReady(browserLane.id)
      return registry.get(browserLane.id)
    }
    /** The idle checks still running. */
    const running = () => timers.filter((timer) => !timer.stopped)
    const check = () => {
      for (const timer of running()) timer.run()
    }
    const advance = (ms: number) => {
      clock += ms
    }
    const stream = (browserLane: BrowserLaneRecord) => {
      const frames: DevStreamFrame[] = []
      const closes: string[] = []
      const session = {
        grant: {
          direction: 'read' as const,
          maxFrameBytes: 8 * 1024 * 1024,
          resource: { id: browserLane.id, generation: browserLane.generation },
        },
        send: (frame: DevStreamFrame) => frames.push(frame),
        close: (code: string) => {
          closes.push(code)
        },
        onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
        onClose: undefined as (() => void) | undefined,
      }
      const controls = () =>
        frames.flatMap((frame) => (frame.type === 'data' ? [decodeCbor(frame.bytes).value] : []))
      return { session, frames, controls, closes }
    }
    return { registry, engine, views, restored, events, open, running, check, advance, stream }
  }

  test("closes an unwatched browserLane's Chrome after ten idle minutes and keeps the browserLane suspended", async () => {
    const h = idleHarness()
    const browserLane = await h.open('https://example.test/docs')
    expect(h.running()).toHaveLength(1)
    expect(h.running()[0]!.ms).toBeLessThanOrEqual(60_000)

    h.advance(IDLE - 1)
    h.check()
    expect(h.views[0]!.closed).toBe(false)
    h.advance(1)
    h.check()
    expect(h.views[0]!.closed).toBe(true)
    expect(h.registry.get(browserLane.id)).toMatchObject({
      state: 'suspended',
      generation: browserLane.generation,
      automationOwner: 'agent',
    })
    // The resting browserLane still names the page it showed.
    expect(h.engine.targets(browserLane)[0]?.url).toBe('https://example.test/docs')
    // The last Chrome is gone, and so is the idle check.
    expect(h.running()).toHaveLength(0)
  })

  test('the next attach starts Chrome again and opens the page it showed, saying so meanwhile', async () => {
    const h = idleHarness()
    const browserLane = await h.open('https://example.test/docs')
    h.advance(IDLE)
    h.check()
    expect(h.views[0]!.closed).toBe(true)

    const watcher = h.stream(h.registry.get(browserLane.id))
    h.engine.attachStream(watcher.session)
    expect(watcher.controls()).toEqual([{ kind: 'opening' }])
    await tick()
    await tick()
    await tick()
    expect(h.views).toHaveLength(2)
    expect(h.restored).toEqual([{ laneId: browserLane.id, url: 'https://example.test/docs' }])
    expect(h.views[1]!.url).toBe('https://example.test/docs')
    expect(h.events).toEqual([`suspend:${browserLane.id}`, `resume:${browserLane.id}`])
    expect(h.registry.get(browserLane.id).state).toBe('ready')
    expect(watcher.controls()).toContainEqual({ kind: 'opened' })
    h.views[1]!.screencast([7, 8, 9])
    await tick()
    expect(watcher.frames.some((frame) => frame.type === 'video')).toBe(true)
    // Chrome runs again, so the idle check does too.
    expect(h.running()).toHaveLength(1)
  })

  test('a page that takes its Chrome down again as it reopens ends the stream, not a dead pane', async () => {
    const h = idleHarness()
    const browserLane = await h.open('https://example.test/heavy')
    h.views[0]!.die('the page crashed')
    const navigate = ClosableWebView.prototype.navigate
    ClosableWebView.prototype.navigate = async function (this: ClosableWebView, url: string) {
      await navigate.call(this, url)
      if (url.includes('heavy')) {
        this.die('the page crashed')
        throw new Error('the page crashed')
      }
    }
    const again = h.stream(h.registry.get(browserLane.id))
    h.engine.attachStream(again.session)
    for (let turn = 0; turn < 4; turn += 1) await tick()
    ClosableWebView.prototype.navigate = navigate
    expect(again.controls()).not.toContainEqual({ kind: 'opened' })
    // Nothing was downloaded, so the pane must not say a download failed.
    expect(again.controls()).toEqual([{ kind: 'opening' }])
    expect(again.closes).toEqual(['incompatible'])
  })

  test('a Chrome that dies ends the streams, and the next attach starts another on the same page', async () => {
    const h = idleHarness()
    const browserLane = await h.open('https://example.test/docs')
    const watcher = h.stream(browserLane)
    h.engine.attachStream(watcher.session)
    await tick()
    h.views[0]!.die('the browser process exited')
    expect(watcher.closes).toEqual(['incompatible'])
    expect(h.views[0]!.closed).toBe(true)
    expect(h.running()).toHaveLength(0)
    expect(h.registry.get(browserLane.id).state).toBe('suspended')

    const again = h.stream(h.registry.get(browserLane.id))
    h.engine.attachStream(again.session)
    for (let turn = 0; turn < 4; turn += 1) await tick()
    expect(again.controls()).toContainEqual({ kind: 'opened' })
    expect(h.views[1]!.url).toBe('https://example.test/docs')
    expect(h.registry.get(browserLane.id).state).toBe('ready')
    expect(again.closes).toEqual([])
  })

  test('a watched browserLane is never idle; its clock starts when the last pane leaves', async () => {
    const h = idleHarness()
    const browserLane = await h.open('https://example.test/')
    const watcher = h.stream(browserLane)
    h.engine.attachStream(watcher.session)
    await tick()
    h.advance(IDLE * 3)
    h.check()
    expect(h.views[0]!.closed).toBe(false)
    watcher.session.onClose?.()
    h.advance(IDLE - 1)
    h.check()
    expect(h.views[0]!.closed).toBe(false)
    h.advance(1)
    h.check()
    expect(h.views[0]!.closed).toBe(true)
  })

  test('an engine call keeps a browserLane awake', async () => {
    const h = idleHarness()
    const browserLane = await h.open('https://example.test/')
    h.advance(IDLE - 1)
    await h.engine.screenshot(browserLane, { format: 'png' })
    h.advance(IDLE - 1)
    h.check()
    expect(h.views[0]!.closed).toBe(false)
  })

  test('every Chrome exits once all lanes rest, and a navigation of its own wins over the old page', async () => {
    const h = idleHarness()
    const first = await h.open('https://one.test/')
    const second = await h.open('https://two.test/')
    h.advance(IDLE)
    h.check()
    expect(h.views.map((view) => view.closed)).toEqual([true, true])
    expect(h.running()).toHaveLength(0)

    h.registry.navigate(second.id)
    await h.engine.navigate(h.registry.get(second.id), 'https://three.test/', {
      admitHop: admission,
    })
    h.registry.markReady(second.id)
    expect(h.restored).toEqual([])
    expect(h.views[2]!.url).toBe('https://three.test/')
    expect(h.registry.get(second.id).state).toBe('ready')
    expect(h.registry.get(first.id).state).toBe('suspended')
  })

  test('closing a resting browserLane forgets it', async () => {
    const h = idleHarness()
    const browserLane = await h.open('https://example.test/')
    h.advance(IDLE)
    h.check()
    h.engine.close(h.registry.close(browserLane.id, browserLane.generation))
    expect(h.engine.targets(browserLane)[0]?.url).toBe('about:blank')
  })
})
