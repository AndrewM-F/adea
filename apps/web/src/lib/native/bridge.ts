import type { AppLockPlugin } from './app-lock'
import type { GlancePlugin } from './glance'
import type { PushPlugin } from './push'
import { backAction, deepLinkPath, nativeShell } from './shell'

/** The parts of the app's plugins this client calls. Each stays behind `nativeShell()`. */
type AppPlugin = {
  getLaunchUrl(): Promise<{ url: string } | undefined>
  minimizeApp(): Promise<void>
  addListener(
    event: 'appUrlOpen',
    listener: (event: { url: string }) => void
  ): Promise<{ remove(): Promise<void> }>
  addListener(
    event: 'backButton',
    listener: (event: { canGoBack: boolean }) => void
  ): Promise<{ remove(): Promise<void> }>
}

type HapticsPlugin = { impact(options: { style: 'LIGHT' }): Promise<void> }

// Loaded only inside the app: a browser never fetches the bridge.
// Capacitor registers a plugin once. The holder object matters: a plugin answers any property,
// `then` included, so a promise must never settle with the plugin itself.
let loading:
  | Promise<{
      app: AppPlugin
      appLock: AppLockPlugin
      glance: GlancePlugin
      haptics: HapticsPlugin
      push: PushPlugin
    }>
  | undefined
/** The app's plugins. Call only when `nativeShell()` says this app supports them. */
export const plugins = () =>
  (loading ??= import('@capacitor/core').then(({ registerPlugin }) => ({
    app: registerPlugin<AppPlugin>('App'),
    appLock: registerPlugin<AppLockPlugin>('AppLock'),
    glance: registerPlugin<GlancePlugin>('Glance'),
    haptics: registerPlugin<HapticsPlugin>('Haptics'),
    push: registerPlugin<PushPlugin>('PushNotifications'),
  })))

/** A light tap under the finger. Nothing in a browser, and nothing when the device has it off. */
export function tapFeedback(): void {
  if (!nativeShell()?.supported) return
  void plugins()
    .then(({ haptics }) => haptics.impact({ style: 'LIGHT' }))
    .catch(() => undefined)
}

/**
 * The links this run of the app opened. Not one of the `octy:` keys, which signing out removes: the
 * app would open its first link again for whoever signs in next.
 */
const OPENED_LINKS = 'octy-opened-links'
const openedLinks = () => (sessionStorage.getItem(OPENED_LINKS) ?? '').split('\n')
const noteOpenedLink = (url: string) =>
  sessionStorage.setItem(OPENED_LINKS, [...new Set([...openedLinks(), url])].join('\n'))

const OPEN_OVERLAY =
  '[role="dialog"][data-expanded], [role="alertdialog"][data-expanded], [role="menu"][data-expanded], [role="listbox"][data-expanded]'

/**
 * Follows the app while Octy is on screen: links other apps open, and Android's back button.
 * Returns the cleanup.
 */
export function watchNativeApp(
  router: Readonly<{ open(path: string): void; back(): void; pathname(): string }>
): () => void {
  if (!nativeShell()?.supported) return () => undefined
  let stopped = false
  const handles: { remove(): Promise<void> }[] = []
  const stop = () => {
    stopped = true
    for (const handle of handles.splice(0)) void handle.remove()
  }
  const follow = (url: string) => {
    const path = deepLinkPath(url, window.location.origin)
    if (path) router.open(path)
  }
  const start = async () => {
    const { app } = await plugins()
    const keep = (handle: { remove(): Promise<void> }) => {
      if (stopped) void handle.remove()
      else handles.push(handle)
    }
    keep(
      await app.addListener('appUrlOpen', ({ url }) => {
        noteOpenedLink(url)
        follow(url)
      })
    )
    keep(
      await app.addListener('backButton', ({ canGoBack }) => {
        const action = backAction({
          overlayOpen: document.querySelector(OPEN_OVERLAY) !== null,
          pathname: router.pathname(),
          canGoBack,
        })
        if (action === 'close-overlay')
          (document.activeElement ?? document.body).dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
          )
        else if (action === 'back') router.back()
        else void app.minimizeApp()
      })
    )
    // The link that started the app. The app keeps answering with it, whatever it opened since, so it
    // opens once: sign-in and a reload both load this page again.
    const launch = await app.getLaunchUrl()
    if (stopped || !launch?.url || openedLinks().includes(launch.url)) return
    noteOpenedLink(launch.url)
    follow(launch.url)
  }
  void start().catch((error: unknown) => console.warn('[octy] The app bridge did not start', error))
  return stop
}
