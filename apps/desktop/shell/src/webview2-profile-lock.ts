// A quick relaunch on Windows must not open its window while the previous WebView2 still runs.
//
// Electrobun keeps each WebView2 profile at `%LOCALAPPDATA%\<identifier>\<channel>\WebView2\
// Partitions\<partition>\EBWebView`. When the shell exits, its msedgewebview2 browser takes a
// moment longer to close, and holds the profile's `lockfile` until it does. A shell started in
// that window gets ERROR_BUSY (0x800700AA) from CreateCoreWebView2Controller, and Electrobun never
// tries again: the window stays blank. On windows11, a relaunch 1 s after a kill left 2 of 3
// windows blank; from 2 s on, 12 of 12 attached.
//
// So before the window is constructed, the shell waits (bounded) until no profile lock of this app
// is still held. Chromium opens the lock with no sharing and deletes it on close, so a lock that
// is gone or opens is free. The single-instance guard has already sent a second launch to the
// running app, so a held lock here belongs to an instance that is exiting.
import { closeSync, existsSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

const WEBVIEW2_PROFILE_WAIT_MS = 10_000
const WEBVIEW2_PROFILE_RECOVERY_WAIT_MS = 50_000
const POLL_MS = 100

/** The app's identifier and channel, from the bundle's `Resources/version.json`. */
export function bundleVersionInfo(
  execPath: string
): { identifier: string; channel: string } | undefined {
  try {
    const info = JSON.parse(
      readFileSync(join(dirname(execPath), '..', 'Resources', 'version.json'), 'utf8')
    ) as { identifier?: unknown; channel?: unknown }
    if (typeof info.identifier !== 'string' || typeof info.channel !== 'string') return undefined
    if (!info.identifier || !info.channel || /[\\/]|\.\./.test(info.identifier + info.channel))
      return undefined
    return { identifier: info.identifier, channel: info.channel }
  } catch {
    return undefined
  }
}

/** Every WebView2 profile lock file this app's partitions can hold. */
export function webView2ProfileLocks(
  localAppData: string,
  identifier: string,
  channel: string
): string[] {
  const partitions = join(localAppData, identifier, channel, 'WebView2', 'Partitions')
  let names: string[]
  try {
    names = readdirSync(partitions)
  } catch {
    return []
  }
  return names.map((name) => join(partitions, name, 'EBWebView', 'lockfile'))
}

/** True while another process holds the lock (it exists and cannot be opened). */
export function isLockHeld(path: string): boolean {
  if (!existsSync(path)) return false
  try {
    closeSync(openSync(path, 'r+'))
    return false
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
  }
}

export interface WaitForWebView2ProfileOptions {
  platform?: NodeJS.Platform
  execPath?: string
  localAppData?: string | undefined
  timeoutMs?: number
  held?: (path: string) => boolean
  sleep?: (ms: number) => Promise<unknown>
  now?: () => number
}

export interface WebView2ProfileWaitResult {
  outcome: 'free' | 'timeout' | 'skipped'
  waitedMs: number
}

/**
 * Waits until no WebView2 profile lock of this app is held, for at most `timeoutMs`. Returns how
 * it ended: `free` (nothing held, possibly after waiting), `timeout`, or `skipped` (not Windows,
 * or the bundle names no identifier).
 */
export async function waitForWebView2Profile(
  options: WaitForWebView2ProfileOptions = {}
): Promise<WebView2ProfileWaitResult> {
  const platform = options.platform ?? process.platform
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA
  if (platform !== 'win32' || !localAppData) return { outcome: 'skipped', waitedMs: 0 }
  const info = bundleVersionInfo(options.execPath ?? process.execPath)
  if (!info) return { outcome: 'skipped', waitedMs: 0 }
  const held = options.held ?? isLockHeld
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms))
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? WEBVIEW2_PROFILE_WAIT_MS
  const started = now()
  for (;;) {
    const locks = webView2ProfileLocks(localAppData, info.identifier, info.channel)
    if (!locks.some(held)) return { outcome: 'free', waitedMs: now() - started }
    if (now() - started >= timeoutMs) return { outcome: 'timeout', waitedMs: now() - started }
    await sleep(POLL_MS)
  }
}

/** Never construct a window while a previous profile is still held. A slow exit gets an
 * additional bounded wait, and a persistent lock gives the person a retry or cancel choice. */
export async function waitForWebView2WindowReady(options: {
  wait?: typeof waitForWebView2Profile
  report: (result: WebView2ProfileWaitResult) => void
  confirmRetry: () => boolean | Promise<boolean>
}): Promise<boolean> {
  const wait = options.wait ?? waitForWebView2Profile
  for (;;) {
    const initial = await wait()
    options.report(initial)
    if (initial.outcome !== 'timeout') return true

    const recovery = await wait({ timeoutMs: WEBVIEW2_PROFILE_RECOVERY_WAIT_MS })
    options.report(recovery)
    if (recovery.outcome !== 'timeout') return true
    if (!(await options.confirmRetry())) return false
  }
}

/** Display a recovery choice without creating another WebView2 control in the locked profile. */
export async function showWebView2ProfileRetry(): Promise<boolean> {
  if (process.platform !== 'win32') return false
  const { dlopen, FFIType, ptr } = await import('bun:ffi')
  const user32 = dlopen('user32.dll', {
    MessageBoxW: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
  })
  try {
    const title = Buffer.from('ADEA is still closing\0', 'utf16le')
    const message = Buffer.from(
      'The previous ADEA browser process is still using its profile. Wait for it to finish, then choose Retry. Choose Cancel to close ADEA.\0',
      'utf16le'
    )
    // MB_RETRYCANCEL | MB_ICONWARNING | MB_SETFOREGROUND
    return user32.symbols.MessageBoxW(null, ptr(message), ptr(title), 0x10035) === 4
  } finally {
    user32.close()
  }
}
