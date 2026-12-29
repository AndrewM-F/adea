// Pop-out windows (adea#404): a Dev project or session opened in a native window of its own, beside
// the main window, on any display. A pop-out is another view of the same app, not a second app:
// it loads the same trusted origin with a Dev deep link, attaches to the same Dev Runtime host,
// event fan-out and Herdr Core terminals, and starts no harness, PTY or sign-in of its own.
//
// - Each pop-out has an id the shell mints. Its document loads carry `adeaWindow=<id>`, and only an
//   open pop-out's id earns that load a window bootstrap of its own (channel/authority.ts), so a
//   reload supersedes the window's previous channel and closing the window revokes its channels.
// - One pop-out per target: opening a project or session that already has one brings it forward.
//   The main window may show the same session too; both are live views of the one session.
// - Closing a pop-out ends nothing: agents, terminals, drafts and worktrees belong to the runtime
//   and the session's own stores, not to the window.
// - Open pop-outs are remembered with their bounds, per workspace, and reopened at the next start
//   in that workspace. A remembered frame that no longer meets a connected display (a monitor was
//   unplugged or rearranged) is moved onto the primary display and shrunk to fit.
// - A scope change (sign-in, sign-out, another workspace) reloads every pop-out, so each handshakes
//   again under the new scope (channel/identity-commands.ts revokes every channel).
import { writeFileDurably } from './durable-file'
import { readJsonStateForUpdate } from './json-state-file'

const APP_WINDOW_QUERY = 'adeaWindow'
export const MAX_APP_WINDOWS = 6

export type AppWindowTarget = Readonly<{
  kind: 'project' | 'session'
  projectId: string
  sessionId?: string
  /** The window's title after "ADEA — ": the project's or session's name. */
  title: string
}>

export type AppWindowFrame = Readonly<{ x: number; y: number; width: number; height: number }>

/** A display's usable area in screen coordinates. */
export type DisplayArea = AppWindowFrame & Readonly<{ primary?: boolean }>

/** The native window behind a pop-out, as the shell entry adapts Electrobun's BrowserWindow. */
type AppWindowHandle = Readonly<{
  activate(): void
  close(): void
  /** Loads the window's own address again (a scope change). */
  reload(url: string): void
}>

export type AppWindowConstruct = (
  request: Readonly<{ id: string; url: string; title: string; frame: AppWindowFrame }>
) => AppWindowHandle

type OpenWindow = {
  id: string
  key: string
  target: AppWindowTarget
  workspaceId: string
  frame: AppWindowFrame
  handle: AppWindowHandle
}

type StoredWindow = Readonly<{
  target: AppWindowTarget
  workspaceId: string
  frame: AppWindowFrame
}>

type StoredState = Readonly<{
  version: 1
  open: readonly StoredWindow[]
  /** The last frame of each target's window, so reopening it puts it back where it was. */
  frames: Readonly<Record<string, AppWindowFrame>>
}>

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const TITLE_MAX = 120
const MAIN_FRAME: AppWindowFrame = { x: 120, y: 90, width: 1280, height: 840 }
const DEFAULT_SIZE = { width: 1100, height: 760 }
const MIN_SIZE = { width: 480, height: 360 }
/** How much of a remembered frame must still be on a display for it to stay where it was. */
const MIN_VISIBLE = 64
const MAX_REMEMBERED_FRAMES = 32
/** Across every workspace; one workspace reopens at most MAX_APP_WINDOWS. */
const MAX_REMEMBERED_WINDOWS = 32
const FRAME_WRITE_DELAY_MS = 400

type AppWindowRefusal =
  | 'app_window_invalid'
  | 'app_window_limit'
  | 'app_window_unavailable'
  | 'app_window_unknown'

function refuse(code: AppWindowRefusal): never {
  throw new Error(code)
}

/** The renderer's request, checked: ids keep their minted shape and the title is plain text. */
export function parseAppWindowTarget(raw: unknown): AppWindowTarget {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) refuse('app_window_invalid')
  const value = raw as Record<string, unknown>
  const kind = value.kind
  if (kind !== 'project' && kind !== 'session') refuse('app_window_invalid')
  const projectId = value.projectId
  if (typeof projectId !== 'string' || !ID_PATTERN.test(projectId)) refuse('app_window_invalid')
  const sessionId = value.sessionId
  if (kind === 'session' && (typeof sessionId !== 'string' || !ID_PATTERN.test(sessionId)))
    refuse('app_window_invalid')
  if (kind === 'project' && sessionId !== undefined && sessionId !== null)
    refuse('app_window_invalid')
  const title =
    typeof value.title === 'string'
      ? [...value.title]
          .map((character) => (/\p{Cc}/u.test(character) ? ' ' : character))
          .join('')
          .trim()
          .slice(0, TITLE_MAX)
      : ''
  return {
    kind,
    projectId,
    ...(kind === 'session' ? { sessionId: sessionId as string } : {}),
    title: title || (kind === 'session' ? 'Session' : 'Project'),
  }
}

function targetKey(target: AppWindowTarget): string {
  return `${target.kind}:${target.projectId}:${target.sessionId ?? ''}`
}

/** The pop-out's address: the app's own origin with the Dev deep link and the window's id. */
export function appWindowUrl(shellOrigin: string, id: string, target: AppWindowTarget): string {
  const url = new URL('/', shellOrigin)
  url.searchParams.set('view', 'dev')
  url.searchParams.set('devProject', target.projectId)
  if (target.sessionId) url.searchParams.set('devSession', target.sessionId)
  url.searchParams.set(APP_WINDOW_QUERY, id)
  return url.toString()
}

/** The window id a document request names, if it names one (`?adeaWindow=`). */
export function appWindowIdOf(requestUrl: string): string | undefined {
  try {
    const id = new URL(requestUrl).searchParams.get(APP_WINDOW_QUERY)
    return id && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

function overlap(a: AppWindowFrame, b: AppWindowFrame): { width: number; height: number } {
  return {
    width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
    height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
  }
}

/** A new window's frame: kept where one display holds all of it, otherwise fitted onto the primary. */
function fitNewFrame(
  frame: AppWindowFrame,
  displays: readonly DisplayArea[] | undefined
): AppWindowFrame {
  const home = displays?.find((display) => display.primary) ?? displays?.[0]
  if (!displays || !home) return frame
  const held = displays.some((display) => {
    const shared = overlap(frame, display)
    return shared.width === frame.width && shared.height === frame.height
  })
  if (held) return frame
  const width = Math.min(frame.width, home.width)
  const height = Math.min(frame.height, home.height)
  return {
    x: Math.min(Math.max(frame.x, home.x), home.x + home.width - width),
    y: Math.min(Math.max(frame.y, home.y), home.y + home.height - height),
    width,
    height,
  }
}

/**
 * Where the main window opens. Windows puts a window exactly where it is asked for, so on
 * a small laptop the usual frame left the bottom of the app, the composer included, off the screen.
 */
export function mainWindowFrame(displays: readonly DisplayArea[] | undefined): AppWindowFrame {
  return fitNewFrame(MAIN_FRAME, displays)
}

/**
 * A frame safe to open: kept where it is while enough of it is on a connected display, otherwise
 * moved onto the primary display (or the first) and shrunk to fit. Without display information
 * (a shell that cannot list displays) a remembered position is not trusted: the default is used.
 */
export function clampAppWindowFrame(
  frame: AppWindowFrame | undefined,
  displays: readonly DisplayArea[] | undefined,
  fallback: AppWindowFrame
): AppWindowFrame {
  const sane = (value: AppWindowFrame | undefined) =>
    value !== undefined &&
    [value.x, value.y, value.width, value.height].every(Number.isFinite) &&
    value.width > 0 &&
    value.height > 0
  if (!sane(frame) || !displays || displays.length === 0) return fallback
  const wanted = {
    x: Math.round(frame!.x),
    y: Math.round(frame!.y),
    width: Math.max(MIN_SIZE.width, Math.round(frame!.width)),
    height: Math.max(MIN_SIZE.height, Math.round(frame!.height)),
  }
  const onScreen = displays.some((display) => {
    const shared = overlap(wanted, display)
    return shared.width >= MIN_VISIBLE && shared.height >= MIN_VISIBLE
  })
  const home = displays.find((display) => display.primary) ?? displays[0]!
  if (onScreen) {
    // Still on a display, but never larger than the largest one.
    const widest = Math.max(...displays.map((display) => display.width))
    const tallest = Math.max(...displays.map((display) => display.height))
    return {
      ...wanted,
      width: Math.min(wanted.width, widest),
      height: Math.min(wanted.height, tallest),
    }
  }
  const width = Math.min(wanted.width, home.width)
  const height = Math.min(wanted.height, home.height)
  return {
    x: home.x + Math.max(0, Math.round((home.width - width) / 2)),
    y: home.y + Math.max(0, Math.round((home.height - height) / 2)),
    width,
    height,
  }
}

function isFrame(value: unknown): value is AppWindowFrame {
  if (value === null || typeof value !== 'object') return false
  const frame = value as Record<string, unknown>
  return ['x', 'y', 'width', 'height'].every((key) => typeof frame[key] === 'number')
}

/**
 * The remembered windows. Throws when the file cannot be read, or a newer Adea wrote it: it must
 * not be written over. A damaged file is kept aside and reads as empty.
 */
function readState(path: string): StoredState {
  const empty: StoredState = { version: 1, open: [], frames: {} }
  const parsed = readJsonStateForUpdate(path) as Partial<StoredState> | undefined
  if (typeof parsed?.version === 'number' && parsed.version > 1)
    throw new Error('app_windows_newer_version')
  if (parsed?.version !== 1) return empty
  const open: StoredWindow[] = []
  for (const entry of Array.isArray(parsed.open) ? parsed.open : []) {
    try {
      if (typeof entry?.workspaceId !== 'string' || !ID_PATTERN.test(entry.workspaceId)) continue
      if (!isFrame(entry.frame)) continue
      open.push({
        target: parseAppWindowTarget(entry.target),
        workspaceId: entry.workspaceId,
        frame: entry.frame,
      })
    } catch {
      // A malformed record is dropped; the others still restore.
    }
  }
  const frames: Record<string, AppWindowFrame> = {}
  if (parsed.frames && typeof parsed.frames === 'object')
    for (const [key, frame] of Object.entries(parsed.frames))
      if (isFrame(frame)) frames[key] = frame
  return { version: 1, open: open.slice(0, MAX_REMEMBERED_WINDOWS), frames }
}

export function createAppWindows(input: {
  shellOrigin: string
  /** `desktop-state/app-windows.json`. */
  stateFile: string
  construct: AppWindowConstruct
  /** The connected displays' usable areas; undefined when the shell cannot list them. */
  displays: () => readonly DisplayArea[] | undefined
  /** The workspace the shell's scope holds now. */
  workspaceId: () => string | undefined
  /** After a pop-out closed (its channels are revoked here). */
  onClosed?: (id: string) => void
  log?: (line: string) => void
  randomId?: () => string
  /** Persists after frame changes settle; tests pass 0. */
  frameWriteDelayMs?: number
}) {
  const windows = new Map<string, OpenWindow>()
  let state: StoredState = { version: 1, open: [], frames: {} }
  /** Whether the saved windows were read; until then the file is not written. */
  let loaded = false
  let loadFailureLogged = false
  /** Windows remembered for a workspace not restored in this run. */
  let waiting: readonly StoredWindow[] = []
  let quitting = false
  let frameTimer: ReturnType<typeof setTimeout> | undefined
  const randomId = input.randomId ?? (() => crypto.randomUUID().replaceAll('-', ''))
  const frameDelay = input.frameWriteDelayMs ?? FRAME_WRITE_DELAY_MS

  function load(): boolean {
    if (loaded) return true
    try {
      const saved = readState(input.stateFile)
      state = { ...saved, frames: { ...saved.frames, ...state.frames } }
      waiting = saved.open
      loaded = true
    } catch {
      if (!loadFailureLogged)
        input.log?.('desktop shell: could not read the saved windows; they are left as they are')
      loadFailureLogged = true
    }
    return loaded
  }
  load()

  function persist(): void {
    if (!load()) return
    const frames: Record<string, AppWindowFrame> = { ...state.frames }
    for (const window of windows.values()) frames[window.key] = window.frame
    const keys = Object.keys(frames)
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_FRAMES)))
      delete frames[key]
    state = {
      version: 1,
      open: [
        ...[...windows.values()].map((window) => ({
          target: window.target,
          workspaceId: window.workspaceId,
          frame: window.frame,
        })),
        ...waiting,
      ].slice(0, MAX_REMEMBERED_WINDOWS),
      frames,
    }
    try {
      writeFileDurably(input.stateFile, `${JSON.stringify(state)}\n`)
    } catch {
      input.log?.('desktop shell: could not save the open windows (write failed)')
    }
  }

  function defaultFrame(): AppWindowFrame {
    const step = windows.size * 32
    const displays = input.displays()
    const home = displays?.find((display) => display.primary) ?? displays?.[0]
    const origin = home ? { x: home.x + 160, y: home.y + 120 } : { x: 160, y: 120 }
    return fitNewFrame({ x: origin.x + step, y: origin.y + step, ...DEFAULT_SIZE }, displays)
  }

  function construct(target: AppWindowTarget, workspaceId: string, remembered?: AppWindowFrame) {
    const id = randomId()
    const frame = clampAppWindowFrame(remembered, input.displays(), defaultFrame())
    const key = targetKey(target)
    const handle = input.construct({
      id,
      url: appWindowUrl(input.shellOrigin, id, target),
      title: `ADEA — ${target.title}`,
      frame,
    })
    windows.set(id, { id, key, target, workspaceId, frame, handle })
    return id
  }

  return {
    /** Opens a pop-out for the target, or brings its existing one forward. */
    open(raw: unknown): Readonly<{ windowId: string; reused: boolean }> {
      const target = parseAppWindowTarget(raw)
      const workspaceId = input.workspaceId()
      if (!workspaceId) refuse('app_window_unavailable')
      const key = targetKey(target)
      for (const window of windows.values())
        if (window.key === key && window.workspaceId === workspaceId) {
          window.handle.activate()
          return { windowId: window.id, reused: true }
        }
      if (windows.size >= MAX_APP_WINDOWS) refuse('app_window_limit')
      const windowId = construct(target, workspaceId, state.frames[key])
      waiting = waiting.filter(
        (entry) => entry.workspaceId !== workspaceId || targetKey(entry.target) !== key
      )
      persist()
      return { windowId, reused: false }
    },

    /** Whether the id names an open pop-out (so its document load earns a window bootstrap). */
    isOpen(id: string): boolean {
      return windows.has(id)
    },

    list(): readonly Readonly<{ windowId: string; target: AppWindowTarget }>[] {
      return [...windows.values()].map((window) => ({ windowId: window.id, target: window.target }))
    },

    focus(id: string): void {
      const window = windows.get(id)
      if (!window) refuse('app_window_unknown')
      window.handle.activate()
    },

    /** Records a window's new bounds (a move or resize); written once the changes settle. */
    recordFrame(id: string, frame: AppWindowFrame): void {
      const window = windows.get(id)
      if (!window || !isFrame(frame)) return
      window.frame = frame
      if (frameTimer) clearTimeout(frameTimer)
      if (frameDelay <= 0) {
        persist()
        return
      }
      frameTimer = setTimeout(() => {
        frameTimer = undefined
        persist()
      }, frameDelay)
      frameTimer.unref?.()
    },

    /** The native window closed. A person closing it forgets it; quitting keeps it for restore. */
    closed(id: string): void {
      const window = windows.get(id)
      if (!window) return
      windows.delete(id)
      if (!quitting) {
        state = { ...state, frames: { ...state.frames, [window.key]: window.frame } }
        persist()
        if (windows.size === 0 && frameTimer !== undefined) {
          clearTimeout(frameTimer)
          frameTimer = undefined
        }
      }
      input.onClosed?.(id)
    },

    /** Closes a pop-out at the renderer's request. */
    close(id: string): void {
      const window = windows.get(id)
      if (!window) refuse('app_window_unknown')
      window.handle.close()
      // Electrobun reports the close itself; a shell that does not still forgets the window.
      if (windows.has(id)) this.closed(id)
    },

    /**
     * The app is quitting (or its main window closed): pop-outs close and are remembered for the
     * next start.
     */
    closeAllForQuit(): void {
      if (quitting) return
      persist()
      if (frameTimer !== undefined) {
        clearTimeout(frameTimer)
        frameTimer = undefined
      }
      quitting = true
      for (const window of windows.values()) {
        try {
          window.handle.close()
        } catch {
          // Already gone.
        }
      }
    },

    /** After a scope change: every pop-out loads again and handshakes under the new scope. */
    reloadAll(): void {
      for (const window of windows.values()) {
        try {
          window.handle.reload(appWindowUrl(input.shellOrigin, window.id, window.target))
        } catch {
          // A window mid-close; its close event forgets it.
        }
      }
    },

    /** Reopens the pop-outs open at the last quit in this workspace. Returns how many opened. */
    restore(): number {
      const workspaceId = input.workspaceId()
      if (!workspaceId || !load()) return 0
      const restorable = waiting.filter((entry) => entry.workspaceId === workspaceId)
      waiting = waiting.filter((entry) => entry.workspaceId !== workspaceId)
      let opened = 0
      for (const entry of restorable) {
        if (windows.size >= MAX_APP_WINDOWS) break
        try {
          construct(entry.target, workspaceId, entry.frame)
          opened += 1
        } catch {
          input.log?.('desktop shell: could not reopen a window from the last session')
        }
      }
      persist()
      return opened
    },
  }
}

export type AppWindows = ReturnType<typeof createAppWindows>
