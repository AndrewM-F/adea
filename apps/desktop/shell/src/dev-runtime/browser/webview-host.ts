// Runs a lane's `Bun.WebView` in a child process.
//
// Bun only allows the Chrome backend on a process's main thread, and the desktop shell runs in a
// worker: constructing the view there throws `ERR_INVALID_STATE` before Chrome starts, so every
// browser lane failed. The child is this same Bun binary running the small host below on its main
// thread; the engine talks to it over Bun's IPC channel through the same `BrowserWebView` surface.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

import type { BrowserWebView, BrowserWebViewFactory } from './engine'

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
  'evaluate',
  'screenshot',
  'cdp',
  'resize',
  'click',
  'type',
  'press',
  'scroll',
] as const

/** Past this size the host log moves to `.1` (replacing the older one) before the next line. */
const HOST_LOG_ROTATE_BYTES = 1024 * 1024
const HOST_LOG_LINE_MAX = 2000

/**
 * Appends the host's stderr to `path`, owner-only and rotated once. A packaged app discards its
 * children's stderr, so a Chrome that would not start or crashed left no trace at all.
 */
export function hostLogWriter(path: string): (chunk: string) => void {
  return (chunk) => {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      try {
        if (statSync(path).size > HOST_LOG_ROTATE_BYTES) renameSync(path, `${path}.1`)
      } catch {
        // No log yet.
      }
      const at = new Date().toISOString()
      const lines = chunk
        .split(/\r?\n/u)
        .filter((line) => line.trim().length > 0)
        .map((line) => `${at} ${line.slice(0, HOST_LOG_LINE_MAX)}\n`)
      if (lines.length > 0) appendFileSync(path, lines.join(''), { mode: 0o600 })
    } catch {
      // Best effort: a log that cannot be written must not take the lane down.
    }
  }
}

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
      fail('the browser process exited')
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
  return view as unknown as BrowserWebView
}
