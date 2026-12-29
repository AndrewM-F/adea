// Appearance › Window Opacity, the shell side. On Linux the whole native window fades,
// panels, cards, terminals and popovers together, the way a compositor fades a window. On macOS
// and Windows the page is layered instead: the window stays whole and see-through, and the page
// paints its own fills at the level's opacity, a step stronger under the focused pane and in
// menus, as Omarchy makes the focused window a step stronger (the snapshot's `layers`).
//
// The levels are Omarchy's own (Appearance › Windows › Window Opacity, `omarchy-hyprland-window-
// transparency`): Transparent is the 0.985 focused / 0.96 unfocused its transparent windows get
// (`o.transparent_window`), Glassy fades every window to 0.75 over Hyprland's blur, and Opaque is
// solid. Where the desktop keeps that choice, as Omarchy does, Adea follows it until the person
// picks a level in Adea; the pick is stored as `windowOpacity` in the workspace preferences, and
// `system` (the default) means follow. Without a desktop choice, following is Opaque.
//
// Transparent has a strength too: `windowTransparency` is the focused window's opacity (0.5 to
// 1), set with the slider under the row; absent, it is Omarchy's 0.985. The unfocused window keeps
// Omarchy's step below it (0.025), as Omarchy's 0.985 / 0.96 do. Glass (Omarchy's Glassy) has
// one as well: `windowGlass`, the opacity over the blur (0.3 to 1, focused and unfocused alike);
// absent, it is Omarchy's 0.75.
//
// Applying it: on Hyprland the shell sets its own windows' opacity through `hyprctl` (Hyprland
// fades and blurs them itself, and keeps the values through a reload); on macOS and Windows the
// native helpers in window-opacity-native.ts make the window see-through for the page. Elsewhere
// the row is not offered.
import { envPath } from './env-path'
import { execFile } from 'node:child_process'
import { fromHost } from './flatpak-host'
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { delimiter, join } from 'node:path'

import { withTelemetryOptOut } from './telemetry-opt-out'

export const WINDOW_OPACITY_CHANGED_EVENT = 'window-opacity-changed'

const WINDOW_OPACITIES = ['opaque', 'transparent', 'glassy'] as const
export type WindowOpacity = (typeof WINDOW_OPACITIES)[number]
export type WindowOpacityChoice = 'system' | WindowOpacity

export type WindowOpacityLevel = Readonly<{
  /** Opacity while the window is focused, 0 to 1. */
  active: number
  /** Opacity while another window is focused. */
  inactive: number
  /** Blur what is behind the window. */
  blur: boolean
}>

/** Omarchy's values, read from its Hyprland rules (default/hypr/toggles, helpers.lua). */
export const WINDOW_OPACITY_LEVELS: Readonly<Record<WindowOpacity, WindowOpacityLevel>> =
  Object.freeze({
    opaque: Object.freeze({ active: 1, inactive: 1, blur: false }),
    transparent: Object.freeze({ active: 0.985, inactive: 0.96, blur: false }),
    glassy: Object.freeze({ active: 0.75, inactive: 0.75, blur: true }),
  })

/** The slider's range for Transparent's focused opacity, and Omarchy's step to the unfocused. */
const WINDOW_TRANSPARENCY_MIN = 0.5
const WINDOW_TRANSPARENCY_MAX = 1
const UNFOCUSED_STEP =
  WINDOW_OPACITY_LEVELS.transparent.active - WINDOW_OPACITY_LEVELS.transparent.inactive

/** A stored Transparent strength, or null (Omarchy's own) when absent or out of range. */
function normalizeWindowTransparency(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < WINDOW_TRANSPARENCY_MIN || value > WINDOW_TRANSPARENCY_MAX) return null
  return Math.round(value * 1000) / 1000
}

/** The Glass slider's range; Glass fades focused and unfocused windows alike, as Omarchy's does. */
const WINDOW_GLASS_MIN = 0.3

/** A stored Glass strength, or null (Omarchy's 0.75) when absent or out of range. */
function normalizeWindowGlass(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < WINDOW_GLASS_MIN || value > 1) return null
  return Math.round(value * 1000) / 1000
}

/** Glass at `alpha` over the blur (Omarchy's 0.75 when null). */
export function glassLevel(alpha: number | null): WindowOpacityLevel {
  if (alpha === null) return WINDOW_OPACITY_LEVELS.glassy
  return Object.freeze({ active: alpha, inactive: alpha, blur: true })
}

/** Transparent at `active` focused opacity (Omarchy's 0.985 when null). */
export function transparentLevel(active: number | null): WindowOpacityLevel {
  if (active === null) return WINDOW_OPACITY_LEVELS.transparent
  const inactive = Math.round(Math.max(0.1, active - UNFOCUSED_STEP) * 1000) / 1000
  return Object.freeze({ active, inactive, blur: false })
}

type WindowOpacitySnapshot = Readonly<{
  /** What the person picked in Adea; `system` follows the desktop. */
  choice: WindowOpacityChoice
  /** The desktop's own choice, or null where the desktop keeps none. */
  system: WindowOpacity | null
  /** Who keeps that choice. */
  systemSource: 'omarchy' | null
  /** The level the window shows. */
  effective: WindowOpacity
  /** Transparent's focused opacity: the stored strength, else Omarchy's 0.985. */
  transparency: number
  /** Glass's opacity over the blur: the stored strength, else Omarchy's 0.75. */
  glass: number
  /** False where this shell cannot fade its window: the row is not offered there. */
  available: boolean
  /** True where the page paints the level's opacity itself (see `WindowOpacityApplier`). */
  layers: boolean
  /** The native window's focus, for a layered page (the web view's own focus lags a click). */
  focused: boolean
}>

function isWindowOpacity(value: unknown): value is WindowOpacity {
  return (WINDOW_OPACITIES as readonly unknown[]).includes(value)
}

function isWindowOpacityChoice(value: unknown): value is WindowOpacityChoice {
  return value === 'system' || isWindowOpacity(value)
}

export function effectiveWindowOpacity(
  choice: WindowOpacityChoice,
  system: WindowOpacity | null
): WindowOpacity {
  return choice === 'system' ? (system ?? 'opaque') : choice
}

function readPreferences(preferencesFile: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(preferencesFile, 'utf8'))
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** The stored pick in the workspace preferences file; anything unreadable follows the desktop. */
export function readWindowOpacityChoice(preferencesFile: string): WindowOpacityChoice {
  const choice = readPreferences(preferencesFile).windowOpacity
  return isWindowOpacityChoice(choice) ? choice : 'system'
}

/** The stored Transparent strength; null (Omarchy's 0.985) when absent or unreadable. */
export function readWindowTransparency(preferencesFile: string): number | null {
  return normalizeWindowTransparency(readPreferences(preferencesFile).windowTransparency)
}

/** The stored Glass strength; null (Omarchy's 0.75) when absent or unreadable. */
export function readWindowGlass(preferencesFile: string): number | null {
  return normalizeWindowGlass(readPreferences(preferencesFile).windowGlass)
}

const xdgDir = (value: string | undefined, fallback: string) =>
  value && value.startsWith('/') ? value : fallback

/** Where Omarchy keeps its Hyprland toggles: `window-opaque.lua`, `window-glassy.lua`. */
function omarchyTogglesDir(env: NodeJS.ProcessEnv, home: string): string {
  return join(
    xdgDir(env.XDG_STATE_HOME, join(home, '.local', 'state')),
    'omarchy',
    'toggles',
    'hypr'
  )
}

const TRANSPARENCY_COMMAND = 'omarchy-hyprland-window-transparency'

/** Whether this Omarchy has the Window Opacity choice (4.5 and later ship its command). */
function omarchyHasWindowOpacity(env: NodeJS.ProcessEnv, home: string): boolean {
  const roots = [
    env.OMARCHY_PATH,
    join(xdgDir(env.XDG_DATA_HOME, join(home, '.local', 'share')), 'omarchy'),
    fromHost('/usr/share/omarchy'),
  ].filter((root): root is string => typeof root === 'string' && root.startsWith('/'))
  if (roots.some((root) => existsSync(join(root, 'bin', TRANSPARENCY_COMMAND)))) return true
  return (envPath(env) ?? '')
    .split(delimiter)
    .some((dir) => dir.startsWith('/') && existsSync(join(dir, TRANSPARENCY_COMMAND)))
}

/**
 * Omarchy's Window Opacity, read the way its own command reads it: `window-opaque.lua` is
 * Opaque, otherwise `window-glassy.lua` is Glassy, otherwise Transparent, its default. Null when
 * this is not an Omarchy with that choice.
 */
export function readOmarchyWindowOpacity(
  env: NodeJS.ProcessEnv,
  home: string
): WindowOpacity | null {
  if (!omarchyHasWindowOpacity(env, home)) return null
  const toggles = omarchyTogglesDir(env, home)
  if (existsSync(join(toggles, 'window-opaque.lua'))) return 'opaque'
  if (existsSync(join(toggles, 'window-glassy.lua'))) return 'glassy'
  return 'transparent'
}

/** Fades this shell's windows. `refresh` re-finds them (a window opened since). */
export type WindowOpacityApplier = Readonly<{
  apply(level: WindowOpacityLevel): Promise<void>
  /** The window's focus, for helpers that fade focused and unfocused windows themselves. */
  setFocused?(focused: boolean): void
  /** Calls `onWindowOpened` when the desktop maps a new window; returns the unsubscribe. */
  watchWindows?(onWindowOpened: () => void): () => void
  /**
   * True where the helper makes the window see-through and the page paints the level itself
   * (macOS, Windows): the window is not faded, and the page's fills carry the opacity.
   */
  layers?: boolean
}>

type Exec = (
  command: string,
  args: readonly string[]
) => Promise<Readonly<{ code: number; stdout: string }>>

const execCommand: Exec = (command, args) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: withTelemetryOptOut(process.env) },
      (error, stdout) => {
        const code =
          error === null ? 0 : typeof error.code === 'number' ? error.code : error.code ? 127 : 1
        resolve({ code, stdout: String(stdout ?? '') })
      }
    )
  })

const ADDRESS = /^0x[0-9a-f]+$/i

/** A Hyprland value: at most three decimals, as Omarchy writes them. */
const hyprNumber = (value: number) => String(Math.round(value * 1000) / 1000)

/**
 * Hyprland: set `opacity`, `opacity_inactive` and `no_blur` on every window this process owns.
 * Hyprland 0.55 and later take the Lua dispatcher (`hl.dsp.window.set_prop`); older releases the
 * `setprop` dispatcher, tried when the Lua one is refused. A value set this way outranks window
 * rules, so an explicit pick wins over Omarchy's own rules, and it survives `hyprctl reload`.
 */
export function createHyprlandOpacityApplier(options: {
  pids: readonly number[]
  env: NodeJS.ProcessEnv
  exec?: Exec
  connect?: (path: string) => Socket
  log?: (line: string) => void
}): WindowOpacityApplier {
  const exec = options.exec ?? execCommand
  const pids = new Set(options.pids)

  async function windows(): Promise<string[]> {
    const listed = await exec('hyprctl', ['clients', '-j'])
    if (listed.code !== 0) throw new Error('hyprctl clients failed')
    const clients: unknown = JSON.parse(listed.stdout)
    if (!Array.isArray(clients)) return []
    return clients.flatMap((client: unknown) => {
      const { address, pid } = (client ?? {}) as { address?: unknown; pid?: unknown }
      return typeof address === 'string' && ADDRESS.test(address) && pids.has(Number(pid))
        ? [address]
        : []
    })
  }

  async function setProp(address: string, prop: string, value: string, legacy: string[]) {
    const lua = `hl.dsp.window.set_prop({ window = "address:${address}", prop = "${prop}", value = "${value}" })`
    const modern = await exec('hyprctl', ['dispatch', lua])
    if (modern.code === 0 && !/error|invalid|expected/i.test(modern.stdout)) return
    const old = await exec('hyprctl', ['dispatch', 'setprop', `address:${address}`, ...legacy])
    if (old.code !== 0 || /error|invalid/i.test(old.stdout))
      throw new Error(`hyprctl could not set ${prop}`)
  }

  return {
    async apply(level) {
      for (const address of await windows()) {
        await setProp(address, 'opacity', hyprNumber(level.active), [
          'alpha',
          hyprNumber(level.active),
        ])
        await setProp(address, 'opacity_inactive', hyprNumber(level.inactive), [
          'alphainactive',
          hyprNumber(level.inactive),
        ])
        // Glassy takes Hyprland's blur where the desktop has it on (Omarchy's Glassy turns it
        // on); the other levels keep it off, even while the desktop blurs other windows.
        await setProp(address, 'no_blur', level.blur ? 'false' : 'true', [
          'noblur',
          level.blur ? '0' : '1',
        ])
      }
    },
    watchWindows(onWindowOpened) {
      const signature = options.env.HYPRLAND_INSTANCE_SIGNATURE
      if (!signature || signature.includes('/')) return () => undefined
      const runtime = options.env.XDG_RUNTIME_DIR
      const candidates = [
        ...(runtime ? [join(runtime, 'hypr', signature, '.socket2.sock')] : []),
        join('/tmp', 'hypr', signature, '.socket2.sock'),
      ]
      const path = candidates.find((candidate) => existsSync(candidate))
      if (!path) return () => undefined
      let socket: Socket
      try {
        socket = (options.connect ?? ((at) => createConnection(at)))(path)
      } catch {
        return () => undefined
      }
      let buffered = ''
      socket.on('error', (error) => options.log?.(`window opacity: hyprland events: ${error}`))
      socket.on('data', (chunk) => {
        buffered += String(chunk)
        const lines = buffered.split('\n')
        buffered = lines.pop() ?? ''
        if (lines.some((line) => line.startsWith('openwindow>>'))) onWindowOpened()
      })
      return () => socket.destroy()
    },
  }
}

export type WindowOpacityHost = Readonly<{
  snapshot(): Promise<WindowOpacitySnapshot>
  /** Re-read the stored pick (after a preferences save) and apply it. */
  refresh(): Promise<WindowOpacitySnapshot>
  /** The native window's focus, for helpers that fade focused and unfocused windows apart. */
  setFocused(focused: boolean): void
  /**
   * A window this shell just constructed (a pop-out, adea#404): give it the current level. The
   * helpers only reach the windows present when they run, and the same level is not re-sent, so
   * a window opened later would otherwise keep its default, opaque background.
   */
  windowOpened(): Promise<void>
  dispose(): void
}>

export type WindowOpacityHostOptions = Readonly<{
  platform: string
  env: NodeJS.ProcessEnv
  home: string
  /** The workspace preferences file holding `windowOpacity`. */
  preferencesFile: string
  /** The native fader for this platform; absent, the row is not offered. */
  applier?: WindowOpacityApplier
  publish(event: string, payload: unknown): void
  log?: (line: string) => void
  /** Reads the desktop's choice; defaults to Omarchy's on Linux. */
  readSystem?: () => WindowOpacity | null
  debounceMs?: number
}>

/**
 * The applier for this session: Hyprland on Linux, the native helper on macOS and Windows.
 * `native` is the platform helper from window-opacity-native.ts, loaded lazily by the caller.
 */
export function windowOpacityApplierFor(options: {
  platform: string
  env: NodeJS.ProcessEnv
  pids: readonly number[]
  native?: WindowOpacityApplier
  log?: (line: string) => void
}): WindowOpacityApplier | undefined {
  if (options.platform === 'linux') {
    return options.env.HYPRLAND_INSTANCE_SIGNATURE
      ? createHyprlandOpacityApplier({ pids: options.pids, env: options.env, log: options.log })
      : undefined
  }
  return options.native
}

const sameSnapshot = (a: WindowOpacitySnapshot, b: WindowOpacitySnapshot) =>
  a.choice === b.choice &&
  a.system === b.system &&
  a.systemSource === b.systemSource &&
  a.effective === b.effective &&
  a.transparency === b.transparency &&
  a.glass === b.glass &&
  a.available === b.available &&
  a.layers === b.layers &&
  a.focused === b.focused

/**
 * Keeps the window at the person's level: the stored pick, else the desktop's choice. Watches
 * Omarchy's toggles so a change in its menu reaches a running Adea, applies the level to windows
 * Hyprland maps later, and publishes `window-opacity-changed` whenever the snapshot changes.
 */
export function createWindowOpacityHost(options: WindowOpacityHostOptions): WindowOpacityHost {
  const readSystem =
    options.readSystem ??
    (() =>
      options.platform === 'linux' ? readOmarchyWindowOpacity(options.env, options.home) : null)
  const debounceMs = options.debounceMs ?? 150
  const applier = options.applier
  let last: WindowOpacitySnapshot | undefined
  let applied: string | undefined
  let transparency: number | null = null
  let glass: number | null = null
  let focused = true
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let queue: Promise<unknown> = Promise.resolve()
  const watchers: FSWatcher[] = []

  function read(): WindowOpacitySnapshot {
    const choice = readWindowOpacityChoice(options.preferencesFile)
    const system = readSystem()
    transparency = readWindowTransparency(options.preferencesFile)
    glass = readWindowGlass(options.preferencesFile)
    return {
      choice,
      system,
      systemSource: system === null ? null : 'omarchy',
      effective: effectiveWindowOpacity(choice, system),
      transparency: transparentLevel(transparency).active,
      glass: glassLevel(glass).active,
      available: applier !== undefined,
      layers: applier?.layers === true,
      focused,
    }
  }

  async function apply(level: WindowOpacity, force: boolean) {
    if (!applier || disposed) return
    // A window nobody faded is already opaque: leave it alone until something asks otherwise.
    if (!force && applied === undefined && level === 'opaque' && options.platform !== 'linux')
      return
    const values =
      level === 'transparent'
        ? transparentLevel(transparency)
        : level === 'glassy'
          ? glassLevel(glass)
          : WINDOW_OPACITY_LEVELS[level]
    const key = `${level}:${values.active}:${values.inactive}`
    if (!force && applied === key) return
    try {
      await applier.apply(values)
      applied = key
    } catch (error) {
      options.log?.(`window opacity: could not apply ${level}: ${String(error)}`)
    }
  }

  // Applies run one at a time, in order, so the last one to land is the latest level.
  const enqueue = (level: WindowOpacity, force = false) =>
    (queue = queue.then(() => apply(level, force)).catch(() => undefined))

  async function refresh(): Promise<WindowOpacitySnapshot> {
    const next = read()
    if (disposed) return next
    watchToggles()
    const changed = last === undefined || !sameSnapshot(last, next)
    const first = last === undefined
    last = next
    await enqueue(next.effective)
    // Applying takes a moment: what is said after it is the state by then, so a focus change or a
    // newer pick made meanwhile is not followed by the older one.
    if (changed && !first) options.publish(WINDOW_OPACITY_CHANGED_EVENT, last)
    return last
  }

  function schedule() {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void refresh()
    }, debounceMs)
  }

  function watchToggles() {
    for (const watcher of watchers.splice(0)) watcher.close()
    if (options.platform !== 'linux' || options.readSystem) return
    // The toggles folder appears with the first non-default pick; until then watch its parent.
    const toggles = omarchyTogglesDir(options.env, options.home)
    const path = [toggles, join(toggles, '..'), join(toggles, '..', '..')].find((candidate) =>
      existsSync(candidate)
    )
    if (!path) return
    try {
      const watcher = watch(path, { persistent: false }, () => schedule())
      watcher.on('error', () => undefined)
      watchers.push(watcher)
    } catch (error) {
      options.log?.(`window opacity: cannot watch ${path}: ${String(error)}`)
    }
  }

  const stopWindows = applier?.watchWindows?.(() => {
    // A newly mapped window starts at Hyprland's rules: give it the level too.
    if (last) void enqueue(last.effective, true)
  })

  return {
    async snapshot() {
      if (last === undefined) return refresh()
      return last
    },
    refresh,
    setFocused(next) {
      applier?.setFocused?.(next)
      if (next === focused) return
      focused = next
      // A layered page paints the focused pane's lift only while the window has focus.
      if (last && applier?.layers) {
        last = { ...last, focused }
        options.publish(WINDOW_OPACITY_CHANGED_EVENT, last)
      }
    },
    async windowOpened() {
      const current = last ?? (await refresh())
      if (disposed) return
      // Same rule as a first apply: a never-faded macOS or Windows shell stays untouched at Opaque.
      if (current.effective === 'opaque' && applied === undefined && options.platform !== 'linux')
        return
      await enqueue(current.effective, true)
    },
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      for (const watcher of watchers.splice(0)) watcher.close()
      stopWindows?.()
    },
  }
}
