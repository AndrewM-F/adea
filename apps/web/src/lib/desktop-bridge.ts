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

export function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return shell().invoke(cmd, args) as Promise<T>
}

export function listen<T>(
  event: string,
  handler: (payload: { payload: T }) => void
): Promise<() => void> {
  return shell().listen(event, handler as (payload: unknown) => void)
}

/**
 * Open a web link in the system browser. The app webview's window.open cannot
 * leave the app, so feedback, help, and source links hand off through the
 * shell, which refuses anything but a plain credential-free http(s) link.
 */
export async function openExternalUrl(url: string): Promise<void> {
  await invoke('shell_open_external', { url })
}

/**
 * The shell's native folder picker (`desktop_folder_pick`). The shell owns the
 * native open panel and disables multiple selection, so the renderer receives
 * at most one absolute path. Resolves null when the user cancelled, the
 * command failed, or the running shell predates the command — the typed path
 * input remains the fallback in every one of those cases, and the picked path
 * still goes through the Dev Runtime's `dev.project.authorizeRoot`.
 */
export async function pickDesktopFolder(): Promise<string | null> {
  // The shell may not be able to answer at all: a fresh install whose bridge
  // injection has not landed yet, or the web lane, where there is no bridge. `invoke`
  // throws synchronously in that case, before it can return a promise for the catch to
  // attach to. Making the call inside the promise chain keeps the documented
  // contract: the picker fails closed to `null`, and the typed path stays the
  // fallback exactly as it does for a cancelled or failed pick.
  const result = await Promise.resolve()
    .then(() => invoke<{ paths?: readonly string[] } | null>('desktop_folder_pick'))
    .catch(() => null)
  const path = result?.paths?.[0]
  return typeof path === 'string' && path !== '' ? path : null
}

/** What the Attach files button says when this Linux desktop has no file chooser (#336). */
export const FILE_CHOOSER_MISSING = 'No file chooser found. Install zenity to attach files.'

/**
 * Files for the terminal's agent toolbar (`desktop_file_pick`), opening in `startingFolder` (the
 * session's folder); none when the shell cannot pick. Throws `FILE_CHOOSER_MISSING` when the shell
 * found no chooser to show, so the button can say what to install instead of doing nothing.
 */
export async function pickDesktopFiles(
  request: Readonly<{ startingFolder?: string }> = {}
): Promise<readonly string[]> {
  const result = await Promise.resolve()
    .then(() =>
      invoke<{ paths?: readonly string[]; chooserMissing?: boolean } | null>(
        'desktop_file_pick',
        request.startingFolder ? { startingFolder: request.startingFolder } : undefined
      )
    )
    .catch(() => null)
  if (result?.chooserMissing === true) throw new Error(FILE_CHOOSER_MISSING)
  return Array.isArray(result?.paths)
    ? result.paths.filter(
        (path): path is string => typeof path === 'string' && path.startsWith('/')
      )
    : []
}

/**
 * Hands the window's `localStorage` to the shell while macOS and Windows still draw it with CEF,
 * so the first system-webview build can carry the device preferences over
 * (apps/desktop/shell/src/renderer-storage-carryover.ts). Sends now, every few minutes, and when
 * the window is hidden; stops as soon as the shell says it does not want snapshots, or fails.
 */
export function startRendererStorageCarryOver(target: Window = window): void {
  const send = () => {
    const storage = target.localStorage
    const entries: Record<string, string> = {}
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      const value = key === null ? null : storage.getItem(key)
      if (key !== null && value !== null) entries[key] = value
    }
    return invoke<{ wanted?: boolean } | null>('renderer_storage_snapshot', {
      origin: target.location.origin,
      entries,
    })
  }
  let interval: ReturnType<typeof setInterval> | undefined
  const stop = () => {
    clearInterval(interval)
    target.removeEventListener('pagehide', resend)
    target.document.removeEventListener('visibilitychange', resend)
  }
  function resend() {
    void Promise.resolve()
      .then(send)
      .then((answer) => {
        if (!answer?.wanted) stop()
      })
      .catch(stop)
  }
  void Promise.resolve()
    .then(send)
    .then(
      (answer) => {
        if (!answer?.wanted) return
        interval = setInterval(resend, RENDERER_STORAGE_RESEND_MS)
        target.addEventListener('pagehide', resend)
        target.document.addEventListener('visibilitychange', resend)
      },
      () => {}
    )
}

const RENDERER_STORAGE_RESEND_MS = 5 * 60 * 1000
