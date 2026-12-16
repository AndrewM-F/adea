// One Adea window per user on Linux.
//
// macOS opens a running app instead of starting it again; Linux has nothing like that. A second
// launch there (the Setup installer opens Adea when it finishes, then the person opens it from the
// menu) starts a second shell on the same CEF profile, `~/.cache/<identifier>/<channel>/CEF`.
// Chromium's process singleton then hands that launch to the running app ("Opening in existing
// browser session."), `CefInitialize` fails in the new process, and the new shell waited 30
// seconds for the loopback port the running one holds before it exited with an error. The
// running app also opened a stray Chrome "New Tab" window for it, which `no-startup-window`
// (electrobun.config.ts) now stops.
//
// The running shell listens on a socket in its data directory (owner-only, like the directory). A
// new shell asks it to show its window first; when it answers, the new shell exits at once and
// starts nothing. A shell that is quitting has already closed its socket, so an update's relaunch
// never mistakes it for a running app and keeps waiting for the port as before.
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { dirname, join } from 'node:path'

export const INSTANCE_SOCKET_FILE = 'shell-instance.sock'
const ACTIVATE = 'adea-activate\n'
/** A later launch that carries a URL the OS opened (the sign-in callback) sends it after this. */
export const OPEN_URL_PREFIX = 'adea-open-url '
const ACTIVATED = 'activated\n'
/**
 * The longest URL handed over: a sign-in callback is well under 2 KiB, a prompt link (adea#398)
 * carries up to 8 KiB of payload after `adea://prompt/v1/`.
 */
export const OPEN_URL_MAX_LENGTH = 8256
/** The longest request: the open-url prefix, a URL and its newline. */
const MAX_REQUEST_LENGTH = OPEN_URL_PREFIX.length + OPEN_URL_MAX_LENGTH + 1
/** Linux's `sun_path` holds 108 bytes, its terminator included. */
const MAX_SOCKET_PATH_BYTES = 107
const DEFAULT_TIMEOUT_MS = 1500

/** A Windows named pipe (`\\.\pipe\…`), which has no file to make, chmod or remove. */
function isNamedPipe(path: string): boolean {
  return path.startsWith('\\\\.\\pipe\\')
}

/**
 * The socket a running shell answers on, or undefined where this guard does not apply. A data
 * directory too deep for a Unix socket uses the per-user runtime directory instead, named by a
 * hash of the data directory, so every install still gets one (the sign-in callback needs it).
 */
export function instanceSocketPath(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  runtimeDir: string | undefined = process.env.XDG_RUNTIME_DIR
): string | undefined {
  // Windows: a named pipe per data directory (case-insensitive paths, so the hash is too). It
  // carries the sign-in callback from the registered handler (url-scheme.ts) to the running app.
  if (platform === 'win32') {
    return `\\\\.\\pipe\\adea-${createHash('sha256').update(dataDir.toLowerCase()).digest('hex').slice(0, 16)}`
  }
  if (platform !== 'linux') return undefined
  const path = join(dataDir, INSTANCE_SOCKET_FILE)
  if (Buffer.byteLength(path) <= MAX_SOCKET_PATH_BYTES) return path
  if (!runtimeDir) return undefined
  const short = join(
    runtimeDir,
    `adea-${createHash('sha256').update(dataDir).digest('hex').slice(0, 16)}.sock`
  )
  return Buffer.byteLength(short) <= MAX_SOCKET_PATH_BYTES ? short : undefined
}

/**
 * Asks the shell already running on `path` to show its window. True only when it answered that it
 * did; no socket, no listener, a refusal or no answer in time are all false.
 */
export function activateRunningInstance(
  path: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  openUrl?: string
): Promise<boolean> {
  const request =
    openUrl && !/[\r\n]/.test(openUrl) && openUrl.length <= OPEN_URL_MAX_LENGTH
      ? `${OPEN_URL_PREFIX}${openUrl}\n`
      : ACTIVATE
  return new Promise((resolve) => {
    let reply = ''
    let settled = false
    const socket = createConnection(path)
    const done = (activated: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(activated)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(request))
    socket.on('data', (chunk: string) => {
      reply += chunk
      if (reply.includes('\n') || reply.length > 64) done(reply === ACTIVATED)
    })
    socket.on('error', () => done(false))
    socket.on('close', () => done(reply === ACTIVATED))
  })
}

export type InstanceActivationServer = Readonly<{ close: () => void }>

/**
 * Answers later launches on `path` by showing this shell's window. Call it only once this shell
 * owns the loopback port, so a socket left by a crashed shell is the only one it can replace.
 * Best effort: a socket that cannot be made leaves later launches on the old port wait.
 */
export function serveInstanceActivation(
  path: string,
  options: Readonly<{
    activate: () => void
    /** A URL the OS opened in a later launch (Linux has no open-url event of its own). */
    openUrl?: (url: string) => void
    log?: (line: string) => void
  }>
): InstanceActivationServer {
  let closed = false
  const server = createServer((socket) => {
    let request = ''
    socket.setEncoding('utf8')
    socket.setTimeout(DEFAULT_TIMEOUT_MS, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.on('data', (chunk: string) => {
      request += chunk
      if (!request.includes('\n') && request.length <= MAX_REQUEST_LENGTH) return
      const line = request.endsWith('\n') ? request.slice(0, -1) : undefined
      const url =
        line?.startsWith(OPEN_URL_PREFIX) && !line.includes('\n')
          ? line.slice(OPEN_URL_PREFIX.length)
          : undefined
      if ((request !== ACTIVATE && !url) || closed) {
        socket.destroy()
        return
      }
      if (url) {
        try {
          // The receiver validates the URL strictly; this only hands it over.
          options.openUrl?.(url)
        } catch {
          // A refused URL is the receiver's to report.
        }
      }
      try {
        options.activate()
      } catch {
        // The window may be gone; the later launch still stops instead of starting a second shell.
      }
      options.log?.('desktop shell: a second launch asked for this window; showing it')
      socket.end(ACTIVATED)
    })
  })
  server.on('error', (error) => {
    options.log?.(`desktop shell: later launches cannot reach this window (${String(error)})`)
  })
  const pipe = isNamedPipe(path)
  try {
    if (!pipe) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      rmSync(path, { force: true })
    }
    server.listen(path, () => {
      if (pipe) return
      try {
        chmodSync(path, 0o600)
      } catch {
        // The data directory is already owner-only.
      }
    })
  } catch (error) {
    options.log?.(`desktop shell: later launches cannot reach this window (${String(error)})`)
  }
  return {
    close: () => {
      if (closed) return
      closed = true
      try {
        server.close()
      } catch {
        // Not listening.
      }
      if (!pipe) rmSync(path, { force: true })
    },
  }
}
