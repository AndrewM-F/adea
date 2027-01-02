// Shell-agnostic desktop bridge for the single web UI. The shell injects
// `window.__adeaDesktop` before the client boots (see
// apps/desktop/shell/src/bun/index.ts); its presence is what makes this the
// desktop runtime. The command names and payloads are the desktop contract
// documented in docs/specs/desktop-auth.md and docs/specs/local-content.md.

export type DesktopShell = {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>
  listen(event: string, handler: (payload: unknown) => void): Promise<() => void>
  devExecute?(command: unknown): Promise<unknown>
  /** Signs a bulk-stream attach under the page channel secret without ever
   *  exposing the secret; present only on shells that carry the stream
   *  relay (#399 residue). */
  streamAttachProof?(request: {
    grantId: string
    requestId: string
    nonce: string
    fromSequence: string
  }): Promise<{ channelId: string; clientCredentialId: string; proof: string }>
}

declare global {
  interface Window {
    __adeaDesktop?: DesktopShell
  }
}

function shell(): DesktopShell {
  const bridge = typeof window !== 'undefined' ? window.__adeaDesktop : undefined
  if (!bridge) throw new Error('ADEA desktop shell bridge is unavailable')
  return bridge
}

export function isDesktopRuntime(): boolean {
  return typeof window !== 'undefined' && '__adeaDesktop' in window
}

/** Which ADEA window this page is: `main`, or a pop-out's id (adea#404). */
export function currentDesktopWindow(): string {
  // A pop-out's id, injected by the shell with its bootstrap.
  const id = typeof window !== 'undefined' ? Reflect.get(window, '__ADEA_APP_WINDOW__') : undefined
  return typeof id === 'string' && id ? id : 'main'
}

export function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return shell().invoke(cmd, args) as Promise<T>
}

export function listen<T>(
  event: string,
  handler: (payload: { payload: T }) => void
): Promise<() => void> {
  return shell().listen(event, handler as (payload: unknown) => void)
}

/** How long the browser counts a click or key press as the reason for what follows. */
const USER_ACTIVATION_MS = 5_000
let lastMailLink = Number.NEGATIVE_INFINITY

/** `^mailto:` case-insensitively, without allocating a regular expression per link. */
function isMailLink(url: string): boolean {
  return (
    url.length >= 7 &&
    (url.charCodeAt(0) | 32) === 109 &&
    (url.charCodeAt(1) | 32) === 97 &&
    (url.charCodeAt(2) | 32) === 105 &&
    (url.charCodeAt(3) | 32) === 108 &&
    (url.charCodeAt(4) | 32) === 116 &&
    (url.charCodeAt(5) | 32) === 111 &&
    url.charCodeAt(6) === 58
  )
}

/**
 * Open a web link in the system browser, or a mail link in the mail program. The app webview's
 * window.open cannot leave the app, so feedback, help, and source links hand off through the
 * shell, which refuses anything but a plain credential-free http(s) or mail link. A mail link
 * opens only after a click or key press, and once for each: an app must not fill the screen with
 * drafts.
 */
export async function openExternalUrl(url: string): Promise<void> {
  if (isMailLink(url)) {
    const now = performance.now()
    if (!navigator.userActivation?.isActive || now - lastMailLink < USER_ACTIVATION_MS)
      throw new Error('a mail link opens once for each click')
    lastMailLink = now
  }
  await invoke('shell_open_external', { url })
}

export type DesktopWindowTarget = {
  kind: 'project' | 'session'
  projectId: string
  sessionId?: string
  title: string
}

/**
 * Shows a Dev project or session in a native window of its own (`desktop_window_open`, adea#404).
 * An open one is brought forward instead. Rejects with the shell's code: `app_window_limit` at the
 * pop-out cap, `app_window_unavailable` before a workspace is selected, and `app_window_timeout`
 * when the shell has not answered within `timeoutMs`, so a stalled request is never silent.
 */
export async function openDesktopWindow(
  target: DesktopWindowTarget,
  timeoutMs = 10_000
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      invoke('desktop_window_open', target),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('app_window_timeout')), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** The words for a window that could not be opened. */
export function desktopWindowOpenFailure(caught: unknown): string {
  const code = caught instanceof Error ? caught.message : ''
  if (code.includes('app_window_limit')) return 'Too many windows open. Close one first.'
  return 'Couldn’t open a new window.'
}

/** "Open in new window": opens it, or says in a toast why it could not. */
export function openDesktopWindowOrToast(
  target: DesktopWindowTarget,
  toast: (message: string) => void,
  open: typeof openDesktopWindow = openDesktopWindow
): void {
  void open(target).catch((caught: unknown) => toast(desktopWindowOpenFailure(caught)))
}

/** What a folder button says when this Linux desktop has no file chooser. */
export const FOLDER_CHOOSER_MISSING =
  'No file chooser found. Type the path, or install zenity to browse.'

const sayFolderChooserMissing = (message: string): void => {
  void import('@adea-ai/app-ui/lib/notify').then(({ notifyError }) =>
    notifyError(message, { key: 'folder-chooser-missing' })
  )
}

/**
 * The shell's native folder picker (`desktop_folder_pick`). The shell owns the
 * native open panel and disables multiple selection, so the renderer receives
 * at most one absolute path. Resolves null when the user cancelled, the
 * command failed, or the running shell predates the command — the typed path
 * input remains the fallback in every one of those cases, and the picked path
 * still goes through the Dev Runtime's `dev.project.authorizeRoot`. A Linux
 * desktop with no chooser to show says what to install, as a toast. With `orThrow`
 * a picker that could not open throws instead, for a caller that shows its path
 * input only then.
 */
export async function pickDesktopFolder(
  options: Readonly<{ orThrow?: boolean; onChooserMissing?: (message: string) => void }> = {}
): Promise<string | null> {
  // The shell may not be able to answer at all: a fresh install whose bridge
  // injection has not landed yet, or the web lane, where there is no bridge. `invoke`
  // throws synchronously in that case, before it can return a promise for the catch to
  // attach to. Making the call inside the promise chain keeps the documented
  // contract: the picker fails closed to `null`, and the typed path stays the
  // fallback exactly as it does for a cancelled or failed pick.
  const result = await Promise.resolve()
    .then(() =>
      invoke<{ paths?: readonly string[]; chooserMissing?: boolean } | null>('desktop_folder_pick')
    )
    .catch(() => null)
  if (options.orThrow && (!result || result.chooserMissing === true))
    throw new Error('folder_picker_unavailable')
  if (result?.chooserMissing === true)
    (options.onChooserMissing ?? sayFolderChooserMissing)(FOLDER_CHOOSER_MISSING)
  const path = result?.paths?.[0]
  return typeof path === 'string' && path !== '' ? path : null
}

/** What the Attach files button says when this Linux desktop has no file chooser (#336). */
export const FILE_CHOOSER_MISSING = 'No file chooser found. Install zenity to attach files.'

/** What an ask for files says while another file dialog is open and cannot be shared. */
export const FILE_CHOOSER_BUSY = 'Another file dialog is open. Close it and try again.'

/** Says so when a page in the browser pane asked for files while another file dialog was open. */
export function listenFileChooserBusy(say: (message: string) => void): Promise<() => void> {
  return listen('desktop-file-picker-busy', () => say(FILE_CHOOSER_BUSY))
}

/**
 * Files for the terminal's agent toolbar (`desktop_file_pick`), opening in `startingFolder` (the
 * session's folder); none when the shell cannot pick. Throws `FILE_CHOOSER_MISSING` when the shell
 * found no chooser to show, and `FILE_CHOOSER_BUSY` while another dialog is open, so the button can
 * say what to do instead of doing nothing.
 */
export async function pickDesktopFiles(
  request: Readonly<{ startingFolder?: string }> = {}
): Promise<readonly string[]> {
  const result = await Promise.resolve()
    .then(() =>
      invoke<{ paths?: readonly string[]; chooserMissing?: boolean; chooserBusy?: boolean } | null>(
        'desktop_file_pick',
        request.startingFolder ? { startingFolder: request.startingFolder } : undefined
      )
    )
    .catch(() => null)
  if (result?.chooserMissing === true) throw new Error(FILE_CHOOSER_MISSING)
  if (result?.chooserBusy === true) throw new Error(FILE_CHOOSER_BUSY)
  const paths = result?.paths
  if (!Array.isArray(paths)) return []
  const picked: string[] = []
  for (let index = 0; index < paths.length; index += 1) {
    const path: unknown = paths[index]
    if (typeof path === 'string' && path.startsWith('/')) picked.push(path)
  }
  return picked
}

type RendererStorageAnswer = {
  wanted?: boolean
  /** A shell that takes deltas names what it now holds, for the next delta to build on. */
  revision?: string
  delta?: number
  /** The delta did not apply to what the shell holds: send the whole store. */
  resync?: boolean
} | null

/** The delta message version this renderer sends (apps/desktop/shell/src/renderer-storage-carryover.ts). */
const RENDERER_STORAGE_DELTA_VERSION = 1

type RendererStorageSnapshot = {
  entries: Record<string, string>
  /** Keys in storage order, including integer-like keys a record would reorder. */
  keys: readonly string[]
  count: number
}

type RendererStorageDelta = { set: Record<string, string>; remove: string[] }

type RendererStorageDiff =
  | { unchanged: true }
  | (RendererStorageSnapshot & { unchanged: false; changed: RendererStorageDelta | undefined })

const RENDERER_STORAGE_SKIP_PREFIX = 'adea:plugin-catalog-'
// A plain record's `__proto__` setter ignores a string assignment, so the key never enters a
// snapshot; skipping it keeps that behavior without touching a prototype.
const RENDERER_STORAGE_IGNORED_KEY = '__proto__'

/** Reads the carried keys once, in storage order. */
function readRendererStorage(storage: Storage): RendererStorageSnapshot {
  const entries: Record<string, string> = {}
  const keys: string[] = []
  let count = 0
  const length = storage.length
  for (let index = 0; index < length; index += 1) {
    const key = storage.key(index)
    // Saved plugin catalogs are read again, and at over 1 MB they pass the shell's request limit,
    // which would lose the preferences beside them.
    if (key === null || key.startsWith(RENDERER_STORAGE_SKIP_PREFIX)) continue
    const value = storage.getItem(key)
    if (value === null || key === RENDERER_STORAGE_IGNORED_KEY) continue
    entries[key] = value
    keys[count] = key
    count += 1
  }
  return { entries, keys, count }
}

/**
 * Diffs storage against the shell's last acknowledged snapshot without allocating on an unchanged
 * refresh. The scan fills reusable arrays, so a value-only update or a reordered, added or removed
 * key builds the next snapshot from the same pass instead of reading storage twice.
 */
function diffRendererStorage(
  storage: Storage,
  held: Readonly<Record<string, string>>,
  heldKeys: readonly string[],
  heldCount: number,
  scanKeys: string[],
  scanValues: string[]
): RendererStorageDiff {
  const length = storage.length
  let set: Record<string, string> | undefined
  let present = 0
  let sameOrder = true
  let count = 0
  for (let index = 0; index < length; index += 1) {
    const key = storage.key(index)
    if (key === null || key.startsWith(RENDERER_STORAGE_SKIP_PREFIX)) continue
    const value = storage.getItem(key)
    if (value === null || key === RENDERER_STORAGE_IGNORED_KEY) continue
    scanKeys[count] = key
    scanValues[count] = value
    count += 1
    if (sameOrder) {
      if (present >= heldCount || heldKeys[present] !== key) {
        sameOrder = false
        if (Object.hasOwn(held, key)) present += 1
        continue
      }
      if (held[key] !== value) {
        if (set === undefined) set = {}
        set[key] = value
      }
      present += 1
    } else if (Object.hasOwn(held, key)) present += 1
  }
  if (scanKeys.length !== count) {
    scanKeys.length = count
    scanValues.length = count
  }
  if (sameOrder && present === heldCount) {
    if (set === undefined) return { unchanged: true }
    const entries: Record<string, string> = {}
    for (let index = 0; index < count; index += 1) entries[scanKeys[index]!] = scanValues[index]!
    return {
      unchanged: false,
      entries,
      keys: heldKeys,
      count,
      changed: { set, remove: [] },
    }
  }
  // Reordered, added or removed keys: build the next snapshot and delta from this same scan.
  const entries: Record<string, string> = {}
  const keys: string[] = []
  let fallbackSet: Record<string, string> | undefined
  for (let index = 0; index < count; index += 1) {
    const key = scanKeys[index]!
    const value = scanValues[index]!
    entries[key] = value
    keys[index] = key
    if (held[key] !== value) {
      if (fallbackSet === undefined) fallbackSet = {}
      fallbackSet[key] = value
    }
  }
  let remove: string[] | undefined
  if (present !== heldCount) {
    for (const key in held) {
      if (!Object.hasOwn(held, key)) continue
      if (!Object.hasOwn(entries, key)) {
        if (remove === undefined) remove = []
        remove.push(key)
      }
    }
  }
  if (fallbackSet === undefined && remove === undefined) return { unchanged: true }
  return {
    unchanged: false,
    entries,
    keys,
    count,
    changed: { set: fallbackSet ?? {}, remove: remove ?? [] },
  }
}

/**
 * Hands the window's `localStorage` to the shell while macOS and Windows still draw it with CEF,
 * so the first system-webview build can carry the device preferences over
 * (apps/desktop/shell/src/renderer-storage-carryover.ts). Sends now, every few minutes, and when
 * the window is hidden, but only when the store changed; stops as soon as the shell says it does
 * not want snapshots, or when it cannot take the first one. The first send is the whole store. A
 * shell that answers with a `revision` and `delta: 1` then gets only the changed keys, and the
 * whole store again when it asks to `resync`; any other shell keeps getting the whole store.
 */
export function startRendererStorageCarryOver(target: Window = window): void {
  /** What the shell holds, as it last acknowledged, and the revision deltas build on. */
  let held: Readonly<Record<string, string>> | undefined
  let heldKeys: readonly string[] = []
  let heldCount = 0
  let revision: string | undefined
  const scanKeys: string[] = []
  const scanValues: string[] = []
  const acknowledge = (
    answer: RendererStorageAnswer,
    entries: Record<string, string>,
    keys: readonly string[],
    count: number
  ) => {
    if (!answer?.wanted) return answer
    held = entries
    heldKeys = keys
    heldCount = count
    revision =
      answer.delta === RENDERER_STORAGE_DELTA_VERSION && typeof answer.revision === 'string'
        ? answer.revision
        : undefined
    return answer
  }
  const sendNow = async (): Promise<RendererStorageAnswer> => {
    const origin = target.location.origin
    const storage = target.localStorage
    let entries: Record<string, string>
    let keys: readonly string[]
    let count: number
    let changed: RendererStorageDelta | undefined
    if (held === undefined) {
      const snapshot = readRendererStorage(storage)
      entries = snapshot.entries
      keys = snapshot.keys
      count = snapshot.count
    } else {
      const diff = diffRendererStorage(storage, held, heldKeys, heldCount, scanKeys, scanValues)
      if (diff.unchanged) return { wanted: true }
      entries = diff.entries
      keys = diff.keys
      count = diff.count
      changed = diff.changed
    }
    if (changed && revision !== undefined) {
      const answer = await invoke<RendererStorageAnswer>('renderer_storage_snapshot', {
        origin,
        delta: { version: RENDERER_STORAGE_DELTA_VERSION, baseRevision: revision, ...changed },
      })
      if (!answer?.wanted || answer.resync !== true)
        return acknowledge(answer, entries, keys, count)
    }
    const answer = await invoke<RendererStorageAnswer>('renderer_storage_snapshot', {
      origin,
      entries,
    })
    return acknowledge(answer, entries, keys, count)
  }
  // One send at a time, so each delta builds on the revision the one before it was answered with.
  let last: Promise<unknown> = Promise.resolve()
  const send = (): Promise<RendererStorageAnswer> => {
    const next = last.then(sendNow)
    last = next.catch(() => {})
    return next
  }
  let interval: ReturnType<typeof setInterval> | undefined
  const hidden = () => target.document.visibilityState === 'hidden'
  const stopTimer = () => {
    if (interval === undefined) return
    clearInterval(interval)
    interval = undefined
  }
  const startTimer = () => {
    if (interval !== undefined || hidden()) return
    interval = setInterval(() => {
      if (!hidden()) resend()
    }, RENDERER_STORAGE_RESEND_MS)
  }
  const onVisibilityChange = () => {
    if (hidden()) {
      stopTimer()
      return
    }
    resend()
    startTimer()
  }
  const stop = () => {
    stopTimer()
    target.removeEventListener('pagehide', resend)
    target.document.removeEventListener('visibilitychange', onVisibilityChange)
  }
  function resend() {
    void Promise.resolve()
      .then(send)
      .then((answer) => {
        if (!answer?.wanted) stop()
      })
      // A full disk passes: what changed since is sent again next time.
      .catch(() => {})
  }
  void Promise.resolve()
    .then(send)
    .then(
      (answer) => {
        if (!answer?.wanted) return
        target.addEventListener('pagehide', resend)
        target.document.addEventListener('visibilitychange', onVisibilityChange)
        startTimer()
      },
      () => {}
    )
}

const RENDERER_STORAGE_RESEND_MS = 5 * 60 * 1000
