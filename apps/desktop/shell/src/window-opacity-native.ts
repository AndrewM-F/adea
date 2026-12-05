// Appearance › Window Opacity on macOS and Windows (window-opacity.ts has the policy). Both fade
// the whole native window, the way Hyprland does on Linux, so the page needs no see-through
// drawing of its own:
//
// - macOS: `-[NSWindow setAlphaValue:]`, delivered on the main thread through
//   `setValuesForKeysWithDictionary:` (the shell's code does not run on AppKit's thread, and
//   `performSelectorOnMainThread:` carries one object), and for Glassy the window server's
//   backdrop blur, `CGSSetWindowBackgroundBlurRadius`, the call terminals use for the same look.
//   The blur shows nothing yet: the window stays opaque (`isOpaque`), so the server draws no
//   backdrop and Glassy is a 0.75 fade alone.
// - Windows: a layered window with `SetLayeredWindowAttributes(LWA_ALPHA)`, and for Glassy the
//   DWM blur behind it (`SetWindowCompositionAttribute`, ACCENT_ENABLE_BLURBEHIND), which
//   Windows 11 does not draw behind a layered window, so Glassy there is the fade alone too.
//
// Focused and unfocused levels differ (Transparent is 0.985 focused, 0.96 not), so the shell
// passes the window's focus in and the helper re-fades on each change.
import { dlopen, FFIType, JSCallback, ptr, type Pointer } from 'bun:ffi'

import type { WindowOpacityApplier, WindowOpacityLevel } from './window-opacity'

/** Omarchy's Glassy blur is Hyprland `size = 4, passes = 2`: about a 16 px radius. */
const GLASSY_BLUR_RADIUS = 16

const cString = (text: string) => ptr(Buffer.from(`${text}\0`, 'utf8'))

function pointer(value: Pointer | bigint | number | null): Pointer | null {
  if (value === null || value === 0 || value === 0n) return null
  if (typeof value === 'bigint') {
    const address = Number(value)
    return Number.isSafeInteger(address) ? (address as Pointer) : null
  }
  return value as Pointer
}

function focusedApplier(fade: (alpha: number, blur: boolean) => void): WindowOpacityApplier {
  let level: WindowOpacityLevel | undefined
  let focused = true
  const run = () => {
    if (level) fade(focused ? level.active : level.inactive, level.blur)
  }
  return {
    async apply(next) {
      level = next
      run()
    },
    setFocused(next) {
      if (next === focused) return
      focused = next
      try {
        run()
      } catch {
        // A failed re-fade keeps the last level; the next change tries again.
      }
    },
  }
}

const LIBOBJC = '/usr/lib/libobjc.A.dylib'
const APPKIT = '/System/Library/Frameworks/AppKit.framework/AppKit'
const FOUNDATION = '/System/Library/Frameworks/Foundation.framework/Foundation'
const CORE_GRAPHICS = '/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics'

function macApplier(): WindowOpacityApplier {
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
  const integer = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i64 },
  })
  const perform = dlopen(LIBOBJC, {
    objc_msgSend: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.bool],
      returns: FFIType.void,
    },
  })
  const graphics = dlopen(CORE_GRAPHICS, {
    CGSMainConnectionID: { args: [], returns: FFIType.i32 },
    CGSSetWindowBackgroundBlurRadius: {
      args: [FFIType.i32, FFIType.i32, FFIType.u32],
      returns: FFIType.i32,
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

  const fade = (alpha: number, blur: boolean) => {
    const pool = base.symbols.objc_autoreleasePoolPush()
    try {
      const app = pointer(base.symbols.objc_msgSend(cls('NSApplication'), sel('sharedApplication')))
      if (!app) return
      const windows = pointer(base.symbols.objc_msgSend(app, sel('windows')))
      if (!windows) return
      const count = Number(integer.symbols.objc_msgSend(windows, sel('count')))
      const number = pointer(
        withDouble.symbols.objc_msgSend(cls('NSNumber'), sel('numberWithDouble:'), alpha)
      )
      const key = pointer(
        withPointer.symbols.objc_msgSend(
          cls('NSString'),
          sel('stringWithUTF8String:'),
          cString('alphaValue')
        )
      )
      if (!number || !key) return
      const values = pointer(
        withTwoPointers.symbols.objc_msgSend(
          cls('NSDictionary'),
          sel('dictionaryWithObject:forKey:'),
          number,
          key
        )
      )
      if (!values) return
      const connection = graphics.symbols.CGSMainConnectionID()
      for (let index = 0; index < count; index++) {
        const window = pointer(
          withIndex.symbols.objc_msgSend(windows, sel('objectAtIndex:'), BigInt(index))
        )
        if (!window) continue
        // Only the app's own document windows: menus, tooltips and panels keep their look.
        // BOOL comes back in the low byte only.
        if ((Number(integer.symbols.objc_msgSend(window, sel('canBecomeMainWindow'))) & 0xff) === 0)
          continue
        perform.symbols.objc_msgSend(
          window,
          sel('performSelectorOnMainThread:withObject:waitUntilDone:'),
          sel('setValuesForKeysWithDictionary:'),
          values,
          false
        )
        const windowNumber = Number(integer.symbols.objc_msgSend(window, sel('windowNumber')))
        if (windowNumber > 0)
          graphics.symbols.CGSSetWindowBackgroundBlurRadius(
            connection,
            windowNumber,
            blur && alpha < 1 ? GLASSY_BLUR_RADIUS : 0
          )
      }
    } finally {
      base.symbols.objc_autoreleasePoolPop(pool)
    }
  }
  return focusedApplier(fade)
}

const GWL_EXSTYLE = -20
const WS_EX_LAYERED = 0x80000
const WS_EX_TOOLWINDOW = 0x80
const LWA_ALPHA = 0x2
const GW_OWNER = 4
const WCA_ACCENT_POLICY = 19
const ACCENT_DISABLED = 0
const ACCENT_ENABLE_BLURBEHIND = 3

function windowsApplier(): WindowOpacityApplier {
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

  const accent = (hwnd: Pointer, state: number) => {
    // ACCENT_POLICY { AccentState, AccentFlags, GradientColor, AnimationId } (four 32-bit fields)
    const policy = new Uint32Array([state, 0, 0, 0])
    // WINDOWCOMPOSITIONATTRIBDATA { Attrib (u32, padded), pvData (pointer), cbData (size_t) }
    const data = new BigUint64Array(3)
    data[0] = BigInt(WCA_ACCENT_POLICY)
    data[1] = BigInt(ptr(policy))
    data[2] = BigInt(policy.byteLength)
    user32.symbols.SetWindowCompositionAttribute(hwnd, ptr(data))
  }

  const fade = (alpha: number, blur: boolean) => {
    for (const hwnd of topWindows()) {
      const style = Number(user32.symbols.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
      if (alpha >= 1) {
        // Back to a plain window: layered windows cost a redirection surface.
        if (style & WS_EX_LAYERED) {
          user32.symbols.SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA)
          user32.symbols.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, BigInt(style & ~WS_EX_LAYERED))
        }
        accent(hwnd, ACCENT_DISABLED)
        continue
      }
      if (!(style & WS_EX_LAYERED))
        user32.symbols.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, BigInt(style | WS_EX_LAYERED))
      user32.symbols.SetLayeredWindowAttributes(hwnd, 0, Math.round(alpha * 255), LWA_ALPHA)
      accent(hwnd, blur ? ACCENT_ENABLE_BLURBEHIND : ACCENT_DISABLED)
    }
  }
  return focusedApplier(fade)
}

/** The fader for macOS or Windows; undefined elsewhere or when the system libraries do not load. */
export function createNativeWindowOpacity(
  platform: string = process.platform,
  log?: (line: string) => void
): WindowOpacityApplier | undefined {
  try {
    if (platform === 'darwin') return macApplier()
    if (platform === 'win32') return windowsApplier()
  } catch (error) {
    log?.(`window opacity: native helper unavailable: ${String(error)}`)
  }
  return undefined
}
