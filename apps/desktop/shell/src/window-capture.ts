// Window capture (adea#406): an opt-in global shortcut, or Settings' Capture now, hands the person
// the operating system's own window picker; the window they choose is captured once and offered
// to the ADEA window they last used, for review before it joins a chat draft. Nothing is sent and
// no agent runs: the renderer only stages the image in a composer's tray, where it can be removed.
//
// - The picker is the platform's, so the person always chooses the window and the OS enforces its
//   own policy (protected content, Screen Recording): macOS `screencapture -i -W`, Hyprland's
//   `hyprshot -m window` (Omarchy ships it), X11's ImageMagick `import`. Windows and other Wayland
//   compositors report `unsupported` with their reason instead of guessing at a picker.
// - macOS: no capture starts unless this app holds Screen Recording; a missing grant answers
//   `permission_denied` and Settings offers the pane. The grant is never requested silently here.
// - Accessibility text is not read in this slice: every capture says so (`accessibilityStatus`).
//   The app and window names are not read either, so the metadata says what is known only.
// - The image stays on this machine: written by the picker to a private temporary folder, read
//   once and deleted at once, held in memory for at most ten minutes, handed to the renderer once
//   (`take` deletes it) and only while the same workspace is selected. Events carry ids, never
//   pixels. Nothing here is logged beyond fixed status words.
// - A pick can always be abandoned: Cancel in Settings, Escape (held as a global shortcut only while
//   the picker is up, and in ADEA's own windows) and a bounded wait each stop the picker's whole
//   process group, so a helper it started (hyprshot's slurp and grim) does not outlive it.
// - macOS attributes Screen Recording to the app that launched ADEA (Terminal for a shell launch,
//   ADEA itself from Finder or the Dock); the picker inherits that. The grant is checked before
//   the picker opens; macOS's picker exits 0 with no file on Escape, so that is a cancel there.
//   Elsewhere a picker that exits cleanly without an image answers `empty`, never a silent cancel.
import { spawn, type ChildProcess } from 'node:child_process'
import { signalHostProcess } from './flatpak-host'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from './durable-file'

export const WINDOW_CAPTURE_READY_EVENT = 'desktop-window-capture-ready'
/**
 * A pick started or ended: `{ capturing, windowId, origin, status? }`. `status` comes with the end;
 * `origin` says whether the shortcut or Settings started it, so only one place reports the result.
 */
export const WINDOW_CAPTURE_STATE_EVENT = 'desktop-window-capture-state'

/** The shortcuts a person may pick: fixed accelerators, so no renderer string reaches the OS. */
export const WINDOW_CAPTURE_SHORTCUTS = [
  'CommandOrControl+Shift+2',
  'CommandOrControl+Alt+Shift+C',
  'CommandOrControl+Shift+Semicolon',
] as const
export type WindowCaptureShortcut = (typeof WINDOW_CAPTURE_SHORTCUTS)[number]

export type WindowCaptureMethod = 'macos_screencapture' | 'hyprshot' | 'x11_import'
export type WindowCaptureUnsupported =
  | 'windows_not_yet'
  | 'wayland_compositor'
  | 'no_picker_tool'
  | 'unknown_platform'
export type WindowCapturePermission =
  | 'granted'
  | 'denied'
  | 'not_determined'
  | 'not_required'
  | 'unknown'

export type WindowCaptureStatus = Readonly<{
  supported: boolean
  method?: WindowCaptureMethod
  unsupportedReason?: WindowCaptureUnsupported
  permission: WindowCapturePermission
  enabled: boolean
  shortcut: WindowCaptureShortcut
  /** Whether the shortcut is held: `conflict` when the OS or another app already has it. */
  shortcutState: 'off' | 'registered' | 'conflict' | 'unavailable'
  capturing: boolean
}>

export type WindowCaptureMetadata = Readonly<{
  capturedAt: string
  width: number
  height: number
  bytes: number
  method: WindowCaptureMethod
  /** Not read in this slice; null rather than guessed. */
  appName: null
  windowTitle: null
  accessibilityStatus: 'unavailable'
}>

export type WindowCaptureResult =
  | Readonly<{ status: 'captured'; captureId: string; metadata: WindowCaptureMetadata }>
  | Readonly<{
      status:
        | 'cancelled'
        | 'permission_denied'
        | 'unsupported'
        | 'busy'
        | 'timeout'
        | 'failed'
        | 'empty'
        | 'too_large'
        | 'no_workspace'
    }>

export type WindowCaptureOrigin = 'shortcut' | 'settings'

/**
 * Runs the picker until it exits, `timeoutMs` passes, or `signal` aborts; the last two stop its
 * whole process group. `timedOut` says the deadline stopped it.
 */
export type WindowCaptureRun = (
  argv: readonly string[],
  options: Readonly<{ timeoutMs: number; signal: AbortSignal }>
) => Promise<Readonly<{ exitCode: number | null; timedOut: boolean; spawnFailed: boolean }>>

/** A global-shortcut API (Electrobun's GlobalShortcut where the shell has it). */
export type GlobalShortcuts = Readonly<{
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
}>

const MAX_BYTES = 25 * 1024 * 1024
/** Long enough to find a window, short enough that a forgotten picker does not hold Escape. */
export const WINDOW_CAPTURE_PICK_TIMEOUT_MS = 60_000
const CANCEL_KEY = 'Escape'
const HELD_MS = 10 * 60_000
const MAX_HELD = 4
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** Width and height from a PNG's IHDR, or undefined for anything that is not a PNG. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 24 || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte))
    return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  return width > 0 && height > 0 ? { width, height } : undefined
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    // Detached: the picker leads its own process group, so its helpers stop with it.
    signalHostProcess(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // Already gone.
    }
  }
}

/**
 * The production picker runner: the picker leads a new process group with no stdio; a deadline or
 * an abort sends the group SIGTERM, then SIGKILL after `graceMs` if anything is still running.
 */
export function createPickerRunner(options: Readonly<{ graceMs?: number }> = {}): WindowCaptureRun {
  const graceMs = options.graceMs ?? 1_500
  return (argv, { timeoutMs, signal }) =>
    new Promise((resolve) => {
      let child: ChildProcess
      try {
        child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: 'ignore' })
      } catch {
        resolve({ exitCode: null, timedOut: false, spawnFailed: true })
        return
      }
      let timedOut = false
      let stopping = false
      let settled = false
      let escalation: ReturnType<typeof setTimeout> | undefined
      const stop = () => {
        if (stopping) return
        stopping = true
        signalGroup(child, 'SIGTERM')
        escalation = setTimeout(() => signalGroup(child, 'SIGKILL'), graceMs)
      }
      const deadline = setTimeout(() => {
        timedOut = true
        stop()
      }, timeoutMs)
      const onAbort = () => stop()
      const finish = (result: Awaited<ReturnType<WindowCaptureRun>>) => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        if (escalation) clearTimeout(escalation)
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      }
      child.once('error', () => finish({ exitCode: null, timedOut: false, spawnFailed: true }))
      child.once('exit', (code) => {
        // The leader is gone; anything it left in its group goes too when the pick was stopped.
        if (stopping) signalGroup(child, 'SIGKILL')
        finish({ exitCode: code, timedOut, spawnFailed: false })
      })
      if (signal.aborted) stop()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
}

/** Which picker this desktop offers, or why none is offered. */
export function windowCaptureMethod(input: {
  platform: string
  env: Readonly<Record<string, string | undefined>>
  which: (command: string) => string | undefined
}):
  | Readonly<{ method: WindowCaptureMethod; executable: string }>
  | Readonly<{ unsupported: WindowCaptureUnsupported }> {
  if (input.platform === 'darwin')
    return { method: 'macos_screencapture', executable: '/usr/sbin/screencapture' }
  if (input.platform === 'win32') return { unsupported: 'windows_not_yet' }
  if (input.platform !== 'linux') return { unsupported: 'unknown_platform' }
  const wayland =
    input.env.XDG_SESSION_TYPE === 'wayland' || Boolean(input.env.WAYLAND_DISPLAY?.trim())
  if (wayland) {
    if (!input.env.HYPRLAND_INSTANCE_SIGNATURE) return { unsupported: 'wayland_compositor' }
    const hyprshot = input.which('hyprshot')
    return hyprshot
      ? { method: 'hyprshot', executable: hyprshot }
      : { unsupported: 'no_picker_tool' }
  }
  if (!input.env.DISPLAY) return { unsupported: 'unknown_platform' }
  const imagemagick = input.which('import')
  return imagemagick
    ? { method: 'x11_import', executable: imagemagick }
    : { unsupported: 'no_picker_tool' }
}

function pickerArgv(
  method: WindowCaptureMethod,
  executable: string,
  file: string,
  dir: string,
  name: string
) {
  switch (method) {
    case 'macos_screencapture':
      // Interactive, starting in window selection; no shadow, no sound, PNG.
      return [executable, '-i', '-W', '-o', '-x', '-t', 'png', file]
    case 'hyprshot':
      return [executable, '-m', 'window', '-o', dir, '-f', name, '-s']
    case 'x11_import':
      // The person clicks the window to capture.
      return [executable, '-silent', file]
  }
}

function isShortcut(value: unknown): value is WindowCaptureShortcut {
  return (WINDOW_CAPTURE_SHORTCUTS as readonly unknown[]).includes(value)
}

type Held = {
  bytes: Uint8Array
  metadata: WindowCaptureMetadata
  workspaceId: string
  expiresAt: number
}

export function createWindowCaptureHost(input: {
  platform: string
  env: Readonly<Record<string, string | undefined>>
  which: (command: string) => string | undefined
  run: WindowCaptureRun
  /** A private (0700) folder for the picker's file; created when missing. */
  tempDir: string
  /** `desktop-state/window-capture.json`: the opt-in and the shortcut. */
  settingsFile: string
  /** macOS Screen Recording for this app, without prompting. */
  screenRecording?: () => Promise<WindowCapturePermission>
  workspaceId: () => string | undefined
  /** The ADEA window the capture is offered to (the one used last). */
  targetWindow: () => string
  publish: (event: string, payload: unknown) => void
  shortcuts?: GlobalShortcuts
  now?: () => number
  randomId?: () => string
}) {
  const now = input.now ?? (() => Date.now())
  const randomId = input.randomId ?? (() => crypto.randomUUID())
  const held = new Map<string, Held>()
  let pending: AbortController | undefined
  let registered: WindowCaptureShortcut | undefined
  let shortcutState: WindowCaptureStatus['shortcutState'] = 'off'

  function readSettings(): { enabled: boolean; shortcut: WindowCaptureShortcut } {
    try {
      const parsed = JSON.parse(readFileSync(input.settingsFile, 'utf8')) as Record<string, unknown>
      return {
        enabled: parsed.enabled === true,
        shortcut: isShortcut(parsed.shortcut) ? parsed.shortcut : WINDOW_CAPTURE_SHORTCUTS[0],
      }
    } catch {
      return { enabled: false, shortcut: WINDOW_CAPTURE_SHORTCUTS[0] }
    }
  }
  let settings = readSettings()

  function sweep(): void {
    const at = now()
    for (const [id, entry] of held) if (entry.expiresAt <= at) held.delete(id)
  }

  function method() {
    return windowCaptureMethod({ platform: input.platform, env: input.env, which: input.which })
  }

  async function permission(): Promise<WindowCapturePermission> {
    if (input.platform !== 'darwin') return 'not_required'
    if (!input.screenRecording) return 'unknown'
    try {
      return await input.screenRecording()
    } catch {
      return 'unknown'
    }
  }

  function applyShortcut(): void {
    if (registered) {
      try {
        input.shortcuts?.unregister(registered)
      } catch {
        // Already released.
      }
      registered = undefined
    }
    if (!settings.enabled) {
      shortcutState = 'off'
      return
    }
    if (!input.shortcuts || !('method' in method())) {
      shortcutState = 'unavailable'
      return
    }
    let ok = false
    try {
      ok = input.shortcuts.register(settings.shortcut, () => void capture('shortcut'))
    } catch {
      ok = false
    }
    if (ok) registered = settings.shortcut
    shortcutState = ok ? 'registered' : 'conflict'
  }

  async function status(): Promise<WindowCaptureStatus> {
    const picker = method()
    return {
      supported: 'method' in picker,
      ...('method' in picker
        ? { method: picker.method }
        : { unsupportedReason: picker.unsupported }),
      permission: await permission(),
      enabled: settings.enabled,
      shortcut: settings.shortcut,
      shortcutState,
      capturing: pending !== undefined,
    }
  }

  function announce(payload: Record<string, unknown>): void {
    try {
      input.publish(WINDOW_CAPTURE_STATE_EVENT, payload)
    } catch {
      // Settings still learns the state from `status`.
    }
  }

  /** Escape stops the pick wherever focus is, held only while the picker is up. */
  function holdCancelKey(cancel: () => void): () => void {
    if (!input.shortcuts) return () => undefined
    let ok = false
    try {
      ok = input.shortcuts.register(CANCEL_KEY, cancel)
    } catch {
      ok = false
    }
    return () => {
      if (!ok) return
      try {
        input.shortcuts?.unregister(CANCEL_KEY)
      } catch {
        // Already released.
      }
    }
  }

  async function capture(origin: WindowCaptureOrigin = 'settings'): Promise<WindowCaptureResult> {
    if (pending) return { status: 'busy' }
    const picker = method()
    if (!('method' in picker)) return { status: 'unsupported' }
    const workspaceId = input.workspaceId()
    if (!workspaceId) return { status: 'no_workspace' }
    const controller = new AbortController()
    pending = controller
    const allowed = input.platform !== 'darwin' || (await permission()) === 'granted'
    if (!allowed || controller.signal.aborted) {
      pending = undefined
      return { status: allowed ? 'cancelled' : 'permission_denied' }
    }
    const windowId = input.targetWindow()
    announce({ capturing: true, windowId, origin })
    const release = holdCancelKey(() => controller.abort())
    let result: WindowCaptureResult = { status: 'failed' }
    try {
      result = await pick(picker, workspaceId, controller.signal)
    } finally {
      release()
      pending = undefined
      announce({ capturing: false, windowId, origin, status: result.status })
    }
    return result
  }

  async function pick(
    picker: Readonly<{ method: WindowCaptureMethod; executable: string }>,
    workspaceId: string,
    signal: AbortSignal
  ): Promise<WindowCaptureResult> {
    const id = randomId()
    const name = `adea-capture-${id}.png`
    const file = join(input.tempDir, name)
    try {
      mkdirSync(input.tempDir, { recursive: true, mode: 0o700 })
      const outcome = await input.run(
        pickerArgv(picker.method, picker.executable, file, input.tempDir, name),
        { timeoutMs: WINDOW_CAPTURE_PICK_TIMEOUT_MS, signal }
      )
      // Cancel and Escape stop the picker; whatever it may have written is not offered.
      if (signal.aborted) return { status: 'cancelled' }
      if (outcome.timedOut) return { status: 'timeout' }
      if (outcome.spawnFailed) return { status: 'failed' }
      const size = existsSync(file) ? statSync(file).size : undefined
      if (size === undefined || size === 0) {
        // Escape in the picker writes no file: the person changed their mind. macOS's
        // `screencapture -i -W` exits 0 on Escape (macOS 27), and Screen Recording was checked
        // before it opened, so no file there is a cancel. Elsewhere Escape exits non-zero, and a
        // clean exit with nothing written (or an empty file anywhere) is a failure to report.
        if (outcome.exitCode !== 0) return { status: 'cancelled' }
        if (size === undefined && picker.method === 'macos_screencapture')
          return { status: 'cancelled' }
        return { status: 'empty' }
      }
      if (size > MAX_BYTES) return { status: 'too_large' }
      const bytes = new Uint8Array(readFileSync(file))
      const dimensions = pngSize(bytes)
      if (!dimensions) return { status: 'failed' }
      // The workspace may have changed while the picker was up: the capture is not offered then.
      if (input.workspaceId() !== workspaceId) return { status: 'no_workspace' }
      sweep()
      while (held.size >= MAX_HELD) {
        const oldest = held.keys().next().value
        if (oldest === undefined) break
        held.delete(oldest)
      }
      const metadata: WindowCaptureMetadata = {
        capturedAt: new Date(now()).toISOString(),
        ...dimensions,
        bytes: bytes.byteLength,
        method: picker.method,
        appName: null,
        windowTitle: null,
        accessibilityStatus: 'unavailable',
      }
      held.set(id, { bytes, metadata, workspaceId, expiresAt: now() + HELD_MS })
      try {
        input.publish(WINDOW_CAPTURE_READY_EVENT, { captureId: id, windowId: input.targetWindow() })
      } catch {
        // The capture is still held; Settings' Capture now gets it from its own reply.
      }
      return { status: 'captured', captureId: id, metadata }
    } catch {
      return { status: 'failed' }
    } finally {
      rmSync(file, { force: true })
    }
  }

  function heldFor(raw: unknown): [string, Held] {
    sweep()
    if (typeof raw !== 'string' || !/^[0-9a-f-]{36}$/.test(raw))
      throw new Error('window_capture_unknown')
    const entry = held.get(raw)
    if (!entry) throw new Error('window_capture_unknown')
    if (entry.workspaceId !== input.workspaceId()) {
      held.delete(raw)
      throw new Error('window_capture_wrong_workspace')
    }
    return [raw, entry]
  }

  applyShortcut()

  return {
    status,
    capture: () => capture('settings'),
    /** Stops a pick in progress (Settings' Cancel, Escape in an ADEA window). */
    cancel(): Readonly<{ cancelled: boolean }> {
      if (!pending) return { cancelled: false }
      pending.abort()
      return { cancelled: true }
    },
    /** Saves the opt-in and the shortcut, then takes or releases the shortcut. */
    async setSettings(raw: unknown): Promise<WindowCaptureStatus> {
      const value = (raw ?? {}) as Record<string, unknown>
      if (typeof value.enabled !== 'boolean' || !isShortcut(value.shortcut))
        throw new Error('window_capture_invalid')
      settings = { enabled: value.enabled, shortcut: value.shortcut }
      writeFileDurably(input.settingsFile, `${JSON.stringify({ version: 1, ...settings })}\n`)
      applyShortcut()
      return status()
    },
    /** Hands the image over once and forgets it. */
    take(raw: unknown): Readonly<{
      contentType: 'image/png'
      contentBase64: string
      metadata: WindowCaptureMetadata
    }> {
      const [id, entry] = heldFor(raw)
      held.delete(id)
      return {
        contentType: 'image/png',
        contentBase64: Buffer.from(entry.bytes).toString('base64'),
        metadata: entry.metadata,
      }
    },
    discard(raw: unknown): null {
      sweep()
      if (typeof raw === 'string') held.delete(raw)
      return null
    },
    /** Releases the shortcut (quit). */
    dispose(): void {
      pending?.abort()
      settings = { ...settings, enabled: false }
      applyShortcut()
      held.clear()
    },
  }
}

export type WindowCaptureHost = ReturnType<typeof createWindowCaptureHost>
