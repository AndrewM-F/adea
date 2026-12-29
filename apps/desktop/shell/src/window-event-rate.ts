// How often the desktop shell looks for events where Electrobun 2.x only offers polling. While no
// Adea window has the focus it looks less often, and at full rate again from the first focus event.
//
// - Linux: Electrobun reads its windows' X11 events (resize, focus, close) on a fixed 10 ms GLib
//   timer, so the main thread wakes 100 times a second even when nothing happens. This swaps that
//   timer for a slower one. The page's own input (pointer, keys, wheel) reaches CEF on another
//   connection and is never slowed.
// - Windows: messages from the page are polled every 16 ms. The packaged main process reads the
//   interval set here (scripts/electrobun-idle-wakeups.ts).
// - macOS: nothing to slow; window events and page messages both arrive without polling.
import { dlopen, FFIType, ptr, read, type Pointer } from 'bun:ffi'
import { dirname, join } from 'node:path'

export const FOCUSED_WINDOW_EVENTS_MS = 10
export const UNFOCUSED_WINDOW_EVENTS_MS = 50
/** Focus moving between two Adea windows arrives as a blur and then a focus. */
export const UNFOCUSED_AFTER_MS = 1_000
/** The global the packaged main process reads its page message interval from (Windows). */
export const HOST_MESSAGE_POLL_MS = 'adeaHostMessagePollMs'

/** Sets the interval of the polling timer; false when it could not be changed. */
export type WindowEventTimer = (ms: number) => boolean

export type WindowEventRate = Readonly<{
  setFocused(focused: boolean): void
  /** Drops a pending slowdown when the shell is closing; later focus changes are ignored. */
  dispose(): void
}>

/** Slows the polling timer while no window has the focus. A no-op without a timer. */
export function createWindowEventRate(setInterval: WindowEventTimer | undefined): WindowEventRate {
  let current = FOCUSED_WINDOW_EVENTS_MS
  let pending: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const apply = (ms: number) => {
    if (ms !== current && setInterval?.(ms)) current = ms
  }
  return {
    setFocused(focused) {
      if (disposed || !setInterval) return
      clearTimeout(pending)
      pending = undefined
      if (focused) return apply(FOCUSED_WINDOW_EVENTS_MS)
      pending = setTimeout(() => apply(UNFOCUSED_WINDOW_EVENTS_MS), UNFOCUSED_AFTER_MS)
      pending.unref?.()
    },
    dispose() {
      disposed = true
      if (pending !== undefined) clearTimeout(pending)
      pending = undefined
    },
  }
}

const cString = (text: string) => ptr(Buffer.from(`${text}\0`, 'utf8'))
const RTLD_NOW_NOLOAD = 2 | 4

/** Electrobun's own polling timer on this platform, or undefined where this Electrobun has none we recognise. */
export function electrobunWindowEventTimer(
  log: (line: string) => void,
  wrapper = join(dirname(process.execPath), 'libNativeWrapper.so')
): WindowEventTimer | undefined {
  if (process.platform === 'win32')
    return (ms) => {
      Object.assign(globalThis, { [HOST_MESSAGE_POLL_MS]: ms })
      return true
    }
  if (process.platform !== 'linux') return undefined
  try {
    const libc = dlopen('libc.so.6', {
      dlopen: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr },
      dlsym: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    }).symbols
    const glib = dlopen('libglib-2.0.so.0', {
      g_main_context_find_source_by_funcs_user_data: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.ptr,
      },
      g_source_get_id: { args: [FFIType.ptr], returns: FFIType.u32 },
      g_source_remove: { args: [FFIType.u32], returns: FFIType.i32 },
      g_timeout_add: { args: [FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
    }).symbols
    // Only the already loaded libraries: never load a second copy.
    const address = (library: string, symbol: string): Pointer | null => {
      const handle = libc.dlopen(cString(library), RTLD_NOW_NOLOAD)
      return (handle ? libc.dlsym(handle, cString(symbol)) : null) as Pointer | null
    }
    const processEvents = address(wrapper, 'process_x11_events')
    const timeoutFuncs = address('libglib-2.0.so.0', 'g_timeout_funcs')
    if (!processEvents || !timeoutFuncs) return undefined

    let sourceId: number | undefined
    const electrobunSource = (): number | undefined => {
      const source = glib.g_main_context_find_source_by_funcs_user_data(null, timeoutFuncs, null)
      if (!source) return undefined
      // GSource starts with its GSourceCallback: { ref_count, func, data, notify }.
      const callback = read.ptr(source, 0) as Pointer
      if (!callback || read.ptr(callback, 8) !== Number(processEvents)) return undefined
      return glib.g_source_get_id(source)
    }
    return (ms) => {
      const previous = sourceId ?? electrobunSource()
      if (previous === undefined) return false
      const next = glib.g_timeout_add(ms, processEvents, null)
      if (!next) return false
      glib.g_source_remove(previous)
      sourceId = next
      return true
    }
  } catch (error) {
    log(`window event timer unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
