// In-process macOS privacy (TCC) calls for the shell's own process. TCC attributes a request to
// the process that makes it and that process's responsible app, so asking from here (the bundled
// Bun inside `Adea.app/Contents/MacOS`) is what makes "ADEA" appear in System Settings ›
// Privacy & Security, and what the grant there applies to. A helper with its own code identity, or
// a probe child that macOS does not attribute to the app, would ask (or answer) for something
// else (desktop-permissions.ts).
//
// Everything here talks to the system frameworks through the Objective-C runtime and `bun:ffi`,
// the way dock-icon-native.ts does: CoreGraphics for Screen Recording
// (`CGPreflightScreenCaptureAccess`, `CGRequestScreenCaptureAccess`) and AVFoundation for the
// microphone (`+[AVCaptureDevice authorizationStatusForMediaType:]`,
// `+[AVCaptureDevice requestAccessForMediaType:completionHandler:]`). The completion handler is a
// hand-built global block whose invoke function is a thread-safe JS callback. Any call that cannot
// run (not macOS, a framework that does not load) answers `undefined`, never a guessed state.
import { dlopen, FFIType, JSCallback, ptr, read, type Pointer } from 'bun:ffi'

/** `AVAuthorizationStatus`, by name. */
export type MicrophoneAuthorization = 'not_determined' | 'restricted' | 'denied' | 'authorized'

export type NativeMacPermissions = Readonly<{
  /** Whether THIS process may capture the screen. macOS caches it per process until relaunch. */
  screenCaptureGranted(): boolean | undefined
  /** Registers this app's Screen Recording request with TCC (the prompt, or a silent no-op). */
  requestScreenCapture(): boolean | undefined
  microphoneStatus(): MicrophoneAuthorization | undefined
  /** Whether macOS reports any audio input device at all. */
  hasMicrophone(): boolean | undefined
  /** Shows the macOS microphone prompt for ADEA; resolves with the answer, or undefined. */
  requestMicrophone(timeoutMs?: number): Promise<boolean | undefined>
}>

const LIBOBJC = '/usr/lib/libobjc.A.dylib'
const LIBSYSTEM = '/usr/lib/libSystem.B.dylib'
const CORE_GRAPHICS = '/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics'
const AV_FOUNDATION = '/System/Library/Frameworks/AVFoundation.framework/AVFoundation'
const RTLD_NOW = 2
/** Block_layout flag: a global block is never copied or freed. */
const BLOCK_IS_GLOBAL = 1 << 28
const MICROPHONE_REQUEST_TIMEOUT_MS = 120_000

const AUTHORIZATION: readonly MicrophoneAuthorization[] = [
  'not_determined',
  'restricted',
  'denied',
  'authorized',
]

/** Maps a raw `AVAuthorizationStatus` to its name; an unknown value is no answer. */
export function microphoneAuthorizationFrom(
  value: number | bigint
): MicrophoneAuthorization | undefined {
  const index = Number(value)
  return Number.isInteger(index) ? AUTHORIZATION[index] : undefined
}

const cString = (text: string) => ptr(Buffer.from(`${text}\0`, 'utf8'))

function pointer(value: Pointer | bigint | number | null): Pointer | undefined {
  if (value === null || value === 0 || value === 0n) return undefined
  const address = Number(value)
  return Number.isSafeInteger(address) ? (address as Pointer) : undefined
}

function need(value: Pointer | bigint | number | null, what: string): Pointer {
  const address = pointer(value)
  if (!address) throw new Error(`mac permissions: ${what} is unavailable`)
  return address
}

function bindCoreGraphics() {
  return dlopen(CORE_GRAPHICS, {
    CGPreflightScreenCaptureAccess: { args: [], returns: FFIType.bool },
    CGRequestScreenCaptureAccess: { args: [], returns: FFIType.bool },
  }).symbols
}

function bindAvFoundation() {
  const system = dlopen(LIBSYSTEM, {
    dlopen: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr },
    dlsym: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  }).symbols
  const framework = need(system.dlopen(cString(AV_FOUNDATION), RTLD_NOW), 'AVFoundation')
  const libSystem = need(system.dlopen(cString(LIBSYSTEM), RTLD_NOW), 'libSystem')
  // `AVMediaTypeAudio` is an exported `NSString *` variable: dlsym gives its address.
  const audioType = need(
    read.ptr(need(system.dlsym(framework, cString('AVMediaTypeAudio')), 'AVMediaTypeAudio')),
    'the audio media type'
  )
  const globalBlockClass = need(
    system.dlsym(libSystem, cString('_NSConcreteGlobalBlock')),
    'the global block class'
  )
  const base = dlopen(LIBOBJC, {
    objc_getClass: { args: [FFIType.ptr], returns: FFIType.ptr },
    sel_registerName: { args: [FFIType.ptr], returns: FFIType.ptr },
    objc_autoreleasePoolPush: { args: [], returns: FFIType.ptr },
    objc_autoreleasePoolPop: { args: [FFIType.ptr], returns: FFIType.void },
  }).symbols
  const withObject = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  }).symbols
  const withObjectInteger = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i64 },
  }).symbols
  const withObjectAndBlock = dlopen(LIBOBJC, {
    objc_msgSend: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.void,
    },
  }).symbols
  const device = need(base.objc_getClass(cString('AVCaptureDevice')), 'AVCaptureDevice')
  const selector = (name: string) => need(base.sel_registerName(cString(name)), name)
  const pooled = <T>(body: () => T): T => {
    const pool = base.objc_autoreleasePoolPush()
    try {
      return body()
    } finally {
      base.objc_autoreleasePoolPop(pool)
    }
  }
  return {
    status: () =>
      withObjectInteger.objc_msgSend(
        device,
        selector('authorizationStatusForMediaType:'),
        audioType
      ),
    hasDevice: () =>
      pooled(
        () =>
          pointer(
            withObject.objc_msgSend(device, selector('defaultDeviceWithMediaType:'), audioType)
          ) !== undefined
      ),
    request: (block: Pointer) =>
      withObjectAndBlock.objc_msgSend(
        device,
        selector('requestAccessForMediaType:completionHandler:'),
        audioType,
        block
      ),
    globalBlockClass,
  }
}

function attempt<T>(body: () => T): T | undefined {
  try {
    return body()
  } catch {
    return undefined
  }
}

/** Requests in flight keep their block memory and callback alive until macOS answers. */
const pendingRequests = new Set<unknown>()

/** The production calls, or undefined off macOS. Each binding loads on first use. */
export function createNativeMacPermissions(
  platform: NodeJS.Platform = process.platform
): NativeMacPermissions | undefined {
  if (platform !== 'darwin') return undefined
  let graphics: ReturnType<typeof bindCoreGraphics> | null | undefined
  let av: ReturnType<typeof bindAvFoundation> | null | undefined
  const cg = () => {
    if (graphics === undefined) {
      try {
        graphics = bindCoreGraphics()
      } catch {
        graphics = null
      }
    }
    return graphics ?? undefined
  }
  const avf = () => {
    if (av === undefined) {
      try {
        av = bindAvFoundation()
      } catch {
        av = null
      }
    }
    return av ?? undefined
  }
  return Object.freeze({
    screenCaptureGranted: () => attempt(() => cg()?.CGPreflightScreenCaptureAccess()),
    requestScreenCapture: () => attempt(() => cg()?.CGRequestScreenCaptureAccess()),
    microphoneStatus: () =>
      attempt(() => {
        const binding = avf()
        return binding ? microphoneAuthorizationFrom(binding.status()) : undefined
      }),
    hasMicrophone: () => attempt(() => avf()?.hasDevice()),
    requestMicrophone: (timeoutMs = MICROPHONE_REQUEST_TIMEOUT_MS) => {
      const binding = attempt(avf)
      if (!binding) return Promise.resolve(undefined)
      return new Promise<boolean | undefined>((resolve) => {
        let settled = false
        const keep: unknown[] = []
        const finish = (answer: boolean | undefined) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(answer)
          // The block is global and macOS calls it once; the memory may go after the answer.
          setTimeout(() => {
            pendingRequests.delete(keep)
          }, 1_000)
        }
        const timer = setTimeout(() => finish(undefined), timeoutMs)
        try {
          // void (^)(BOOL granted): invoke(block, granted), on a queue of macOS's choosing.
          const callback = new JSCallback(
            (_block: Pointer, granted: boolean) => finish(Boolean(granted)),
            { args: [FFIType.ptr, FFIType.bool], returns: FFIType.void, threadsafe: true }
          )
          const invoke = need(callback.ptr, 'the completion callback')
          // struct Block_descriptor { unsigned long reserved; unsigned long size; }
          const descriptor = Buffer.alloc(16)
          descriptor.writeBigUInt64LE(32n, 8)
          // struct Block_layout { void *isa; int flags; int reserved; void *invoke; void *descriptor; }
          const block = Buffer.alloc(32)
          block.writeBigUInt64LE(BigInt(binding.globalBlockClass), 0)
          block.writeInt32LE(BLOCK_IS_GLOBAL, 8)
          block.writeBigUInt64LE(BigInt(invoke), 16)
          block.writeBigUInt64LE(BigInt(ptr(descriptor)), 24)
          keep.push(callback, descriptor, block)
          pendingRequests.add(keep)
          binding.request(ptr(block))
        } catch {
          finish(undefined)
        }
      })
    },
  })
}
