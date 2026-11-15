// The native Dock icon setter the shell hands to `createAppIconApplier` (app-icon.ts). Electrobun
// has no call for the icon image, so this talks to AppKit through the Objective-C runtime:
// `[NSApp setApplicationIconImage:[[NSImage alloc] initWithContentsOfFile:path]]`. The setter is
// delivered with `performSelectorOnMainThread:` because the shell's code does not run on the
// thread AppKit draws from. Anything missing (not macOS, no AppKit in this process, an unreadable
// image) throws, and the applier reports the icon as not applied.
import { dlopen, FFIType, ptr, type Pointer } from 'bun:ffi'

import type { NativeDockIcon } from './app-icon'

const LIBOBJC = '/usr/lib/libobjc.A.dylib'

const cString = (text: string) => ptr(Buffer.from(`${text}\0`, 'utf8'))

function need(value: Pointer | bigint | null, what: string): Pointer {
  if (value === null || value === 0n) throw new Error(`dock icon: ${what} is unavailable`)
  if (typeof value !== 'bigint') return value
  const address = Number(value)
  if (!Number.isSafeInteger(address)) throw new Error(`dock icon: ${what} is out of range`)
  return address as Pointer
}

/** `objc_msgSend` takes the callee's own signature, so it is bound once per shape. */
function bindRuntime() {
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
  const perform = dlopen(LIBOBJC, {
    objc_msgSend: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.bool],
      returns: FFIType.void,
    },
  })
  return {
    cls: (name: string) => need(base.symbols.objc_getClass(cString(name)), name),
    sel: (name: string) => need(base.symbols.sel_registerName(cString(name)), name),
    send: (target: Pointer, selector: Pointer, what: string) =>
      need(base.symbols.objc_msgSend(target, selector), what),
    sendPointer: (target: Pointer, selector: Pointer, value: Pointer, what: string) =>
      need(withPointer.symbols.objc_msgSend(target, selector, value), what),
    onMain: (target: Pointer, selector: Pointer, action: Pointer, value: Pointer) => {
      perform.symbols.objc_msgSend(target, selector, action, value, false)
    },
    release: (target: Pointer, selector: Pointer) => {
      base.symbols.objc_msgSend(target, selector)
    },
    /** Runs `body` inside an autorelease pool: the calling thread has none of its own. */
    pooled: (body: () => void) => {
      const pool = base.symbols.objc_autoreleasePoolPush()
      try {
        body()
      } finally {
        base.symbols.objc_autoreleasePoolPop(pool)
      }
    },
  }
}

/** The setter, or undefined where there is no Dock to change. */
export function createNativeDockIcon(
  platform: string = process.platform
): NativeDockIcon | undefined {
  if (platform !== 'darwin') return undefined
  let runtime: ReturnType<typeof bindRuntime> | undefined
  return (imageFile) => {
    const objc = (runtime ??= bindRuntime())
    objc.pooled(() => {
      const application = objc.send(
        objc.cls('NSApplication'),
        objc.sel('sharedApplication'),
        'the application'
      )
      const path = objc.sendPointer(
        objc.cls('NSString'),
        objc.sel('stringWithUTF8String:'),
        cString(imageFile),
        'the image path'
      )
      const image = objc.sendPointer(
        objc.send(objc.cls('NSImage'), objc.sel('alloc'), 'NSImage'),
        objc.sel('initWithContentsOfFile:'),
        path,
        'the icon image'
      )
      // The pending perform keeps its own reference to the image, so ours can go at once.
      objc.onMain(
        application,
        objc.sel('performSelectorOnMainThread:withObject:waitUntilDone:'),
        objc.sel('setApplicationIconImage:'),
        image
      )
      objc.release(image, objc.sel('release'))
    })
  }
}
