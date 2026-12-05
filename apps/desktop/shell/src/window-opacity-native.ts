// Appearance › Window Opacity on macOS and Windows (window-opacity.ts has the policy).
//
// - macOS layers the page: the window turns see-through (not opaque, a clear background, and the
//   web view drawing no background of its own) and the page paints its fills at the level's
//   opacity, a step stronger under the focused pane (`layers`). Glass also puts a behind-window
//   NSVisualEffectView under the page, so the blurred desktop shows through (the window server's
//   `CGSSetWindowBackgroundBlurRadius` blurs nothing on macOS 27). AppKit changes go to the main
//   thread through `setValuesForKeysWithDictionary:` (the shell's code does not run on AppKit's
//   thread, and `performSelectorOnMainThread:` carries one object) or an NSInvocation.
// - Windows layers the page too, now that it renders with WebView2: the web view is created with a
//   clear default background (`WEBVIEW2_DEFAULT_BACKGROUND_COLOR`, set before the window exists)
//   and the window composes per-pixel alpha (`DwmEnableBlurBehindWindow` with an empty region:
//   transparency, no blur), over a host window filled black (Electrobun never paints it, and DWM
//   keeps it white otherwise). Glass adds the system's acrylic backdrop behind the page
//   (`DWMWA_SYSTEMBACKDROP_TYPE` = transient window, over a frame extended into the whole client
//   area; Windows 11 22H2 and later). The whole-window fade (`WS_EX_LAYERED`) is gone: DWM draws no
//   backdrop behind a layered window.
import { CString, dlopen, FFIType, JSCallback, ptr, type Pointer } from 'bun:ffi'

import type { WindowOpacityApplier, WindowOpacityLevel } from './window-opacity'

const cString = (text: string) => ptr(Buffer.from(`${text}\0`, 'utf8'))

function pointer(value: Pointer | bigint | number | null): Pointer | null {
  if (value === null || value === 0 || value === 0n) return null
  if (typeof value === 'bigint') {
    const address = Number(value)
    // Tagged pointers (small NSStrings and NSNumbers, method signatures) have the high bit set:
    // past 2^53, so they stay bigints, which Bun's FFI takes back as pointer arguments.
    return (Number.isSafeInteger(address) ? address : value) as Pointer
  }
  return value as Pointer
}

/** An object pointer as the bytes of one invocation argument. */
const objectArgument = (value: Pointer) => new BigUint64Array([BigInt(value)])

const LIBOBJC = '/usr/lib/libobjc.A.dylib'
const APPKIT = '/System/Library/Frameworks/AppKit.framework/AppKit'
const FOUNDATION = '/System/Library/Frameworks/Foundation.framework/Foundation'
// NSVisualEffectView and NSView constants: behind-window blending, the window-background
// material, always active (Omarchy's Glass looks the same focused or not), sized with its parent.
const VISUAL_EFFECT_BEHIND_WINDOW = 0
const VISUAL_EFFECT_UNDER_WINDOW_BACKGROUND = 21
const VISUAL_EFFECT_ACTIVE = 1
const VIEW_WIDTH_SIZABLE = 2
const VIEW_HEIGHT_SIZABLE = 16
const WINDOW_BELOW = -1

function macApplier(log?: (line: string) => void): WindowOpacityApplier {
  // Loading the frameworks registers their classes with the runtime. Bun's dlopen
  // refuses an empty symbol map, so each load names one symbol it never calls.
  dlopen(FOUNDATION, { NSLog: { args: [FFIType.ptr], returns: FFIType.void } })
  dlopen(APPKIT, { NSApplicationMain: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } })
  const base = dlopen(LIBOBJC, {
    objc_getClass: { args: [FFIType.ptr], returns: FFIType.ptr },
    sel_registerName: { args: [FFIType.ptr], returns: FFIType.ptr },
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    objc_autoreleasePoolPush: { args: [], returns: FFIType.ptr },
    objc_autoreleasePoolPop: { args: [FFIType.ptr], returns: FFIType.void },
  })
  const withPointer = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  })
  const withTwoPointers = dlopen(LIBOBJC, {
    objc_msgSend: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.ptr,
    },
  })
  const withIndex = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
  })
  const withDouble = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.f64], returns: FFIType.ptr },
  })
  const withArgument = dlopen(LIBOBJC, {
    objc_msgSend: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.i64],
      returns: FFIType.void,
    },
  })
  const integer = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i64 },
  })
  const withPointerInteger = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i64 },
  })
  const perform = dlopen(LIBOBJC, {
    objc_msgSend: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.bool],
      returns: FFIType.void,
    },
  })

  const cls = (name: string) => {
    const found = pointer(base.symbols.objc_getClass(cString(name)))
    if (!found) throw new Error(`window opacity: ${name} is unavailable`)
    return found
  }
  const selectors = new Map<string, Pointer>()
  const sel = (name: string) => {
    let found = selectors.get(name)
    if (!found) {
      found = pointer(base.symbols.sel_registerName(cString(name))) ?? undefined
      if (!found) throw new Error(`window opacity: ${name} is unavailable`)
      selectors.set(name, found)
    }
    return found
  }
  // BOOL comes back in the low byte only.
  const responds = (target: Pointer, name: string) =>
    (Number(
      withPointerInteger.symbols.objc_msgSend(target, sel('respondsToSelector:'), sel(name))
    ) &
      0xff) !==
    0
  const send = (target: Pointer, name: string) =>
    pointer(base.symbols.objc_msgSend(target, sel(name)))
  const number = (value: number) =>
    pointer(withDouble.symbols.objc_msgSend(cls('NSNumber'), sel('numberWithDouble:'), value))
  const string = (text: string) =>
    pointer(
      withPointer.symbols.objc_msgSend(cls('NSString'), sel('stringWithUTF8String:'), cString(text))
    )

  // AppKit's objects are only changed on its own thread: a property goes over as a one-key
  // dictionary (`setValuesForKeysWithDictionary:`), anything else as an NSInvocation run there.
  const onMain = (target: Pointer, name: string, argument: Pointer | null = null) =>
    perform.symbols.objc_msgSend(
      target,
      sel('performSelectorOnMainThread:withObject:waitUntilDone:'),
      sel(name),
      argument,
      false
    )
  const set = (target: Pointer, key: string, value: Pointer | null) => {
    const name = string(key)
    if (!value || !name) return
    const values = pointer(
      withTwoPointers.symbols.objc_msgSend(
        cls('NSDictionary'),
        sel('dictionaryWithObject:forKey:'),
        value,
        name
      )
    )
    if (values) onMain(target, 'setValuesForKeysWithDictionary:', values)
  }
  /** An invocation of `name` on `target`; each argument is the bytes of one C argument. */
  const invocation = (target: Pointer, name: string, args: (BigInt64Array | BigUint64Array)[]) => {
    const signature = pointer(
      withPointer.symbols.objc_msgSend(target, sel('methodSignatureForSelector:'), sel(name))
    )
    if (!signature) return null
    const call = pointer(
      withPointer.symbols.objc_msgSend(
        cls('NSInvocation'),
        sel('invocationWithMethodSignature:'),
        signature
      )
    )
    if (!call) return null
    withPointer.symbols.objc_msgSend(call, sel('setTarget:'), target)
    withPointer.symbols.objc_msgSend(call, sel('setSelector:'), sel(name))
    args.forEach((bytes, index) =>
      withArgument.symbols.objc_msgSend(
        call,
        sel('setArgument:atIndex:'),
        ptr(bytes),
        BigInt(index + 2)
      )
    )
    send(call, 'retainArguments')
    return call
  }

  // Glass on macOS: the window server's own blur (`CGSSetWindowBackgroundBlurRadius`) draws
  // nothing on macOS 27, so a behind-window vibrancy view sits under the page and the page,
  // not the window, fades. What shows through is the blurred desktop, as on Hyprland.
  const backdrops = new Map<number, Pointer>()
  const addBackdrop = (window: Pointer, content: Pointer) => {
    const missing = (step: string) => {
      log?.(`window opacity: no glass backdrop (${step})`)
      return undefined
    }
    const parent = send(content, 'superview')
    if (!parent) return missing('content view has no superview')
    // The content's frame as an NSValue (Bun's FFI passes no structs): read here, set there.
    const frame = pointer(
      withPointer.symbols.objc_msgSend(content, sel('valueForKey:'), string('frame'))
    )
    if (!frame) return missing('content frame')
    const view = send(cls('NSVisualEffectView'), 'alloc')
    const backdrop = view ? send(view, 'init') : null
    if (!backdrop) return missing('NSVisualEffectView')
    set(backdrop, 'frame', frame)
    set(backdrop, 'blendingMode', number(VISUAL_EFFECT_BEHIND_WINDOW))
    set(backdrop, 'material', number(VISUAL_EFFECT_UNDER_WINDOW_BACKGROUND))
    set(backdrop, 'state', number(VISUAL_EFFECT_ACTIVE))
    set(backdrop, 'autoresizingMask', number(VIEW_WIDTH_SIZABLE | VIEW_HEIGHT_SIZABLE))
    // Under the content, in its parent (the window's frame view), on AppKit's thread.
    const insert = invocation(parent, 'addSubview:positioned:relativeTo:', [
      objectArgument(backdrop),
      new BigInt64Array([BigInt(WINDOW_BELOW)]),
      objectArgument(content),
    ])
    if (!insert) return missing('addSubview:positioned:relativeTo: invocation')
    onMain(insert, 'invoke')
    const rect = new Float64Array(4)
    withArgument.symbols.objc_msgSend(
      frame,
      sel('getValue:size:'),
      ptr(rect),
      BigInt(rect.byteLength)
    )
    log?.(`window opacity: glass backdrop under a ${rect[2]}x${rect[3]} page`)
    return backdrop
  }
  const removeBackdrop = (backdrop: Pointer) => {
    onMain(backdrop, 'removeFromSuperview')
    onMain(backdrop, 'release')
  }

  // The page's web views (WKWebView, found by class under the content view, a few levels deep).
  const webViews = (root: Pointer): Pointer[] => {
    const kind = pointer(base.symbols.objc_getClass(cString('WKWebView')))
    if (!kind) return []
    const found: Pointer[] = []
    const visit = (view: Pointer, depth: number) => {
      if (
        (Number(withPointerInteger.symbols.objc_msgSend(view, sel('isKindOfClass:'), kind)) &
          0xff) !==
        0
      ) {
        found.push(view)
        return
      }
      if (depth >= 6) return
      const children = send(view, 'subviews')
      const count = children ? Number(integer.symbols.objc_msgSend(children, sel('count'))) : 0
      for (let index = 0; index < count; index++) {
        const child = pointer(
          withIndex.symbols.objc_msgSend(children as Pointer, sel('objectAtIndex:'), BigInt(index))
        )
        if (child) visit(child, depth + 1)
      }
    }
    visit(root, 0)
    return found
  }

  /**
   * See-through (the page paints the level) or solid, for one window and its web views. False
   * while the window has no web view yet: the caller tries again once the page is attached.
   */
  const seeThrough = (window: Pointer, content: Pointer, on: boolean): boolean => {
    const views = webViews(content)
    if (views.length === 0) return false
    set(window, 'opaque', number(on ? 0 : 1))
    set(
      window,
      'backgroundColor',
      send(cls('NSColor'), on ? 'clearColor' : 'windowBackgroundColor')
    )
    for (const view of views) {
      // KVC reaches WebKit's `_setDrawsBackground:`; an unknown key would throw on AppKit's thread,
      // so the setter is checked first.
      if (responds(view, '_setDrawsBackground:') || responds(view, 'setDrawsBackground:'))
        set(view, 'drawsBackground', number(on ? 0 : 1))
      else log?.('window opacity: the web view cannot drop its background')
      // Overscroll past the page edge (macOS 12 and later): clear while see-through.
      if (on && responds(view, 'setUnderPageBackgroundColor:'))
        set(view, 'underPageBackgroundColor', send(cls('NSColor'), 'clearColor'))
    }
    return true
  }

  // For the log when no web view turns up: the class names under each window's content view.
  const describeWindows = () => {
    const name = (object: Pointer) => {
      const text = send(object, 'className')
      const utf8 = text ? send(text, 'UTF8String') : null
      return utf8 ? new CString(utf8) : '?'
    }
    const names: string[] = []
    const app = send(cls('NSApplication'), 'sharedApplication')
    const windows = app ? send(app, 'windows') : null
    const count = windows ? Number(integer.symbols.objc_msgSend(windows, sel('count'))) : 0
    for (let index = 0; index < count; index++) {
      const window = pointer(
        withIndex.symbols.objc_msgSend(windows as Pointer, sel('objectAtIndex:'), BigInt(index))
      )
      const content = window ? send(window, 'contentView') : null
      const children = content ? send(content, 'subviews') : null
      const total = children ? Number(integer.symbols.objc_msgSend(children, sel('count'))) : 0
      const kids: string[] = []
      for (let child = 0; child < Math.min(total, 8); child++) {
        const view = pointer(
          withIndex.symbols.objc_msgSend(children as Pointer, sel('objectAtIndex:'), BigInt(child))
        )
        if (view) kids.push(name(view))
      }
      if (window) names.push(`${name(window)}[${content ? name(content) : '-'}: ${kids.join(',')}]`)
    }
    return names.join('; ')
  }

  const layered = new Map<number, boolean>()
  // The shell applies the level as the window comes up, often before its web view is attached:
  // a window still waiting for one is tried again, a few times a second, for up to ten seconds.
  let retry: ReturnType<typeof setTimeout> | undefined
  let retries = 0
  const layer = (level: WindowOpacityLevel) => {
    if (retry !== undefined) clearTimeout(retry)
    retry = undefined
    let waiting = false
    const see = level.active < 1
    const glass = see && level.blur
    const pool = base.symbols.objc_autoreleasePoolPush()
    try {
      const app = send(cls('NSApplication'), 'sharedApplication')
      const windows = app ? send(app, 'windows') : null
      if (!windows) return
      const count = Number(integer.symbols.objc_msgSend(windows, sel('count')))
      for (let index = 0; index < count; index++) {
        const window = pointer(
          withIndex.symbols.objc_msgSend(windows, sel('objectAtIndex:'), BigInt(index))
        )
        if (!window) continue
        // Only the app's own document windows: menus, tooltips and panels keep their look.
        // BOOL comes back in the low byte only.
        if ((Number(integer.symbols.objc_msgSend(window, sel('canBecomeMainWindow'))) & 0xff) === 0)
          continue
        const content = send(window, 'contentView')
        const id = Number(integer.symbols.objc_msgSend(window, sel('windowNumber')))
        if (!content) {
          log?.('window opacity: window has no content view')
          continue
        }
        let backdrop = backdrops.get(id)
        if (glass && !backdrop) {
          backdrop = addBackdrop(window, content) ?? undefined
          if (backdrop) backdrops.set(id, backdrop)
        } else if (!glass && backdrop) {
          removeBackdrop(backdrop)
          backdrops.delete(id)
        }
        if (layered.get(id) !== see) {
          if (seeThrough(window, content, see)) layered.set(id, see)
          else waiting = true
        }
        // The page carries the opacity; the window and its content stay whole.
        set(content, 'alphaValue', number(1))
        set(window, 'alphaValue', number(1))
      }
    } finally {
      base.symbols.objc_autoreleasePoolPop(pool)
    }
    if (!waiting) {
      retries = 0
      return
    }
    if (++retries > 40) {
      log?.(`window opacity: no web view to make see-through (${describeWindows()})`)
      retries = 0
      return
    }
    retry = setTimeout(() => layer(level), 250)
  }
  return {
    layers: true,
    async apply(level) {
      retries = 0
      layer(level)
    },
  }
}

const GWL_EXSTYLE = -20
const WS_EX_LAYERED = 0x80000
const WS_EX_TOOLWINDOW = 0x80
const LWA_ALPHA = 0x2
const GW_OWNER = 4
const WCA_ACCENT_POLICY = 19
const ACCENT_DISABLED = 0
const DWM_BB_ENABLE = 0x1
const DWM_BB_BLURREGION = 0x2
const DWMWA_SYSTEMBACKDROP_TYPE = 38
const DWMSBT_NONE = 1
const DWMSBT_TRANSIENTWINDOW = 3
const BLACK_BRUSH = 4

const wide = (text: string) => ptr(Buffer.from(`${text}\0`, 'utf16le'))

/**
 * Windows: makes the web view WebView2 is about to create draw no background of its own, so a
 * layered page can let the desktop through. Call before the window is constructed; WebView2 reads
 * the variable when it creates the view. With the window opaque the page's own fill covers it.
 */
export function prepareSeeThroughWebView(platform: string = process.platform): void {
  if (platform !== 'win32') return
  try {
    const kernel32 = dlopen('kernel32.dll', {
      SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    })
    kernel32.symbols.SetEnvironmentVariableW(
      wide('WEBVIEW2_DEFAULT_BACKGROUND_COLOR'),
      wide('00000000')
    )
    kernel32.close()
  } catch {
    // Without it the page stays opaque under Transparent and Glass; nothing else changes.
  }
}

function windowsApplier(log?: (line: string) => void): WindowOpacityApplier {
  const user32 = dlopen('user32.dll', {
    EnumWindows: { args: [FFIType.function, FFIType.i64], returns: FFIType.i32 },
    GetWindowThreadProcessId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
    IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.i32 },
    GetWindow: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
    GetWindowLongPtrW: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i64 },
    SetWindowLongPtrW: { args: [FFIType.ptr, FFIType.i32, FFIType.i64], returns: FFIType.i64 },
    SetLayeredWindowAttributes: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u8, FFIType.u32],
      returns: FFIType.i32,
    },
    SetWindowCompositionAttribute: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  })
  const dwm = dlopen('dwmapi.dll', {
    DwmEnableBlurBehindWindow: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    DwmExtendFrameIntoClientArea: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    DwmSetWindowAttribute: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
  })
  const gdi32 = dlopen('gdi32.dll', {
    CreateRectRgn: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i32],
      returns: FFIType.ptr,
    },
    DeleteObject: { args: [FFIType.ptr], returns: FFIType.i32 },
    GetStockObject: { args: [FFIType.i32], returns: FFIType.ptr },
  })
  const paint = dlopen('user32.dll', {
    GetDC: { args: [FFIType.ptr], returns: FFIType.ptr },
    ReleaseDC: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    GetClientRect: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    FillRect: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    EnumChildWindows: { args: [FFIType.ptr, FFIType.function, FFIType.i64], returns: FFIType.i32 },
    GetClassNameW: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  })
  const own = process.pid

  const topWindows = (): Pointer[] => {
    const found: Pointer[] = []
    const owner = new Uint32Array(1)
    const visit = new JSCallback(
      (hwnd: Pointer) => {
        user32.symbols.GetWindowThreadProcessId(hwnd, ptr(owner))
        if (
          owner[0] === own &&
          user32.symbols.IsWindowVisible(hwnd) &&
          pointer(user32.symbols.GetWindow(hwnd, GW_OWNER)) === null &&
          (Number(user32.symbols.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) & WS_EX_TOOLWINDOW) === 0
        )
          found.push(hwnd)
        return 1
      },
      { args: [FFIType.ptr, FFIType.i64], returns: FFIType.i32 }
    )
    try {
      if (visit.ptr) user32.symbols.EnumWindows(visit.ptr, 0)
    } finally {
      visit.close()
    }
    return found
  }

  /** Undoes the whole-window fade an older Adea left on the window. */
  const unfade = (hwnd: Pointer) => {
    const style = Number(user32.symbols.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
    if (style & WS_EX_LAYERED) {
      user32.symbols.SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA)
      user32.symbols.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, BigInt(style & ~WS_EX_LAYERED))
    }
    // ACCENT_POLICY { AccentState, AccentFlags, GradientColor, AnimationId } (four 32-bit fields)
    const policy = new Uint32Array([ACCENT_DISABLED, 0, 0, 0])
    // WINDOWCOMPOSITIONATTRIBDATA { Attrib (u32, padded), pvData (pointer), cbData (size_t) }
    const data = new BigUint64Array([
      BigInt(WCA_ACCENT_POLICY),
      BigInt(ptr(policy)),
      BigInt(policy.byteLength),
    ])
    user32.symbols.SetWindowCompositionAttribute(hwnd, ptr(data))
  }

  /**
   * Electrobun's host window never paints its client area, and DWM keeps that surface white: under
   * per-pixel alpha white adds up to white over anything. Black (alpha 0) is clear. The window and
   * its container are filled once each time the level or the focus changes; nothing else paints
   * them, and a resize keeps the fill (the page covers any new strip at once).
   */
  const clearHost = (hwnd: Pointer) => {
    const targets: Pointer[] = [hwnd]
    const name = new Uint16Array(64)
    const visit = new JSCallback(
      (child: Pointer) => {
        const length = paint.symbols.GetClassNameW(child, ptr(name), name.length)
        if (Buffer.from(name.buffer, 0, length * 2).toString('utf16le') === 'ContainerViewClass')
          targets.push(child)
        return 1
      },
      { args: [FFIType.ptr, FFIType.i64], returns: FFIType.i32 }
    )
    try {
      if (visit.ptr) paint.symbols.EnumChildWindows(hwnd, visit.ptr, 0)
    } finally {
      visit.close()
    }
    const black = gdi32.symbols.GetStockObject(BLACK_BRUSH)
    const rect = new Int32Array(4)
    for (const target of targets) {
      const dc = pointer(paint.symbols.GetDC(target))
      if (!dc) continue
      if (paint.symbols.GetClientRect(target, ptr(rect)))
        paint.symbols.FillRect(dc, ptr(rect), black)
      paint.symbols.ReleaseDC(target, dc)
    }
  }

  /** Per-pixel alpha for the window's content: blur-behind over an empty region blurs nothing. */
  const perPixelAlpha = (hwnd: Pointer, on: boolean) => {
    const region = on ? gdi32.symbols.CreateRectRgn(0, 0, -1, -1) : null
    // DWM_BLURBEHIND { DWORD dwFlags; BOOL fEnable; HRGN hRgnBlur; BOOL fTransitionOnMaximized }
    const blur = new DataView(new ArrayBuffer(24))
    blur.setUint32(0, on ? DWM_BB_ENABLE | DWM_BB_BLURREGION : DWM_BB_ENABLE, true)
    blur.setInt32(4, on ? 1 : 0, true)
    blur.setBigUint64(8, region ? BigInt(region) : 0n, true)
    const result = dwm.symbols.DwmEnableBlurBehindWindow(hwnd, ptr(blur))
    if (region) gdi32.symbols.DeleteObject(region)
    return result
  }

  const backdrop = (hwnd: Pointer, glass: boolean) => {
    // MARGINS { left, right, top, bottom }: -1 extends the frame over the whole client area.
    const margins = new Int32Array(4).fill(glass ? -1 : 0)
    dwm.symbols.DwmExtendFrameIntoClientArea(hwnd, ptr(margins))
    const type = new Int32Array([glass ? DWMSBT_TRANSIENTWINDOW : DWMSBT_NONE])
    return dwm.symbols.DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, ptr(type), 4)
  }

  const applied = new Map<string, string>()
  let retry: ReturnType<typeof setTimeout> | undefined
  let retries = 0
  const layer = (level: WindowOpacityLevel) => {
    if (retry !== undefined) clearTimeout(retry)
    retry = undefined
    const see = level.active < 1
    const glass = see && level.blur
    const want = glass ? 'glass' : see ? 'clear' : 'solid'
    const windows = topWindows()
    for (const hwnd of windows) {
      const key = String(hwnd)
      if (see) clearHost(hwnd)
      if (applied.get(key) === want) continue
      unfade(hwnd)
      const alpha = perPixelAlpha(hwnd, see)
      const system = backdrop(hwnd, glass)
      if (alpha !== 0 || (glass && system !== 0))
        log?.(
          `window opacity: DWM refused (blur-behind 0x${(alpha >>> 0).toString(16)}, backdrop 0x${(system >>> 0).toString(16)})`
        )
      applied.set(key, want)
    }
    // The shell applies the level as the window comes up, often before it is shown.
    if (windows.length > 0 || ++retries > 40) {
      retries = 0
      return
    }
    retry = setTimeout(() => layer(level), 250)
  }
  let current: WindowOpacityLevel | undefined
  return {
    layers: true,
    async apply(level) {
      current = level
      retries = 0
      layer(level)
    },
    setFocused() {
      // Activation repaints the frame; fill the host again so nothing white creeps back.
      if (!current || current.active >= 1) return
      try {
        for (const hwnd of topWindows()) clearHost(hwnd)
      } catch {
        // The next change fills it again.
      }
    },
  }
}

/** The fader for macOS or Windows; undefined elsewhere or when the system libraries do not load. */
export function createNativeWindowOpacity(
  platform: string = process.platform,
  log?: (line: string) => void
): WindowOpacityApplier | undefined {
  try {
    if (platform === 'darwin') return macApplier(log)
    if (platform === 'win32') return windowsApplier(log)
  } catch (error) {
    log?.(`window opacity: native helper unavailable: ${String(error)}`)
  }
  return undefined
}
