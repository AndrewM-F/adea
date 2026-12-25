/*
 * Which sessions the app's other windows show (adea#394, adea#404). The main window plans idle
 * sleep and knows only its own session, so one open in a window of its own was put to sleep while
 * the person read it. Each window holds a lock named for the session it shows; the browser frees
 * it when the window closes or reloads, so nothing is left behind.
 */
const PREFIX = 'adea.dev.session-on-screen:'

/** The browser's locks; absent in a web view too old to have them. */
const locks = (): Pick<LockManager, 'request' | 'query'> | undefined =>
  (globalThis.navigator as Partial<Navigator> | undefined)?.locks

/** Says this window shows the session, until the returned function is called. */
export function showSessionHere(sessionId: string): () => void {
  const shown = Promise.withResolvers<void>()
  locks()
    ?.request(`${PREFIX}${sessionId}`, { mode: 'shared' }, () => shown.promise)
    .catch(() => undefined)
  return () => shown.resolve()
}

/** The sessions windows say they show now. */
export async function sessionsShownInWindows(): Promise<string[]> {
  const held = (await locks()?.query())?.held ?? []
  return held.flatMap(({ name }) => (name?.startsWith(PREFIX) ? [name.slice(PREFIX.length)] : []))
}
