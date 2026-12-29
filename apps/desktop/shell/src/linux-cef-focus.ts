// Linux X11/XWayland CEF focus forwarding.
//
// On Linux, Electrobun embeds CEF inside an outer X11 window (`CefWindowInfo::SetAsChild`), which
// creates a nested Chromium/Aura child window. When a tiling compositor (Hyprland with
// `input:follow_mouse = 1`) focuses the outer window on hover, Electrobun emits `BrowserWindow`'s
// `focus` event without forwarding X11 input focus to CEF's child window, leaving the page blurred
// until clicked.
//
// When Electrobun reports `focus`, we forward X11 input focus to the deepest viewable child of our
// own X11 window. Moving focus from the outer window into its child causes X11 to deliver a
// `FocusOut (NotifyInferior)` to the outer window, which Electrobun surfaces as `blur`; we ignore
// that blur while X11 input focus remains inside the same Adea window's subtree.
import { CString, dlopen, FFIType, ptr, read, type Pointer } from 'bun:ffi'

const X11_POINTER_ROOT = 1n
const X11_IS_VIEWABLE = 2
const X11_REVERT_TO_PARENT = 2
const X11_CURRENT_TIME = 0n
// LP64 Linux `XWindowAttributes`: 136 bytes, `int map_state` at byte offset 92.
const XWINDOW_ATTRIBUTES_BYTES = 136
const XWINDOW_ATTRIBUTES_MAP_STATE_OFFSET = 92
const MAX_TREE_DEPTH = 16

export type X11WindowClassHint = Readonly<{
  resName?: string
  resClass?: string
}>

export type LinuxX11FocusBackend = Readonly<{
  rootChildren(): readonly bigint[] | undefined
  hasTitle(window: bigint, title: string): boolean
  /** Current X11 input focus window (`0n` = None, `1n` = PointerRoot), or undefined on failure. */
  getInputFocus(): bigint | undefined
  /** Direct parent and children (bottom-to-top) of `window`, or undefined on failure. */
  queryTree(window: bigint): Readonly<{ parent: bigint; children: readonly bigint[] }> | undefined
  /** Whether `window` is mapped and viewable (`map_state === IsViewable`). */
  isViewable(window: bigint): boolean
  /** The window's `WM_CLASS` hint, or undefined if unset/unreadable. */
  getClassHint(window: bigint): X11WindowClassHint | undefined
  /** Move X11 input focus to `window` (`RevertToParent`, `CurrentTime`). */
  setInputFocus(window: bigint): boolean
  dispose?(): void
}>

export type LinuxCefFocusForwarder = Readonly<{
  construct<T>(
    key: string,
    title: string,
    create: (options: { title: string; hidden?: boolean }) => T
  ): T
  /** A delayed callback for another window must not update shell focus state. */
  shouldIgnoreFocus(windowKey: string): boolean
  /** Called from a BrowserWindow's `focus` event; forwards X11 focus into its CEF child window. */
  onWindowFocus(windowKey: string): boolean
  /**
   * Called at the start of a BrowserWindow's `blur` event. Returns true when X11 input focus is
   * still inside this window's own subtree (the `NotifyInferior` FocusOut produced by forwarding
   * focus to the CEF child), so the caller keeps the window marked focused.
   */
  shouldIgnoreBlur(windowKey: string): boolean
  /** Drops remembered X11 window state when a window closes. */
  windowClosed(windowKey: string): void
  dispose(): void
}>

/** Matches Adea's X11 `WM_CLASS` values (`Adea`, `Adea-dev`, `Adea(Dev)-dev`, …). */
export function isAdeaWindowClass(hint: X11WindowClassHint | undefined): boolean {
  if (!hint) return false
  return [hint.resName, hint.resClass].some((value) =>
    typeof value === 'string' ? value.trim().toLowerCase().startsWith('adea') : false
  )
}

function findDeepestViewableChild(
  x11: LinuxX11FocusBackend,
  outerWindow: bigint
): bigint | undefined {
  let current = outerWindow
  for (let depth = 0; depth < MAX_TREE_DEPTH; depth += 1) {
    const tree = x11.queryTree(current)
    if (!tree || tree.children.length === 0) break
    let next: bigint | undefined
    // XQueryTree orders children bottom-to-top; pick the topmost viewable child.
    for (let i = tree.children.length - 1; i >= 0; i -= 1) {
      const child = tree.children[i]!
      if (child > X11_POINTER_ROOT && x11.isViewable(child)) {
        next = child
        break
      }
    }
    if (!next) break
    current = next
  }
  return current === outerWindow ? undefined : current
}

function isDescendantOrSelf(
  x11: LinuxX11FocusBackend,
  candidate: bigint,
  ancestor: bigint
): boolean {
  if (candidate <= X11_POINTER_ROOT || ancestor <= X11_POINTER_ROOT) return false
  let current = candidate
  for (let depth = 0; depth < MAX_TREE_DEPTH; depth += 1) {
    if (current === ancestor) return true
    const parent = x11.queryTree(current)?.parent
    if (!parent || parent <= X11_POINTER_ROOT || parent === current) return false
    current = parent
  }
  return false
}

/**
 * Coordinates forwarding X11 input focus from Electrobun's outer window to CEF's embedded child
 * window on Linux, and filtering the resulting `NotifyInferior` blur. A no-op without a backend.
 */
export function createLinuxCefFocusForwarder(
  x11: LinuxX11FocusBackend | undefined
): LinuxCefFocusForwarder {
  const outerByWindow = new Map<string, bigint>()
  let disposed = false
  return {
    construct(key, title, create) {
      if (!x11 || disposed) return create({ title })
      // Electrobun exposes a wrapper pointer, not the XID. Match only the new
      // hidden outer by its one-use title, before the first focus callback.
      outerByWindow.delete(key)
      const before = x11.rootChildren()
      if (!before) return create({ title })
      const marker = `Adea-${crypto.randomUUID()}`
      const window = create({ title: marker, hidden: true })
      const native = window as { setTitle(title: string): void; show(): void }
      try {
        const matches = x11
          .rootChildren()
          ?.filter(
            (id) =>
              !before.includes(id) &&
              !x11.isViewable(id) &&
              isAdeaWindowClass(x11.getClassHint(id)) &&
              x11.hasTitle(id, marker)
          )
        if (matches?.length === 1) outerByWindow.set(key, matches[0]!)
      } finally {
        native.setTitle(title)
        native.show()
      }
      return window
    },
    shouldIgnoreFocus(windowKey) {
      if (disposed) return true
      const outer = outerByWindow.get(windowKey)
      if (!outer || !x11) return false
      const focused = x11.getInputFocus()
      return focused !== undefined && !isDescendantOrSelf(x11, focused, outer)
    },
    onWindowFocus(windowKey) {
      const outer = outerByWindow.get(windowKey)
      if (!x11 || !outer || x11.getInputFocus() !== outer) return false
      if (!isAdeaWindowClass(x11.getClassHint(outer))) return false
      const target = findDeepestViewableChild(x11, outer)
      if (!target || !isDescendantOrSelf(x11, target, outer) || x11.getInputFocus() !== outer)
        return false
      return x11.setInputFocus(target)
    },
    shouldIgnoreBlur(windowKey) {
      if (!x11) return false
      const outer = outerByWindow.get(windowKey)
      if (!outer) return false
      const focused = x11.getInputFocus()
      if (!focused || focused <= X11_POINTER_ROOT) return false
      return isDescendantOrSelf(x11, focused, outer)
    },
    windowClosed(windowKey) {
      outerByWindow.delete(windowKey)
    },
    dispose() {
      if (disposed) return
      disposed = true
      outerByWindow.clear()
      x11?.dispose?.()
    },
  }
}

/**
 * Opens an X11 backend for Linux CEF focus forwarding, or returns undefined on other platforms,
 * non-CEF renderers, headless sessions without `DISPLAY`, or systems without `libX11.so.6`.
 */
export function linuxX11FocusBackend(options: {
  platform?: NodeJS.Platform
  renderer: 'native' | 'cef'
  displayName?: string
  library?: string
  log: (line: string) => void
}): LinuxX11FocusBackend | undefined {
  if ((options.platform ?? process.platform) !== 'linux') return undefined
  if (options.renderer !== 'cef') return undefined
  const displayName = options.displayName ?? process.env.DISPLAY
  if (!displayName) return undefined
  try {
    const x11 = dlopen(options.library ?? 'libX11.so.6', {
      XOpenDisplay: { args: [FFIType.ptr], returns: FFIType.ptr },
      XCloseDisplay: { args: [FFIType.ptr], returns: FFIType.i32 },
      XDefaultRootWindow: { args: [FFIType.ptr], returns: FFIType.u64 },
      XFetchName: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      XGetInputFocus: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      XQueryTree: {
        args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      XGetWindowAttributes: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      XGetClassHint: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      XSetInputFocus: {
        args: [FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.u64],
        returns: FFIType.i32,
      },
      XFlush: { args: [FFIType.ptr], returns: FFIType.i32 },
      XFree: { args: [FFIType.ptr], returns: FFIType.i32 },
    }).symbols

    const displayBytes = Buffer.from(`${displayName}\0`, 'utf8')
    let display = x11.XOpenDisplay(ptr(displayBytes)) as Pointer | null
    if (!display) return undefined

    return {
      rootChildren() {
        if (!display) return undefined
        return this.queryTree(BigInt(x11.XDefaultRootWindow(display)))?.children
      },
      hasTitle(window, title) {
        if (!display) return false
        const name = new BigUint64Array(1)
        if (!x11.XFetchName(display, window, ptr(name)) || !name[0]) return false
        const handle = Number(name[0]) as Pointer
        try {
          return new CString(handle).toString() === title
        } finally {
          x11.XFree(handle)
        }
      },
      getInputFocus() {
        if (!display) return undefined
        const win = new BigUint64Array(1)
        const revert = new Int32Array(1)
        x11.XGetInputFocus(display, ptr(win), ptr(revert))
        return win[0]
      },
      queryTree(window) {
        if (!display) return undefined
        const root = new BigUint64Array(1)
        const parent = new BigUint64Array(1)
        const childrenPtrBuf = new BigUint64Array(1)
        const count = new Uint32Array(1)
        if (
          !x11.XQueryTree(display, window, ptr(root), ptr(parent), ptr(childrenPtrBuf), ptr(count))
        )
          return undefined
        const childrenPtr = childrenPtrBuf[0] ? (Number(childrenPtrBuf[0]) as Pointer) : null
        const n = count[0] ?? 0
        const children: bigint[] = []
        try {
          if (childrenPtr && n > 0) {
            for (let i = 0; i < n; i += 1) children.push(BigInt(read.u64(childrenPtr, i * 8)))
          }
        } finally {
          if (childrenPtr) x11.XFree(childrenPtr)
        }
        return { parent: parent[0] ?? 0n, children }
      },
      isViewable(window) {
        if (!display) return false
        const attrs = new Uint8Array(XWINDOW_ATTRIBUTES_BYTES)
        if (!x11.XGetWindowAttributes(display, window, ptr(attrs))) return false
        const view = new DataView(attrs.buffer, attrs.byteOffset, attrs.byteLength)
        return view.getInt32(XWINDOW_ATTRIBUTES_MAP_STATE_OFFSET, true) === X11_IS_VIEWABLE
      },
      getClassHint(window) {
        if (!display) return undefined
        const hint = new BigUint64Array(2)
        if (!x11.XGetClassHint(display, window, ptr(hint))) return undefined
        const namePtr = hint[0] ? (Number(hint[0]) as Pointer) : null
        const classPtr = hint[1] ? (Number(hint[1]) as Pointer) : null
        try {
          return {
            ...(namePtr ? { resName: new CString(namePtr).toString() } : {}),
            ...(classPtr ? { resClass: new CString(classPtr).toString() } : {}),
          }
        } finally {
          if (namePtr) x11.XFree(namePtr)
          if (classPtr) x11.XFree(classPtr)
        }
      },
      setInputFocus(window) {
        if (!display) return false
        x11.XSetInputFocus(display, window, X11_REVERT_TO_PARENT, X11_CURRENT_TIME)
        x11.XFlush(display)
        return true
      },
      dispose() {
        if (!display) return
        const handle = display
        display = null
        x11.XCloseDisplay(handle)
      },
    }
  } catch (error) {
    options.log(
      `linux CEF focus forwarder unavailable: ${error instanceof Error ? error.message : String(error)}`
    )
    return undefined
  }
}
