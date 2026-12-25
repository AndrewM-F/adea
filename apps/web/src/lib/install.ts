import { createSignal } from 'solid-js'

import { nativeShell } from './native/shell'

/** How this browser can put Octy on the home screen; nothing when it is there or cannot. */
export type InstallChoice = 'prompt' | 'ios'

export function installChoice(
  browser: Readonly<{
    userAgent: string
    touchPoints: number
    standalone: boolean
    canPrompt: boolean
  }>
): InstallChoice | undefined {
  if (browser.standalone || nativeShell(browser.userAgent)) return undefined
  if (browser.canPrompt) return 'prompt'
  // An iPad's Safari calls itself a Mac; no Mac has a touch screen.
  const ios =
    /iPhone|iPad|iPod/.test(browser.userAgent) ||
    (/Macintosh/.test(browser.userAgent) && browser.touchPoints > 1)
  return ios ? 'ios' : undefined
}

/** Chrome's install event, absent from the DOM types. */
type InstallPromptEvent = Event & { prompt(): Promise<{ outcome: 'accepted' | 'dismissed' }> }

const [promptEvent, setPromptEvent] = createSignal<InstallPromptEvent>()

/** Keeps the browser's install offer for Settings instead of a banner. Returns the cleanup. */
export function watchInstallPrompt(): () => void {
  const events = new AbortController()
  const { signal } = events
  window.addEventListener(
    'beforeinstallprompt',
    (event) => {
      event.preventDefault()
      setPromptEvent(() => event as InstallPromptEvent)
    },
    { signal }
  )
  window.addEventListener('appinstalled', () => setPromptEvent(undefined), { signal })
  return () => events.abort()
}

export const currentInstallChoice = () =>
  installChoice({
    userAgent: navigator.userAgent,
    touchPoints: navigator.maxTouchPoints,
    standalone:
      window.matchMedia('(display-mode: standalone)').matches ||
      ('standalone' in navigator && navigator.standalone === true),
    canPrompt: promptEvent() !== undefined,
  })

/** Shows the browser's own install dialog. An offer works once. */
export async function promptInstall(): Promise<void> {
  const event = promptEvent()
  setPromptEvent(undefined)
  await event?.prompt()
}
