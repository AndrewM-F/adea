// Drives a lane's Chrome directly over `--remote-debugging-pipe` from the shell worker.
//
// Bun.WebView's Chrome backend only runs on a process's main thread, so the lane used to live in a
// child Bun process (webview-host.ts) and every frame crossed Chrome -> child -> worker. It also
// always passes `--disable-gpu`, which a later `--enable-gpu` cannot undo: Chromium checks each
// switch's presence, so the pair leaves the page with neither the GPU nor the SwiftShader
// fallback. Spawning Chrome here removes the child hop and lets the lane choose its own flags.
//
// The surface is the same `BrowserWebView` the engine already uses. Chrome reads commands from
// fd 3 and writes replies and events to fd 4, one JSON message per NUL-terminated record.
// Commands are not serialized: Bun.WebView allowed one pending `cdp()` at a time ("a cdp() is
// already pending"), which raced the engine's acks, inputs and Fetch continuations.
import { closeSync } from 'node:fs'

import type { BrowserWebView, BrowserWebViewFactory } from './engine'
import { hostLogWriter } from './host-log'

type FactoryOptions = Parameters<BrowserWebViewFactory>[0]

/**
 * The flags Bun.WebView 1.4 launches Chrome with (read from its process list), minus
 * `--disable-gpu`. `--user-data-dir` and `--remote-debugging-pipe` are added per launch. With
 * `--no-startup-window` there is no page until the lane creates its own target, as Bun's
 * `url: false` does.
 */
const LANE_CHROME_BASE_ARGV = [
  '--headless',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-ipc-flooding-protection',
  '--no-startup-window',
] as const

/**
 * GPU flags per platform. Headless Chrome forces SwiftShader unless it is given `--enable-gpu`;
 * with it, raster and WebGL use the real GPU through ANGLE (Metal on macOS, D3D11 on Windows).
 * Compositing stays software in headless, which is what the screencast copies from. Linux keeps
 * the SwiftShader default: a machine without a usable GPU there falls back to no WebGL at all
 * (measured on a GPU-less host: `--enable-gpu` turned WebGL and raster threads off).
 * `ADEA_BROWSER_GPU=0` keeps SwiftShader everywhere; `=1` asks for the GPU on Linux too.
 */
export function laneGpuArgv(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>> = {}
): string[] {
  const choice = env.ADEA_BROWSER_GPU
  if (choice === '0') return []
  const gpu = ['--enable-gpu', '--enable-gpu-rasterization']
  if (platform === 'darwin') return [...gpu, '--use-angle=metal']
  if (platform === 'win32') return [...gpu, '--use-angle=d3d11']
  return choice === '1' ? gpu : []
}

/** The full argv for one lane's Chrome: Bun parity flags, GPU, then the lane's own. */
export function laneChromeArgv(
  options: Readonly<{
    userDataDir: string
    argv?: readonly string[]
    platform?: NodeJS.Platform
    env?: Readonly<Record<string, string | undefined>>
  }>
): string[] {
  const platform = options.platform ?? process.platform
  return [
    `--user-data-dir=${options.userDataDir}`,
    '--remote-debugging-pipe',
    ...LANE_CHROME_BASE_ARGV,
    ...laneGpuArgv(platform, options.env ?? {}),
    ...(options.argv ?? []),
  ]
}

/**
 * The window frame around the page from the page's measured inner size after the window was set
 * to `width` x `height`: what to add so the page gets that size. Anything implausible (not a pair
 * of numbers, a negative or a 400 px or larger frame) is taken as no frame.
 */
export function windowFrameFrom(
  measured: unknown,
  width: number,
  height: number
): Readonly<{ width: number; height: number }> {
  const none = { width: 0, height: 0 }
  if (!Array.isArray(measured) || measured.length !== 2) return none
  const frameWidth = width - Number(measured[0])
  const frameHeight = height - Number(measured[1])
  if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight)) return none
  if (frameWidth < 0 || frameHeight < 0 || frameWidth >= 400 || frameHeight >= 400) return none
  return { width: frameWidth, height: frameHeight }
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  method: string
}

type CdpMessage = {
  id?: number
  method?: string
  params?: unknown
  result?: unknown
  error?: { message?: string; code?: number; data?: string }
  sessionId?: string
}

/**
 * Splits Chrome's NUL-terminated pipe records. NUL never occurs inside UTF-8 multibyte sequences,
 * so a record is decoded only once it is complete.
 */
export function createPipeRecordReader(onRecord: (text: string) => void) {
  const decoder = new TextDecoder()
  let parts: Uint8Array[] = []
  let partBytes = 0
  return (chunk: Uint8Array) => {
    let start = 0
    for (let index = chunk.indexOf(0); index !== -1; index = chunk.indexOf(0, start)) {
      const tail = chunk.subarray(start, index)
      let record: Uint8Array
      if (partBytes === 0) record = tail
      else {
        record = new Uint8Array(partBytes + tail.byteLength)
        let offset = 0
        for (const part of parts) {
          record.set(part, offset)
          offset += part.byteLength
        }
        record.set(tail, offset)
        parts = []
        partBytes = 0
      }
      onRecord(decoder.decode(record))
      start = index + 1
    }
    if (start < chunk.byteLength) {
      // The chunk's buffer may be reused by the reader: keep a copy.
      const rest = chunk.slice(start)
      parts.push(rest)
      partBytes += rest.byteLength
    }
  }
}

/** A small CDP client over any record transport: ids, replies, and events by session. */
export function createCdpConnection(write: (text: string) => void) {
  const pending = new Map<number, Pending>()
  const listeners = new Map<string, Set<(params: unknown, sessionId?: string) => void>>()
  let nextId = 1
  let closedReason: string | undefined

  return {
    send<T = unknown>(
      method: string,
      params: Record<string, unknown> | undefined,
      sessionId?: string
    ): Promise<T> {
      if (closedReason) return Promise.reject(new Error(closedReason))
      const id = nextId++
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
          method,
        })
        try {
          write(
            JSON.stringify({
              id,
              method,
              ...(params ? { params } : {}),
              ...(sessionId ? { sessionId } : {}),
            })
          )
        } catch (error) {
          pending.delete(id)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    },
    on(method: string, listener: (params: unknown, sessionId?: string) => void): () => void {
      const set = listeners.get(method) ?? new Set()
      set.add(listener)
      listeners.set(method, set)
      return () => set.delete(listener)
    },
    receive(text: string): void {
      let message: CdpMessage
      try {
        message = JSON.parse(text) as CdpMessage
      } catch {
        return
      }
      if (typeof message.id === 'number') {
        const call = pending.get(message.id)
        if (!call) return
        pending.delete(message.id)
        if (message.error)
          call.reject(
            Object.assign(new Error(message.error.message ?? `${call.method} failed`), {
              cdpCode: message.error.code,
            })
          )
        else call.resolve(message.result ?? {})
        return
      }
      if (typeof message.method !== 'string') return
      for (const listener of listeners.get(message.method) ?? [])
        try {
          listener(message.params ?? {}, message.sessionId)
        } catch {
          // A listener's failure is its own; the pipe keeps reading.
        }
    },
    close(reason: string): void {
      if (closedReason) return
      closedReason = reason
      for (const call of pending.values()) call.reject(new Error(reason))
      pending.clear()
    },
    get closed(): boolean {
      return closedReason !== undefined
    },
  }
}

/** The parts of a CDP `Page.Frame` the view reads. `url` never carries the fragment. */
type MainFrame = Readonly<{
  id?: string
  parentId?: string
  loaderId?: string
  url?: string
  urlFragment?: string
  unreachableUrl?: string
}>

/** Key definitions for the named keys the engine presses (DOM `key` -> CDP key event fields). */
export const NAMED_KEY_DEFINITIONS: Readonly<
  Record<string, Readonly<{ code: string; keyCode: number; text?: string }>>
> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
}

/** The windows virtual key code a printable character's key event carries. */
export function printableKeyCode(key: string): number {
  if (/^[a-z]$/i.test(key)) return key.toUpperCase().charCodeAt(0)
  if (/^[0-9]$/.test(key)) return key.charCodeAt(0)
  return 0
}

const NAVIGATION_SETTLE_MS = 30_000
const CLOSE_GRACE_MS = 2_000

export type PipeSpawn = (
  argv: readonly string[],
  options: Readonly<{
    logPath?: string
    onExit: (code: number | null, signal: string | null) => void
  }>
) => Readonly<{
  write: (text: string) => void
  /** Called once with the record reader the spawn feeds Chrome's output into. */
  read: (onChunk: (chunk: Uint8Array) => void) => void
  kill: () => void
}>

async function pipeStderr(stream: ReadableStream<Uint8Array>, write: (chunk: string) => void) {
  const decoder = new TextDecoder()
  try {
    for await (const chunk of stream) write(decoder.decode(chunk, { stream: true }))
  } catch {
    // Chrome is gone.
  }
}

/**
 * This host cannot hand Chrome its debugging pipe (fds 3 and 4). The engine's factory takes it as
 * the cue to run lanes on Bun.WebView instead.
 */
export class PipeUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PipeUnsupportedError'
  }
}

/** The errors a spawn or a pipe open raises when the browser's fds 3 and 4 cannot be handed over. */
const PIPE_HANDOVER_CODES = ['EBADF', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'] as const

/**
 * The error as a `PipeUnsupportedError` when it means the pipe cannot be handed over (Bun's
 * Windows spawn reports `EBADF: bad file descriptor, open` for fds 3 and 4), else undefined.
 */
export function pipeHandoverError(error: unknown): PipeUnsupportedError | undefined {
  if (error instanceof PipeUnsupportedError) return error
  if (!(error instanceof Error)) return undefined
  const code = (error as { code?: unknown }).code
  const handover = PIPE_HANDOVER_CODES.some(
    (known) => code === known || error.message.startsWith(`${known}:`)
  )
  return handover ? new PipeUnsupportedError(error.message) : undefined
}

/**
 * The variables Chromium launchers read the person's own flags from (Arch's
 * `CHROMIUM_USER_FLAGS`, Debian's `CHROMIUM_FLAGS`, Google's `CHROME_USER_FLAGS`, and others).
 * The resolver prefers the real binary, but a launcher named by `ADEA_BROWSER_PATH` would still
 * read them, so a lane's browser never inherits them.
 */
const LAUNCHER_FLAG_VARIABLES = [
  'CHROMIUM_FLAGS',
  'CHROMIUM_USER_FLAGS',
  'CHROME_FLAGS',
  'CHROME_USER_FLAGS',
  'GOOGLE_CHROME_FLAGS',
  'BRAVE_FLAGS',
] as const

/** The environment a lane's browser runs with: the shell's, without launcher flag variables. */
export function laneBrowserEnvironment(
  env: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [name, value] of Object.entries(env))
    if (value !== undefined && !(LAUNCHER_FLAG_VARIABLES as readonly string[]).includes(name))
      clean[name] = value
  return clean
}

function closePipe(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // Already closed.
  }
}

/** The production spawn: Chrome with fds 3 (its input) and 4 (its output) as pipes. */
const bunPipeSpawn: PipeSpawn = (argv, options) => {
  const [executable, ...args] = argv
  if (!executable) throw new Error('no browser executable')
  let child: { stdio: unknown[]; stderr: unknown; exited: Promise<unknown>; kill: () => void }
  try {
    child = Bun.spawn([executable, ...args], {
      stdio: ['ignore', 'ignore', options.logPath ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: laneBrowserEnvironment(process.env),
      onExit: (_process: unknown, code: number | null, signal: number | string | null) =>
        options.onExit(code, signal === null ? null : String(signal)),
    } as unknown as Parameters<typeof Bun.spawn>[1]) as unknown as typeof child
  } catch (error) {
    // Windows is where a spawn refuses the extra pipes; elsewhere a failed spawn is the browser's.
    if (process.platform === 'win32')
      throw new PipeUnsupportedError(error instanceof Error ? error.message : String(error))
    throw error
  }
  const stop = () => {
    try {
      child.kill()
    } catch {
      // Already gone.
    }
  }
  const input = child.stdio[3]
  const output = child.stdio[4]
  if (typeof input !== 'number' || typeof output !== 'number') {
    stop()
    throw new PipeUnsupportedError('this host cannot open a debugging pipe to the browser')
  }
  let sink: ReturnType<ReturnType<typeof Bun.file>['writer']>
  try {
    sink = Bun.file(input).writer()
  } catch (error) {
    // The browser is running without its pipe: stop it, and say why when the fds are the cause.
    stop()
    throw pipeHandoverError(error) ?? error
  }
  // Bun hands both pipes over: nothing else closes them once the browser is gone.
  void child.exited
    .then(() => sink.end())
    .catch(() => undefined)
    .then(() => closePipe(input))
  if (options.logPath && child.stderr instanceof ReadableStream)
    void pipeStderr(child.stderr, hostLogWriter(options.logPath))
  return {
    write(text) {
      sink.write(text)
      sink.write('\0')
      void sink.flush()
    },
    read(onChunk) {
      void (async () => {
        try {
          for await (const chunk of Bun.file(output).stream()) onChunk(chunk)
        } catch (error) {
          // The pipe closed with the browser. One that never opened leaves the browser deaf, so
          // it is stopped, and its exit before a first record reports the pipe as unusable.
          if (pipeHandoverError(error)) stop()
        } finally {
          closePipe(output)
        }
      })()
    },
    kill: stop,
  }
}

type PipeWebViewDeps = Readonly<{
  spawn?: PipeSpawn
  logPath?: string
  /**
   * The browser exited before it sent a single record: on a host that spawned it without the
   * pipe (Windows, where fd inheritance is unproven) that is the pipe failing, not the page.
   */
  onExitBeforeFirstRecord?: () => void
  platform?: NodeJS.Platform
  env?: Readonly<Record<string, string | undefined>>
}>

/** A `BrowserWebView` over a Chrome this process spawned and drives through its debugging pipe. */
export function createPipeWebView(
  options: FactoryOptions,
  deps: PipeWebViewDeps = {}
): BrowserWebView {
  const backend = options.backend as FactoryOptions['backend'] & {
    path?: string
  }
  const executable = backend.path
  const log = deps.logPath ? hostLogWriter(deps.logPath) : undefined
  let exited = false
  const argv = laneChromeArgv({
    userDataDir: options.dataStore.directory,
    ...(backend.argv ? { argv: backend.argv } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    env: deps.env ?? process.env,
  })
  let browserProcess: ReturnType<PipeSpawn> | undefined
  const connection = createCdpConnection((text) => {
    if (!browserProcess) throw new Error('the browser process is not running')
    browserProcess.write(text)
  })
  let heard = false
  try {
    if (!executable) throw new Error('no browser executable was resolved for this lane')
    browserProcess = (deps.spawn ?? bunPipeSpawn)([executable, ...argv], {
      ...(deps.logPath ? { logPath: deps.logPath } : {}),
      onExit: (code, signal) => {
        exited = true
        if (!connection.closed)
          log?.(`browser exited (code ${code ?? 'none'}, signal ${signal ?? 'none'})`)
        if (!heard) deps.onExitBeforeFirstRecord?.()
        const closing = connection.closed
        connection.close('the browser process exited')
        if (!closing) gone('the browser process exited')
      },
    })
    browserProcess.read(
      createPipeRecordReader((text) => {
        heard = true
        connection.receive(text)
      })
    )
  } catch (error) {
    browserProcess?.kill()
    // The engine's factory falls back to Bun.WebView on this one; it is not a lane failure.
    const unsupported = pipeHandoverError(error)
    if (unsupported) throw unsupported
    const reason = error instanceof Error ? error.message : String(error)
    log?.(`browser could not start: ${reason}`)
    connection.close(`the browser process could not start: ${reason}`)
  }

  let url = 'about:blank'
  let title = ''
  const goneListeners = new Set<(reason: string) => void>()
  /** The browser or its page died: nothing waited for will come, and the engine is told. */
  const gone = (reason: string) => {
    failWaits(reason)
    for (const listener of goneListeners) listener(reason)
  }
  const failWaits = (reason: string) => {
    const error = new Error(reason)
    for (const waiter of loadWaiters) waiter.fail(error)
    for (const waiter of commitWaiters) waiter.fail(error)
  }
  let width = options.width
  let height = options.height
  let targetId: string | undefined
  let sessionId: string | undefined
  let mainFrameId: string | undefined
  // Lifecycle "load" by loader id, kept briefly: it can arrive before Page.navigate's reply.
  const loaded = new Set<string>()
  let mainLoaderId: string | undefined
  // More than one may wait on a document: a stopped reload takes the next one for its own.
  const loadWaiters = new Set<{
    loaderId: string
    done: () => void
    fail: (error: Error) => void
  }>()
  /** Told of each document the main frame commits; a reload waits on the next one. */
  const commitWaiters = new Set<{
    done: (frame: MainFrame) => void
    fail: (error: Error) => void
  }>()
  const listeners = new Map<string, Set<(event: { data: unknown }) => void>>()

  // Whether an event came from this view's page session. Until the attach reply names the session
  // there is none: browser-level events (no session id) arrive in that window too, and
  // `undefined === undefined` must never read as "from the page".
  const fromPage = (from: string | undefined): boolean =>
    sessionId !== undefined && from === sessionId
  const sessionEvent = (method: string, params: unknown, from?: string) => {
    if (!fromPage(from)) return
    for (const listener of listeners.get(method) ?? []) listener({ data: params })
  }
  const subscribed = new Set<string>()
  const subscribe = (method: string) => {
    if (subscribed.has(method)) return
    subscribed.add(method)
    connection.on(method, (params, from) => sessionEvent(method, params, from))
  }

  // Cross-site frames run out of process, each as a target of its own. Once the engine asks for
  // them (Target.setAutoAttach), each attached frame is a child session: its events go to the
  // frame listeners, and `frames.cdp` talks to it. A nested frame attaches through its parent.
  const frameSessions = new Set<string>()
  const frameListeners = new Map<
    string,
    Set<(event: { data: unknown; sessionId: string }) => void>
  >()
  const frameSubscribed = new Set<string>()
  const frameEvent = (method: string, params: unknown, from?: string) => {
    if (from === undefined || !frameSessions.has(from)) return
    for (const listener of frameListeners.get(method) ?? [])
      listener({ data: params, sessionId: from })
  }
  const subscribeFrames = (method: string) => {
    if (frameSubscribed.has(method)) return
    frameSubscribed.add(method)
    connection.on(method, (params, from) => frameEvent(method, params, from))
  }
  // Registered before any listener of the engine's, so a child session is known by the time the
  // engine hears of it.
  connection.on('Target.attachedToTarget', (params, from) => {
    // Only a child of the page, or of one of its frames. The page's own attach comes from the
    // browser session (no id) before the reply sets `sessionId`; taking it as a frame made every
    // page event reach the frame handlers too, and a paused request was continued twice.
    if (from === undefined || (!fromPage(from) && !frameSessions.has(from))) return
    // Every auto-attached target (a frame, a worker) waits for the engine to let it run.
    const record = params as { sessionId?: unknown }
    if (typeof record.sessionId === 'string' && record.sessionId !== sessionId)
      frameSessions.add(record.sessionId)
  })
  connection.on('Target.detachedFromTarget', (params) => {
    const record = params as { sessionId?: unknown }
    if (typeof record.sessionId === 'string') frameSessions.delete(record.sessionId)
  })

  // A window the page opened: nothing shows it, it loads outside the lane's gate, and it takes the
  // visible place from the page, which then stops drawing. The engine follows its link in the page.
  connection.on('Target.attachedToTarget', (params, from) => {
    const {
      sessionId: opened,
      targetInfo: info,
      waitingForDebugger,
    } = params as {
      sessionId?: string
      targetInfo?: { targetId?: string; type?: string }
      waitingForDebugger?: boolean
    }
    if (from !== undefined || targetId === undefined || info?.targetId === targetId) return
    const quietly = (method: string, call?: Record<string, unknown>, session?: string) =>
      connection.send(method, call, session).catch(() => undefined)
    // The lane has this browser to itself, so any page that starts later came from its page. One
    // opened with a middle or Ctrl click names no opener.
    const ours = info?.type === 'page' && waitingForDebugger === true
    // Its first request is held for good, or a link that works once would be used up (the headless
    // shell never sends it; full Chrome sometimes has already). It must run to close, or a page
    // that shares its process hangs.
    if (ours) void quietly('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, opened)
    void quietly('Runtime.runIfWaitingForDebugger', undefined, opened)
    if (ours) void quietly('Target.closeTarget', { targetId: info.targetId })
  })
  connection.on('Target.targetCrashed', (params) => {
    if ((params as { targetId?: string }).targetId === targetId) gone('the page crashed')
  })
  connection.on('Target.targetInfoChanged', (params) => {
    const info = (
      params as {
        targetInfo?: { targetId?: string; url?: string; title?: string }
      }
    ).targetInfo
    if (!info || info.targetId !== targetId) return
    if (typeof info.url === 'string') url = info.url
    if (typeof info.title === 'string') title = info.title
  })
  connection.on('Page.frameNavigated', (params, from) => {
    if (!fromPage(from)) return
    const frame = (params as { frame?: MainFrame }).frame
    if (!frame || frame.parentId) return
    if (typeof frame.id === 'string') mainFrameId = frame.id
    if (typeof frame.url === 'string') url = `${frame.url}${frame.urlFragment ?? ''}`
    // Another document took the main frame's place (a page that redirects itself before its load):
    // the one before it will never report its load.
    if (typeof frame.loaderId === 'string' && frame.loaderId !== mainLoaderId) {
      if (mainLoaderId) finishLoad(mainLoaderId)
      mainLoaderId = frame.loaderId
    }
    for (const waiter of commitWaiters) waiter.done(frame)
  })
  connection.on('Page.navigatedWithinDocument', (params, from) => {
    if (!fromPage(from)) return
    const record = params as { frameId?: string; url?: string }
    if (record.frameId === mainFrameId && typeof record.url === 'string') url = record.url
  })
  connection.on('Page.lifecycleEvent', (params, from) => {
    if (!fromPage(from)) return
    const record = params as {
      name?: string
      loaderId?: string
      frameId?: string
    }
    if (record.name !== 'load' || typeof record.loaderId !== 'string') return
    finishLoad(record.loaderId)
  })

  const ready = (async () => {
    await connection.send('Target.setDiscoverTargets', { discover: true })
    const created = await connection.send<{ targetId: string }>('Target.createTarget', {
      url: 'about:blank',
      width,
      height,
    })
    targetId = created.targetId
    const attached = await connection.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    })
    sessionId = attached.sessionId
    frameSessions.delete(sessionId)
    // Attaches each window the page opens, so it can be closed before it loads anything.
    await connection
      .send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'page' }],
      })
      .catch(() => undefined)
    await connection.send('Page.enable', undefined, sessionId)
    await connection.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId)
  })()
  ready.catch(() => undefined)

  const page = <T = unknown>(method: string, params?: Record<string, unknown>) =>
    ready.then(() => connection.send<T>(method, params, sessionId))

  const finishLoad = (loaderId: string) => {
    for (const waiter of loadWaiters) if (waiter.loaderId === loaderId) waiter.done()
    loaded.add(loaderId)
    if (loaded.size > 32) loaded.delete(loaded.values().next().value as string)
  }

  const waitForLoad = (loaderId: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (loaded.has(loaderId)) {
        resolve()
        return
      }
      const settled = () => {
        clearTimeout(timer)
        loadWaiters.delete(waiter)
      }
      const done = () => {
        settled()
        resolve()
      }
      // A page whose load never ends (a hanging subresource) still committed: stop waiting.
      const timer = setTimeout(done, NAVIGATION_SETTLE_MS)
      const waiter = {
        loaderId,
        done,
        fail: (error: Error) => {
          settled()
          reject(error)
        },
      }
      loadWaiters.add(waiter)
    })

  /** The next document the main frame commits. */
  const nextCommit = (): Promise<MainFrame> =>
    new Promise((resolve, reject) => {
      const waiter = {
        done: (frame: MainFrame) => {
          commitWaiters.delete(waiter)
          resolve(frame)
        },
        fail: (error: Error) => {
          commitWaiters.delete(waiter)
          reject(error)
        },
      }
      commitWaiters.add(waiter)
    })

  /** The document's own title: the target's title event can trail the load, or never come. */
  const readTitle = async () => {
    const named = await page<{ result?: { value?: unknown } }>('Runtime.evaluate', {
      expression: 'document.title',
      returnByValue: true,
    }).catch(() => ({ result: undefined }))
    if (typeof named.result?.value === 'string') title = named.result.value
  }

  const mouse = (params: Record<string, unknown>) => page('Input.dispatchMouseEvent', params)
  const key = async (name: string) => {
    const named = NAMED_KEY_DEFINITIONS[name]
    const definition = named ?? {
      code: '',
      keyCode: printableKeyCode(name),
      text: name,
    }
    const text = definition.text
    await page('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      key: name,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
      ...(text ? { text, unmodifiedText: text } : {}),
    })
    await page('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: name,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
    })
  }

  /**
   * Full headless Chrome keeps a window frame around the page; the headless shell does not. The
   * lane's size is the page's, so the frame is measured once, on the first resize, and added to
   * every resize after it. It is measured only then because it can be: once the engine sets an
   * emulated viewport, `innerWidth` reports that and not the window, and a frame measured
   * against it came out as the last size change (a 640x400 lane resized to 800x500 got a
   * 960x600 window), so the window and the emulated viewport disagreed and frames came in
   * another shape than the lane.
   */
  let windowFrame: Readonly<{ width: number; height: number }> | undefined
  const measureWindowFrame = async (
    expectedWidth: number,
    expectedHeight: number
  ): Promise<Readonly<{ width: number; height: number }>> => {
    const inner = await page<{ result?: { value?: unknown } }>('Runtime.evaluate', {
      expression: '[innerWidth, innerHeight]',
      returnByValue: true,
    }).catch(() => ({ result: undefined }))
    return windowFrameFrom(inner.result?.value, expectedWidth, expectedHeight)
  }

  const view: BrowserWebView = {
    get url() {
      return url
    },
    get title() {
      return title
    },
    async navigate(next) {
      const result = await page<{ loaderId?: string; errorText?: string }>('Page.navigate', {
        url: next,
      })
      if (result.errorText) throw new Error(result.errorText)
      if (result.loaderId) await waitForLoad(result.loaderId)
      if (!url || url === 'about:blank') url = next
      await readTitle()
    },
    async reload() {
      const commit = nextCommit()
      commit.catch(() => undefined)
      await page('Page.reload')
      const frame = await commit
      if (frame.unreachableUrl) throw new Error('net::ERR_FAILED')
      if (frame.loaderId) await waitForLoad(frame.loaderId)
      await readTitle()
    },
    async evaluate<T = unknown>(script: string): Promise<T> {
      const result = await page<{
        result?: { value?: unknown }
        exceptionDetails?: {
          text?: string
          exception?: { description?: string }
        }
      }>('Runtime.evaluate', {
        expression: script,
        returnByValue: true,
        awaitPromise: true,
      })
      if (result.exceptionDetails)
        throw new Error(
          result.exceptionDetails.exception?.description ??
            result.exceptionDetails.text ??
            'evaluation failed'
        )
      return result.result?.value as T
    },
    async screenshot(input) {
      const shot = await page<{ data: string }>('Page.captureScreenshot', {
        format: input.format,
        ...(input.quality === undefined ? {} : { quality: input.quality }),
      })
      return Buffer.from(shot.data, 'base64')
    },
    cdp<T = unknown>(method: string, params?: Record<string, unknown>) {
      return page<T>(method, params)
    },
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
      subscribe(type)
    },
    onGone(listener) {
      goneListeners.add(listener)
    },
    frames: {
      cdp<T = unknown>(frameSession: string, method: string, params?: Record<string, unknown>) {
        if (!frameSessions.has(frameSession))
          return Promise.reject(new Error('the frame session is not attached'))
        return connection.send<T>(method, params, frameSession)
      },
      addEventListener(type, listener) {
        const set = frameListeners.get(type) ?? new Set()
        set.add(listener)
        frameListeners.set(type, set)
        subscribeFrames(type)
      },
    },
    windows: {
      async gateDocuments(listener) {
        await ready
        connection.on('Fetch.requestPaused', (params, from) => {
          if (from !== undefined) return
          const record = params as { requestId?: unknown; frameId?: unknown }
          // A top frame's id is its target's: this is the lane's own page, gated in its session.
          if (record.frameId === targetId)
            connection
              .send('Fetch.continueRequest', { requestId: record.requestId })
              .catch(() => undefined)
          else listener({ data: params })
        })
        await connection.send('Fetch.enable', {
          patterns: [{ requestStage: 'Request', resourceType: 'Document' }],
        })
      },
      cdp<T = unknown>(method: string, params?: Record<string, unknown>) {
        return ready.then(() => connection.send<T>(method, params))
      },
      addEventListener(type, listener) {
        connection.on(type, (params, from) => {
          if (from === undefined) listener({ data: params })
        })
      },
    },
    async resize(nextWidth, nextHeight) {
      await ready
      const window = await connection.send<{ windowId: number }>('Browser.getWindowForTarget', {
        targetId,
      })
      const setBounds = (boundsWidth: number, boundsHeight: number) =>
        connection.send('Browser.setWindowBounds', {
          windowId: window.windowId,
          bounds: {
            width: boundsWidth,
            height: boundsHeight,
            windowState: 'normal',
          },
        })
      if (windowFrame) {
        await setBounds(nextWidth + windowFrame.width, nextHeight + windowFrame.height)
      } else {
        await setBounds(nextWidth, nextHeight)
        windowFrame = await measureWindowFrame(nextWidth, nextHeight)
        if (windowFrame.width !== 0 || windowFrame.height !== 0)
          await setBounds(nextWidth + windowFrame.width, nextHeight + windowFrame.height)
      }
      width = nextWidth
      height = nextHeight
    },
    async click(x, y) {
      await mouse({ type: 'mouseMoved', x, y })
      await mouse({
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      })
      await mouse({
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      })
    },
    async type(text) {
      for (const character of text) {
        if (character === '\n') {
          await key('Enter')
          continue
        }
        await key(character)
      }
    },
    press: key,
    async scroll(dx, dy) {
      await mouse({
        type: 'mouseWheel',
        x: Math.floor(width / 2),
        y: Math.floor(height / 2),
        deltaX: dx,
        deltaY: dy,
      })
    },
    close() {
      if (connection.closed) return
      void connection.send('Browser.close', undefined).catch(() => undefined)
      connection.close('the browser view was closed')
      failWaits('the browser view was closed')
      const running = browserProcess
      if (running && !exited) setTimeout(() => running.kill(), CLOSE_GRACE_MS).unref?.()
    },
  }
  return view
}
