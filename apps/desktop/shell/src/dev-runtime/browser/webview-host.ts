// Runs a lane's `Bun.WebView` in a child process.
//
// Bun only allows the Chrome backend on a process's main thread, and the desktop shell runs in a
// worker: constructing the view there throws `ERR_INVALID_STATE` before Chrome starts, so every
// browser lane failed. The child is this same Bun binary running the small host below on its main
// thread; the engine talks to it over Bun's IPC channel through the same `BrowserWebView` surface.
import type { BrowserWebView, BrowserWebViewFactory } from './engine'
import { hostLogWriter } from './host-log'

type FactoryOptions = Parameters<BrowserWebViewFactory>[0]

type HostReply =
  | { id: number; ok: true; value: unknown; url: string; title: string }
  | { id: number; ok: false; message: string; code?: string; url: string; title: string }
  | { event: string; data: unknown; url: string; title: string }
  | { console: unknown[] }

/** The child's whole program. Plain JavaScript: it is passed to `bun -e`. */
const WEBVIEW_HOST_SCRIPT = `
let view
const state = () => ({ url: view ? view.url : 'about:blank', title: view ? view.title : '' })
const plain = (value) => {
  if (value === undefined || value === null) return value
  if (value instanceof Uint8Array) return value
  try { return JSON.parse(JSON.stringify(value)) } catch { return undefined }
}
process.on('message', async (message) => {
  try {
    if (message.op === 'create') {
      const backend = message.options.backend
      view = new Bun.WebView({
        ...message.options,
        // Chrome's crash reports land on its stderr, which this host's own stderr is kept in.
        backend: backend && typeof backend === 'object' ? { ...backend, stderr: 'inherit' } : backend,
        console: (...args) => process.send({ console: args.map((arg) => plain(arg)) }),
      })
      process.send({ id: message.id, ok: true, value: undefined, ...state() })
    } else if (message.op === 'listen') {
      view.addEventListener(message.type, (event) =>
        process.send({ event: message.type, data: plain(event.data), ...state() })
      )
      process.send({ id: message.id, ok: true, value: undefined, ...state() })
    } else if (message.op === 'close') {
      try { view && view.close() } catch {}
      process.exit(0)
    } else {
      const value = await view[message.method](...message.args)
      process.send({ id: message.id, ok: true, value: plain(value), ...state() })
    }
  } catch (error) {
    process.send({
      id: message.id,
      ok: false,
      message: String((error && error.message) || error),
      code: error && typeof error.code === 'string' ? error.code : undefined,
      ...state(),
    })
  }
})
process.on('disconnect', () => {
  try { view && view.close() } catch {}
  process.exit(0)
})
`

const CALLS = [
  'navigate',
  'reload',
  'evaluate',
  'screenshot',
  'cdp',
  'resize',
  'click',
  'type',
  'press',
  'scroll',
] as const

async function pipeToLog(stream: ReadableStream<Uint8Array>, write: (chunk: string) => void) {
  const decoder = new TextDecoder()
  try {
    for await (const chunk of stream) write(decoder.decode(chunk, { stream: true }))
  } catch {
    // The child is gone.
  }
}

/** A `BrowserWebView` whose `Bun.WebView` lives on a child process's main thread. */
export function createSubprocessWebView(
  options: FactoryOptions,
  executable: string = process.execPath,
  /** Where the child's stderr (and Chrome's) is appended; discarded without one. */
  logPath?: string
): BrowserWebView {
  const { console: report, ...creation } = options
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (e: Error) => void }
  >()
  const listeners = new Map<string, ((event: { data: unknown }) => void)[]>()
  let url = 'about:blank'
  let title = ''
  let nextId = 1
  let closed = false
  const goneListeners = new Set<(reason: string) => void>()

  const fail = (reason: string) => {
    closed = true
    for (const call of pending.values()) call.reject(new Error(reason))
    pending.clear()
  }

  const child = Bun.spawn([executable, '-e', WEBVIEW_HOST_SCRIPT], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: logPath ? 'pipe' : 'ignore',
    serialization: 'advanced',
    ipc(message: HostReply) {
      if ('console' in message) {
        const [type, ...args] = message.console
        report(typeof type === 'string' ? type : 'log', ...args)
        return
      }
      url = message.url
      title = message.title
      if ('event' in message) {
        for (const listener of listeners.get(message.event) ?? []) listener({ data: message.data })
        return
      }
      const call = pending.get(message.id)
      if (!call) return
      pending.delete(message.id)
      if (message.ok) call.resolve(message.value)
      else
        call.reject(
          Object.assign(new Error(message.message), message.code ? { code: message.code } : {})
        )
    },
    onExit(_process, exitCode, signal) {
      if (logPath && !closed)
        hostLogWriter(logPath)(
          `browser host exited (code ${exitCode ?? 'none'}, signal ${signal ?? 'none'})`
        )
      const closing = closed
      fail('the browser process exited')
      if (!closing) for (const listener of goneListeners) listener('the browser process exited')
    },
  })
  if (logPath && child.stderr instanceof ReadableStream)
    void pipeToLog(child.stderr, hostLogWriter(logPath))

  const send = <T>(message: Record<string, unknown>): Promise<T> => {
    if (closed) return Promise.reject(new Error('the browser process exited'))
    const id = nextId++
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      try {
        child.send({ id, ...message })
      } catch (error) {
        pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  // Calls queue behind creation on the channel, so a failed creation fails the first call.
  const created = send<void>({ op: 'create', options: creation })
  created.catch(() => undefined)
  const call = <T>(method: (typeof CALLS)[number], args: unknown[]) =>
    created.then(() => send<T>({ op: 'call', method, args }))

  const view = {
    get url() {
      return url
    },
    get title() {
      return title
    },
    addEventListener(type: string, listener: (event: { data: unknown }) => void) {
      const known = listeners.get(type)
      if (known) {
        known.push(listener)
        return
      }
      listeners.set(type, [listener])
      created.then(() => send({ op: 'listen', type })).catch(() => undefined)
    },
    onGone(listener: (reason: string) => void) {
      goneListeners.add(listener)
    },
    close() {
      if (closed) return
      try {
        child.send({ op: 'close' })
      } catch {
        // The child is already gone.
      }
      fail('the browser view was closed')
      setTimeout(() => child.kill(), 2000).unref?.()
    },
    ...Object.fromEntries(
      CALLS.map((method) => [
        method,
        async (...args: unknown[]) => {
          const value = await call<unknown>(method, args)
          return method === 'screenshot' && value instanceof Uint8Array
            ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            : value
        },
      ])
    ),
  }
  return queueCdp(view as unknown as BrowserWebView)
}

/**
 * Bun's WebView runs one `cdp()` at a time and refuses another while one is pending ("a cdp() is
 * already pending"). A screencast acknowledgement refused that way left Chrome waiting for it, so
 * the pane's frames stopped after the first click or scroll even though the page went on (measured
 * on macOS). The engine sends input, acks and metrics without waiting on each reply, so a Bun view's
 * CDP calls are queued here, in order. The other calls stay concurrent: a navigation must let the
 * engine continue its paused request meanwhile. The pipe client (chrome-pipe.ts) has no such limit
 * and is not queued.
 */
export function queueCdp(view: BrowserWebView): BrowserWebView {
  const call = view.cdp.bind(view)
  let last: Promise<unknown> = Promise.resolve()
  // The view type is read-only; this is the one place that wraps its method.
  ;(view as { cdp: BrowserWebView['cdp'] }).cdp = <T = unknown>(
    method: string,
    params?: Record<string, unknown>
  ) => {
    const next = last.then(() => call<T>(method, params))
    last = next.catch(() => undefined)
    return next
  }
  return view
}
