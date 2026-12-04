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
//
// Notifications are read from UserNotifications
// (`-[UNUserNotificationCenter getNotificationSettingsWithCompletionHandler:]`), the center
// Electrobun's `Utils.showNotification` asks and posts through. That handler receives an object
// that macOS frees once the handler returns, and a thread-safe JS callback only runs after it has
// returned, so its invoke function is a few lines of C compiled in process by Bun's own compiler
// (`cc`, the one that builds every JSCallback): it reads `authorizationStatus` on macOS's thread
// and leaves the number for the shell to collect.
//
// The same center shows no banner for a notification posted while ADEA is the frontmost app
// unless its delegate says to. Electrobun 2.0.5 sets none, so the shell installs one
// (`installForegroundNotificationPresenter`) whose one method is C for the same reason.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cc, dlopen, FFIType, JSCallback, ptr, read, type Pointer } from 'bun:ffi'

/** `AVAuthorizationStatus`, by name. */
export type MicrophoneAuthorization = 'not_determined' | 'restricted' | 'denied' | 'authorized'

/** `UNAuthorizationStatus`, by name. */
export type NotificationAuthorization =
  | 'not_determined'
  | 'denied'
  | 'authorized'
  | 'provisional'
  | 'ephemeral'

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
  /** What macOS lets ADEA's notifications do; undefined when it cannot be read in time. */
  notificationStatus(timeoutMs?: number): Promise<NotificationAuthorization | undefined>
}>

const LIBOBJC = '/usr/lib/libobjc.A.dylib'
const LIBSYSTEM = '/usr/lib/libSystem.B.dylib'
const CORE_GRAPHICS = '/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics'
const AV_FOUNDATION = '/System/Library/Frameworks/AVFoundation.framework/AVFoundation'
const USER_NOTIFICATIONS =
  '/System/Library/Frameworks/UserNotifications.framework/UserNotifications'
const RTLD_NOW = 2
/** Block_layout flag: a global block is never copied or freed. */
const BLOCK_IS_GLOBAL = 1 << 28
const MICROPHONE_REQUEST_TIMEOUT_MS = 120_000
const NOTIFICATION_STATUS_TIMEOUT_MS = 2_000
const NOTIFICATION_STATUS_POLL_MS = 15

const NOTIFICATION_AUTHORIZATION: readonly NotificationAuthorization[] = [
  'not_determined',
  'denied',
  'authorized',
  'provisional',
  'ephemeral',
]

/** Maps a raw `UNAuthorizationStatus` to its name; an unknown value is no answer. */
export function notificationAuthorizationFrom(
  value: number | bigint
): NotificationAuthorization | undefined {
  const index = Number(value)
  return Number.isInteger(index) ? NOTIFICATION_AUTHORIZATION[index] : undefined
}

/**
 * The settings handler's invoke function. `answer` is 0 while waiting, the status plus one once
 * macOS has answered, and -1 when it answered with no settings. One aligned word, written once.
 */
const NOTIFICATION_SETTINGS_SOURCE = `
typedef long (*adea_send_t)(void *, void *);
struct adea_block_descriptor { unsigned long reserved; unsigned long size; };
struct adea_block {
  void *isa;
  int flags;
  int reserved;
  void *invoke;
  struct adea_block_descriptor *descriptor;
};

static adea_send_t adea_send;
static void *adea_status_selector;
static volatile long adea_answer;
static struct adea_block_descriptor adea_descriptor = { 0, sizeof(struct adea_block) };
static struct adea_block adea_block_value;

static void adea_settings_invoke(struct adea_block *block, void *settings) {
  adea_answer = settings ? adea_send(settings, adea_status_selector) + 1 : -1;
}

void *adea_settings_block(void *global_block_class, void *send, void *status_selector) {
  adea_send = (adea_send_t)send;
  adea_status_selector = status_selector;
  adea_block_value.isa = global_block_class;
  adea_block_value.flags = ${BLOCK_IS_GLOBAL};
  adea_block_value.reserved = 0;
  adea_block_value.invoke = (void *)adea_settings_invoke;
  adea_block_value.descriptor = &adea_descriptor;
  return &adea_block_value;
}

void adea_settings_reset(void) { adea_answer = 0; }

long adea_settings_answer(void) { return adea_answer; }
`

/** The compiled settings handler. Its code and memory live as long as the returned library. */
export function compileNotificationSettingsHelper() {
  // `cc` reads a file; the source is fixed, written to a private folder and removed once built.
  const folder = mkdtempSync(join(tmpdir(), 'adea-notification-settings-'))
  try {
    const source = join(folder, 'settings.c')
    writeFileSync(source, NOTIFICATION_SETTINGS_SOURCE, { mode: 0o600 })
    return cc({
      source,
      symbols: {
        adea_settings_block: {
          args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
          returns: FFIType.ptr,
        },
        adea_settings_reset: { args: [], returns: FFIType.void },
        adea_settings_answer: { args: [], returns: FFIType.i64 },
      },
    })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/**
 * `UNNotificationPresentationOption` bits for a notification that arrives while ADEA is in front:
 * sound (2), alert (4, the pre-macOS 11 name for a banner), list (8) and banner (16).
 */
export const FOREGROUND_PRESENTATION_OPTIONS = 2 | 4 | 8 | 16

/**
 * `-userNotificationCenter:willPresentNotification:withCompletionHandler:`. Without a delegate
 * that answers it, macOS shows no banner for a notification posted while the app is frontmost,
 * which Send test always is: it only lands in Notification Center. The handler is a block; its
 * invoke function is called with the options on whatever thread macOS chose, so this is C.
 */
const FOREGROUND_PRESENTER_SOURCE = `
struct adea_block {
  void *isa;
  int flags;
  int reserved;
  void *invoke;
  void *descriptor;
};
typedef void (*adea_present_t)(struct adea_block *, unsigned long);

static void adea_will_present(void *self, void *cmd, void *center, void *notification,
                              struct adea_block *handler) {
  if (handler && handler->invoke)
    ((adea_present_t)handler->invoke)(handler, ${FOREGROUND_PRESENTATION_OPTIONS}UL);
}

void *adea_will_present_imp(void) { return (void *)adea_will_present; }
`

/** The compiled foreground presenter. Its code lives as long as the returned library. */
export function compileForegroundPresenter() {
  const folder = mkdtempSync(join(tmpdir(), 'adea-notification-presenter-'))
  try {
    const source = join(folder, 'presenter.c')
    writeFileSync(source, FOREGROUND_PRESENTER_SOURCE, { mode: 0o600 })
    return cc({
      source,
      symbols: { adea_will_present_imp: { args: [], returns: FFIType.ptr } },
    })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** Reads the settings handler's answer: a status name, null while waiting, undefined for none. */
export function notificationAnswerFrom(
  answer: number | bigint
): NotificationAuthorization | null | undefined {
  const value = Number(answer)
  if (value === 0) return null
  return value > 0 ? notificationAuthorizationFrom(value - 1) : undefined
}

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

function bindUserNotifications() {
  const system = dlopen(LIBSYSTEM, {
    dlopen: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr },
    dlsym: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  }).symbols
  need(system.dlopen(cString(USER_NOTIFICATIONS), RTLD_NOW), 'UserNotifications')
  const libobjc = need(system.dlopen(cString(LIBOBJC), RTLD_NOW), 'libobjc')
  const libSystem = need(system.dlopen(cString(LIBSYSTEM), RTLD_NOW), 'libSystem')
  const send = need(system.dlsym(libobjc, cString('objc_msgSend')), 'objc_msgSend')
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
  const message = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  }).symbols
  const messageWithBlock = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.void },
  }).symbols
  const selector = (name: string) => need(base.sel_registerName(cString(name)), name)
  const pooled = <T>(body: () => T): T => {
    const pool = base.objc_autoreleasePoolPush()
    try {
      return body()
    } finally {
      base.objc_autoreleasePoolPop(pool)
    }
  }
  // `currentNotificationCenter` raises (and the process aborts) in a process with no bundle, such
  // as a shell run from source; a packaged or dev app always has one.
  const bundleClass = need(base.objc_getClass(cString('NSBundle')), 'NSBundle')
  const identified = pooled(() => {
    const bundle = pointer(message.objc_msgSend(bundleClass, selector('mainBundle')))
    return (
      bundle !== undefined && pointer(message.objc_msgSend(bundle, selector('bundleIdentifier')))
    )
  })
  if (!identified) throw new Error('mac permissions: this process has no bundle identifier')
  const centerClass = need(
    base.objc_getClass(cString('UNUserNotificationCenter')),
    'UNUserNotificationCenter'
  )
  const library = compileNotificationSettingsHelper()
  const helper = library.symbols
  const block = need(
    helper.adea_settings_block(globalBlockClass, send, selector('authorizationStatus')),
    'the settings handler'
  )
  return {
    start: () => {
      helper.adea_settings_reset()
      pooled(() => {
        const center = need(
          message.objc_msgSend(centerClass, selector('currentNotificationCenter')),
          'the notification center'
        )
        messageWithBlock.objc_msgSend(
          center,
          selector('getNotificationSettingsWithCompletionHandler:'),
          block
        )
      })
    },
    answer: () => notificationAnswerFrom(helper.adea_settings_answer()),
    library,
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
  let notifications: ReturnType<typeof bindUserNotifications> | null | undefined
  const un = () => {
    if (notifications === undefined) {
      try {
        notifications = bindUserNotifications()
      } catch {
        notifications = null
      }
    }
    return notifications ?? undefined
  }
  // One settings read at a time: the handler has one answer slot.
  let notificationRead: Promise<NotificationAuthorization | undefined> | undefined
  const readNotificationStatus = (timeoutMs: number) => {
    const binding = attempt(un)
    if (!binding) return Promise.resolve(undefined)
    return new Promise<NotificationAuthorization | undefined>((resolve) => {
      const deadline = Date.now() + timeoutMs
      try {
        binding.start()
      } catch {
        resolve(undefined)
        return
      }
      const check = () => {
        const answer = attempt(binding.answer)
        if (answer !== null || Date.now() >= deadline) resolve(answer ?? undefined)
        else setTimeout(check, NOTIFICATION_STATUS_POLL_MS)
      }
      check()
    })
  }
  return Object.freeze({
    notificationStatus: (timeoutMs = NOTIFICATION_STATUS_TIMEOUT_MS) => {
      if (notificationRead) return notificationRead
      const pending = readNotificationStatus(timeoutMs).finally(() => {
        if (notificationRead === pending) notificationRead = undefined
      })
      notificationRead = pending
      return pending
    },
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

/** Kept for the process: the presenter's code, its class's strings and its one instance. */
const foregroundPresenterKeep: unknown[] = []
let foregroundPresenterInstalled: boolean | undefined

function installForegroundPresenterOnce(): boolean {
  const system = dlopen(LIBSYSTEM, {
    dlopen: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr },
  }).symbols
  need(system.dlopen(cString(USER_NOTIFICATIONS), RTLD_NOW), 'UserNotifications')
  const runtime = dlopen(LIBOBJC, {
    objc_getClass: { args: [FFIType.ptr], returns: FFIType.ptr },
    objc_getProtocol: { args: [FFIType.ptr], returns: FFIType.ptr },
    objc_allocateClassPair: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
    objc_registerClassPair: { args: [FFIType.ptr], returns: FFIType.void },
    class_addMethod: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.bool,
    },
    class_addProtocol: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    sel_registerName: { args: [FFIType.ptr], returns: FFIType.ptr },
  }).symbols
  const message = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  }).symbols
  const messageWithObject = dlopen(LIBOBJC, {
    objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.void },
  }).symbols
  const text = (value: string) => {
    const buffer = Buffer.from(`${value}\0`, 'utf8')
    foregroundPresenterKeep.push(buffer)
    return ptr(buffer)
  }
  const selector = (name: string) => need(runtime.sel_registerName(text(name)), name)
  // `currentNotificationCenter` aborts a process with no bundle (a shell run from source).
  const bundleClass = need(runtime.objc_getClass(text('NSBundle')), 'NSBundle')
  const bundle = pointer(message.objc_msgSend(bundleClass, selector('mainBundle')))
  if (!bundle || !pointer(message.objc_msgSend(bundle, selector('bundleIdentifier'))))
    throw new Error('mac permissions: this process has no bundle identifier')
  const centerClass = need(
    runtime.objc_getClass(text('UNUserNotificationCenter')),
    'UNUserNotificationCenter'
  )
  const center = need(
    message.objc_msgSend(centerClass, selector('currentNotificationCenter')),
    'the notification center'
  )
  // A delegate someone else set (a later Electrobun handles clicks there) is left alone.
  if (pointer(message.objc_msgSend(center, selector('delegate')))) return true
  const name = 'AdeaForegroundNotificationPresenter'
  let presenterClass = pointer(runtime.objc_getClass(text(name)))
  if (!presenterClass) {
    const library = compileForegroundPresenter()
    foregroundPresenterKeep.push(library)
    const superclass = need(runtime.objc_getClass(text('NSObject')), 'NSObject')
    const created = need(
      runtime.objc_allocateClassPair(superclass, text(name), 0),
      'the presenter class'
    )
    const added = runtime.class_addMethod(
      created,
      selector('userNotificationCenter:willPresentNotification:withCompletionHandler:'),
      need(library.symbols.adea_will_present_imp(), 'the presenter method'),
      text('v@:@@@?')
    )
    if (!added) throw new Error('mac permissions: the presenter method could not be added')
    const protocol = pointer(runtime.objc_getProtocol(text('UNUserNotificationCenterDelegate')))
    if (protocol) runtime.class_addProtocol(created, protocol)
    runtime.objc_registerClassPair(created)
    presenterClass = created
  }
  const allocated = need(message.objc_msgSend(presenterClass, selector('alloc')), 'alloc')
  // The center holds its delegate weakly: this instance is never released.
  const presenter = need(message.objc_msgSend(allocated, selector('init')), 'the presenter')
  foregroundPresenterKeep.push(presenter)
  messageWithObject.objc_msgSend(center, selector('setDelegate:'), presenter)
  return true
}

/**
 * Makes macOS show ADEA's notifications while ADEA is in front, the way it does when ADEA is not:
 * Electrobun posts through UNUserNotificationCenter without a delegate, and a center without one
 * drops the banner of every notification posted by the frontmost app. Whether to notify at all
 * stays the shell's call (harness-run-notifications.ts). Installs once; false where it cannot
 * (not macOS, no bundle, a framework that does not load).
 */
export function installForegroundNotificationPresenter(
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'darwin') return false
  if (foregroundPresenterInstalled === undefined) {
    try {
      foregroundPresenterInstalled = installForegroundPresenterOnce()
    } catch {
      foregroundPresenterInstalled = false
    }
  }
  return foregroundPresenterInstalled
}
